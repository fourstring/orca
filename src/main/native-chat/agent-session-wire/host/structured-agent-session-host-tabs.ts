import type { StructuredAgentSessionClientDelivery } from '../publication/subscribers/structured-agent-session-client-delivery'
import { seedSavedStructuredSessionTabs } from '../observations/structured-agent-session-saved-status'
import type { StructuredAgentSessionHostDeps } from './structured-agent-session-host-types'
import type {
  AgentSessionExecutionLocation,
  AgentSessionRecord
} from '../../../../shared/agent-session/lifecycle/agent-session-record'
import type { AgentSessionConversationView } from '../../../../shared/agent-session/lifecycle/leases/agent-session-conversation-view'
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
  // Inline-chat sessions stay tabless in background regardless of requested visibility.
  const isInlineChat = host.deps.store.getConversation?.(sessionId)?.purpose === 'inline-chat'
  const effectiveVisible = isInlineChat ? false : visible
  const effectiveTabId = isInlineChat ? undefined : tabId
  const effectiveOptions = isInlineChat ? { ...options, background: true } : options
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

type LocationSyncSession = {
  journal: { identity: { workspaceId: string } }
  params: { location: AgentSessionExecutionLocation }
}

type TabSessions = Map<
  string,
  LocationSyncSession & {
    child?: unknown
    params: { location: AgentSessionExecutionLocation; provider: AgentSessionRecord['provider'] }
  }
>

export function syncStructuredSessionLocationFromStore(
  store: Pick<AgentSessionRecordStore, 'getRecord'>,
  sessionId: string,
  session: LocationSyncSession
): AgentSessionRecord | null {
  const current = store.getRecord(sessionId)
  if (!current) {
    return null
  }
  session.params = { ...session.params, location: current.location }
  session.journal.identity.workspaceId = current.location.workspaceId
  return current
}

export function createStructuredAgentSessionTabSurface(
  host: Parameters<typeof setStructuredAgentSessionTabVisibility>[0] & {
    deps: Pick<StructuredAgentSessionHostDeps, 'recoveryCapsule' | 'now'> & {
      store: Pick<
        AgentSessionRecordStore,
        | 'getVisibleSessionTabIndex'
        | 'getSessionTabId'
        | 'showSessionTabs'
        | 'getConversation'
        | 'getRecord'
        | 'listConversations'
        | 'listVisibleSessionIds'
        | 'isSessionTabVisible'
        | 'isSessionInBackground'
      >
    }
  },
  sessions: TabSessions,
  delivery: Pick<
    StructuredAgentSessionClientDelivery,
    | 'closeSession'
    | 'forgetStatus'
    | 'publishStatus'
    | 'publishSavedStatusGroup'
    | 'readStatusSummary'
    | 'removeStatus'
  >,
  recover: (ids: readonly string[]) => Promise<void>
) {
  return {
    rekeyWorkspaceLocations: (sessionIds: readonly string[]): void => {
      const atRest: { conversation: AgentSessionConversationView; markerAt?: number }[] = []
      for (const sessionId of sessionIds) {
        const session = sessions.get(sessionId)
        if (session) {
          if (syncStructuredSessionLocationFromStore(host.deps.store, sessionId, session)) {
            delivery.publishStatus(sessionId)
          }
          continue
        }
        if (!host.deps.store.getRecord(sessionId)) {
          continue
        }
        const previous = delivery.readStatusSummary(sessionId)
        if (previous) {
          const conversation = host.deps.store.getConversation(sessionId)
          delivery.forgetStatus(sessionId)
          if (
            conversation &&
            conversation.purpose !== 'inline-chat' &&
            host.deps.store.isSessionTabVisible(sessionId)
          ) {
            const markerAt =
              !conversation.lastTurn && previous.status !== null
                ? previous.statusStartedAt
                : undefined
            atRest.push({ conversation, markerAt })
          }
        }
      }
      if (atRest.length > 0) {
        delivery.publishSavedStatusGroup((publish) => {
          for (const entry of atRest) {
            publish(entry.conversation, entry.markerAt)
          }
        })
      }
    },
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
      if (visibleIds.length === 0) {
        return
      }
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
      const isInlineChat = host.deps.store.getConversation(sessionId)?.purpose === 'inline-chat'
      const effectiveVisible = isInlineChat ? false : visible
      const effectiveBackground = isInlineChat ? true : options?.background
      let actualId: string | null = null
      await setStructuredAgentSessionTabVisibility(
        host,
        sessionId,
        effectiveVisible,
        isInlineChat ? undefined : tabId,
        {
          check: options?.check,
          writerFence: options?.writerFence,
          capture: (id) => {
            actualId = id
            options?.capture?.(id)
          },
          background: effectiveBackground,
          ...(effectiveVisible ? { now: host.deps.now?.() ?? Date.now() } : {})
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
        const removed =
          !effectiveBackground &&
          !sessions.has(sessionId) &&
          removeClosedChatStatus(host.deps.store, delivery, sessionId)
        if (!removed) {
          delivery.forgetStatus(sessionId)
        }
      }
    },
    /** Closing a chat with neither a tab nor a background run removes its row; before
     *  `closeSession`, so that close skips `revokeLive` while still cancelling queued publishes. */
    closeSession: ((sessionId, options) => {
      if (!options.listed && !host.deps.store.isSessionInBackground(sessionId)) {
        removeClosedChatStatus(host.deps.store, delivery, sessionId)
      }
      delivery.closeSession(sessionId, options)
    }) satisfies StructuredAgentSessionClientDelivery['closeSession']
  }
}

/** A closed chat with no tab leaves every reader's status list; false once its record is gone. */
function removeClosedChatStatus(
  store: Pick<AgentSessionRecordStore, 'getConversation'>,
  delivery: Pick<StructuredAgentSessionClientDelivery, 'removeStatus'>,
  sessionId: string
): boolean {
  const record = store.getConversation(sessionId)
  if (!record) {
    return false
  }
  delivery.removeStatus([{ sessionId, agent: record.provider }])
  return true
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
