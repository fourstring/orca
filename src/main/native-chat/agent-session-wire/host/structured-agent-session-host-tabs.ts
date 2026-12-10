import type { StructuredAgentSessionClientDelivery } from '../publication/subscribers/structured-agent-session-client-delivery'
import { seedSavedStructuredSessionTabs } from '../observations/structured-agent-session-saved-status'
import type { StructuredAgentSessionHostDeps } from './structured-agent-session-host-types'
import type { AgentSessionRecord } from '../../../../shared/agent-session/lifecycle/agent-session-record'
import type { AgentSessionRecordStore } from '../../../runtime/agent-session/records/agent-session-record-store'
import type { AgentSessionTabVisibilityOptions } from '../../../runtime/agent-session/records/agent-session-tab-table'
import type { StructuredAgentSessionLogger } from './structured-agent-session-logger'

/** Retire durable tabs/restart offers together; advisory recovery bookkeeping must never block chat close. */
export async function setStructuredAgentSessionTabVisibility(
  host: {
    deps: {
      logger: StructuredAgentSessionLogger
      store: {
        getConversation?: AgentSessionRecordStore['getConversation']
        setSessionTabVisibility: (
          sessionId: string,
          visible: boolean,
          tabId?: string,
          options?: AgentSessionTabVisibilityOptions
        ) => Promise<void>
      }
      onSessionTabHidden?: (sessionId: string, tabId?: string) => void
    }
    restartResume: { dismiss: (sessionIds: readonly string[]) => Promise<number> }
  },
  sessionId: string,
  visible: boolean,
  tabId?: string,
  options?: AgentSessionTabVisibilityOptions
): Promise<void> {
  // Never publish a visible tab for an inline-chat session; keep it held in background instead.
  const inlineChatForcedBackground =
    visible && host.deps.store.getConversation?.(sessionId)?.purpose === 'inline-chat'
  const effectiveVisible = inlineChatForcedBackground ? false : visible
  const effectiveTabId = inlineChatForcedBackground ? undefined : tabId
  const effectiveOptions = inlineChatForcedBackground ? { ...options, background: true } : options
  await (effectiveOptions
    ? host.deps.store.setSessionTabVisibility(
        sessionId,
        effectiveVisible,
        effectiveTabId,
        effectiveOptions
      )
    : host.deps.store.setSessionTabVisibility(sessionId, effectiveVisible, effectiveTabId))
  if (!effectiveVisible) {
    void host.restartResume.dismiss([sessionId]).catch(() => {
      host.deps.logger.warn('forgetting recovery records on chat close failed', {
        scope: 'tab-close-recovery-dismiss',
        sessionId
      })
    })
  }
}

export type StructuredAgentSessionTab = {
  sessionId: string
  workspaceId: string
  agent: AgentSessionRecord['provider']
}

type TabSessions = ReadonlyMap<
  string,
  {
    child?: unknown
    params: { location: { workspaceId: string }; provider: AgentSessionRecord['provider'] }
  }
>

export function createStructuredAgentSessionTabSurface(
  host: Parameters<typeof setStructuredAgentSessionTabVisibility>[0] & {
    deps: Pick<StructuredAgentSessionHostDeps, 'recoveryCapsule' | 'now'> & {
      store: Pick<
        AgentSessionRecordStore,
        | 'getVisibleSessionTabIndex'
        | 'getSessionTabId'
        | 'showSessionTabs'
        | 'getConversation'
        | 'listConversations'
        | 'listVisibleSessionIds'
        | 'isSessionTabVisible'
      >
    }
  },
  sessions: TabSessions,
  delivery: Pick<
    StructuredAgentSessionClientDelivery,
    'forgetStatus' | 'publishStatus' | 'publishSavedStatusGroup'
  >,
  recover: (ids: readonly string[]) => Promise<void>
) {
  return {
    listSessionTabs: (): StructuredAgentSessionTab[] =>
      host.deps.store.listVisibleSessionIds().flatMap((sessionId) => {
        const record = host.deps.store.getConversation(sessionId)
        return record && record.purpose !== 'inline-chat'
          ? [{ sessionId, workspaceId: record.location.workspaceId, agent: record.provider }]
          : []
      }),
    isSessionTabVisible: (id: string) => host.deps.store.isSessionTabVisible(id),
    seedSessionTabs: (ids?: readonly string[]): Promise<void> =>
      seedSavedStructuredSessionTabs(
        host.deps,
        ids,
        (visit) =>
          delivery.publishSavedStatusGroup((publish) =>
            visit((record, markerAt) => {
              publish(record, markerAt)
            })
          ),
        recover
      ),
    getPersistedVisibleSessionTabIndex: () => host.deps.store.getVisibleSessionTabIndex(),
    getSessionTabId: (sessionId: string): string | null =>
      host.deps.store.getSessionTabId(sessionId),
    showSessionTabs: async (sessionIds: readonly string[]) => {
      const visibleIds = sessionIds.filter(
        (sessionId) => host.deps.store.getConversation(sessionId)?.purpose !== 'inline-chat'
      )
      const result = await host.deps.store.showSessionTabs(visibleIds)
      visibleIds.forEach(delivery.publishStatus)
      return result
    },
    notifySessionTabHidden: (sessionId: string, tabId?: string): void =>
      notifyTabHidden(host, sessionId, tabId),
    setSessionTabVisibility: async (
      sessionId: string,
      visible: boolean,
      tabId?: string,
      /** Defer hidden notices while a failed close could restore visibility. */
      options?: {
        deferHiddenNotice?: boolean
        check?: () => void
        writerFence?: Int32Array
        capture?: (tabId: string | null) => void
        /** Hide the tab but keep the chat open: it works on with no tab. */
        background?: boolean
      }
    ): Promise<void> => {
      const inlineChatForcedBackground =
        visible && host.deps.store.getConversation(sessionId)?.purpose === 'inline-chat'
      const effectiveVisible = inlineChatForcedBackground ? false : visible
      let actualId: string | null = null
      await setStructuredAgentSessionTabVisibility(
        host,
        sessionId,
        effectiveVisible,
        inlineChatForcedBackground ? undefined : tabId,
        {
          check: options?.check,
          writerFence: options?.writerFence,
          capture: (id) => {
            actualId = id
            options?.capture?.(id)
          },
          background: inlineChatForcedBackground ? true : options?.background
        }
      )
      if (!effectiveVisible) {
        if (!options?.deferHiddenNotice && (!visible || actualId !== null)) {
          notifyTabHidden(host, sessionId, actualId ?? undefined)
        }
      }
      delivery.publishStatus(sessionId)
      // Tab visibility and handle closure jointly determine status-row lifetime.
      if (!effectiveVisible && !sessions.get(sessionId)?.child) {
        delivery.forgetStatus(sessionId)
      }
    }
  }
}

function notifyTabHidden(
  host: Parameters<typeof setStructuredAgentSessionTabVisibility>[0],
  sessionId: string,
  tabId?: string
): void {
  try {
    host.deps.onSessionTabHidden?.(sessionId, tabId)
  } catch (error) {
    host.deps.logger.warn('a chat tab close listener failed', {
      scope: 'tab-hidden-listener',
      sessionId,
      error
    })
  }
}
