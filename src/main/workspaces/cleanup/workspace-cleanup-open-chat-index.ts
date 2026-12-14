// Incremental open-chat workspace index for bot usage-limit holds.
import { LOCAL_EXECUTION_HOST_ID } from '../../../shared/execution-host/execution-host'
import { splitWorktreeIdForFilesystem } from '../../../shared/worktree/id'
import type { AgentSessionConversationKeys } from '../../runtime/agent-session/records/agent-session-conversation-key-index'
import { parseTrustedAgentSessionLocation } from '../../runtime/agent-session/records/agent-session-workspace-attention'
import type { StructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-host'
import { isUsageLimitChatOpen } from '../../native-chat/agent-session-wire/recovery/structured-agent-session-usage-limit-disposition'
import { wslDistroForPath } from '../../wsl/filesystem/wsl-unc-access-gate'
import { workspaceCleanupCheckoutAliasKey } from './workspace-cleanup-checkout-identity'

const listRawOpenChatIds = (recordStore: OpenChatIndexStore): Set<string> =>
  new Set([...recordStore.listVisibleSessionIds(), ...recordStore.listBackgroundSessionIds()])

const isRawChatOpen = (recordStore: OpenChatIndexStore, sessionId: string): boolean =>
  recordStore.isSessionTabVisible(sessionId) || recordStore.isSessionInBackground(sessionId)

export const localWorkspaceCleanupCheckoutKey = (workspaceId: string): string =>
  workspaceCleanupCheckoutAliasKey(workspaceId, { hostId: LOCAL_EXECUTION_HOST_ID })

export function queryWorktreeWslDistro(worktreeId: string): string | null {
  const worktreePath = splitWorktreeIdForFilesystem(worktreeId)?.worktreePath
  return worktreePath ? wslDistroForPath(worktreePath) : null
}

function matchesWslBoundary(worktreeId: string, recordWslDistro: string | null): boolean {
  const pathDistro = queryWorktreeWslDistro(worktreeId)
  if (!pathDistro || !recordWslDistro) {
    return true
  }
  return pathDistro.toLowerCase() === recordWslDistro.toLowerCase()
}

export type OpenChatIndexStore = Pick<
  StructuredAgentSessionHost['deps']['store'],
  | 'getRecord'
  | 'listVisibleSessionIds'
  | 'listBackgroundSessionIds'
  | 'isSessionTabVisible'
  | 'isSessionInBackground'
  | 'listWorkspaceSessions'
> & {
  conversationsKeyedBy?: StructuredAgentSessionHost['deps']['store']['conversationsKeyedBy']
  isSessionUnreadable?: StructuredAgentSessionHost['deps']['store']['isSessionUnreadable']
  isSessionExplicitlyClosed?: StructuredAgentSessionHost['deps']['store']['isSessionExplicitlyClosed']
  hasUnreadableOpenHoldForWorkspace?: StructuredAgentSessionHost['deps']['store']['hasUnreadableOpenHoldForWorkspace']
  listHeldSessionIds?: StructuredAgentSessionHost['deps']['store']['listHeldSessionIds']
  onRecordsChanged?: StructuredAgentSessionHost['deps']['store']['onRecordsChanged']
}

const UNTRUSTED_LOCATION_KEY = '__untrusted_cleanup_location__'

function cleanupLocationKey(location: unknown, purpose?: string): string | null {
  const parsed = parseTrustedAgentSessionLocation(location)
  if (parsed.kind === 'untrusted') {
    return UNTRUSTED_LOCATION_KEY
  }
  return purpose !== 'inline-chat' && parsed.hostId === LOCAL_EXECUTION_HOST_ID
    ? localWorkspaceCleanupCheckoutKey(parsed.location.workspaceId)
    : null
}

/** Module-level key function so AgentSessionConversationKeyIndexes keeps one store-lifetime incremental index. */
const localWorkspaceConversationKeys: AgentSessionConversationKeys = (inputs) => {
  const key = cleanupLocationKey(inputs.location)
  return key === null ? [] : [key]
}

function isSessionPotentiallyOpenForHold(
  recordStore: OpenChatIndexStore,
  sessionId: string
): boolean {
  return typeof recordStore.isSessionExplicitlyClosed === 'function'
    ? !recordStore.isSessionExplicitlyClosed(sessionId)
    : isRawChatOpen(recordStore, sessionId)
}

export function hasStoreUnreadableOpenHold(
  recordStore: OpenChatIndexStore,
  worktreeId: string,
  queryWslDistro: string | null = queryWorktreeWslDistro(worktreeId)
): boolean {
  if (typeof recordStore.hasUnreadableOpenHoldForWorkspace === 'function') {
    return recordStore.hasUnreadableOpenHoldForWorkspace(
      {
        executionHostId: LOCAL_EXECUTION_HOST_ID,
        workspaceKey: localWorkspaceCleanupCheckoutKey(worktreeId),
        queryWslDistro
      },
      localWorkspaceCleanupCheckoutKey
    )
  }
  if (
    typeof recordStore.listHeldSessionIds === 'function' &&
    typeof recordStore.isSessionUnreadable === 'function'
  ) {
    return recordStore
      .listHeldSessionIds()
      .some((sessionId) => recordStore.isSessionUnreadable!(sessionId))
  }
  return false
}

export type OpenWorkspaceChatIndex = {
  collectOpenSessionIds: (
    recordStore: OpenChatIndexStore,
    worktreeId: string,
    target: Set<string>
  ) => 'ok' | 'unverified'
  dispose: () => void
}

/**
 * Resolves open/background local chats for a worktree across safe local checkout path spellings
 * in O(workspace chats) via `conversationsKeyedBy`, with an O(changed)-per-event incremental
 * `onRecordsChanged` fallback.
 */
export function createOpenWorkspaceChatIndex(signal?: AbortSignal): OpenWorkspaceChatIndex {
  let openByWorkspaceKey: Map<string, Set<string>> | null = null
  let workspaceKeyBySession: Map<string, string | null> | null = null
  const pendingChangedIds = new Set<string>()
  let pendingTabsReconcile = false
  let subscribedStore: OpenChatIndexStore | null = null
  let unsubscribeStore: (() => void) | null = null
  let disposed = false

  const clearSubscription = (): void => {
    unsubscribeStore?.()
    unsubscribeStore = subscribedStore = openByWorkspaceKey = workspaceKeyBySession = null
    pendingChangedIds.clear()
    pendingTabsReconcile = false
  }

  const dispose = (): void => {
    disposed = true
    signal?.removeEventListener('abort', dispose)
    clearSubscription()
  }
  if (signal?.aborted) {
    disposed = true
  } else {
    signal?.addEventListener('abort', dispose, { once: true })
  }

  const removeIndexedSession = (sessionId: string): void => {
    if (!openByWorkspaceKey || !workspaceKeyBySession) {
      return
    }
    const previousKey = workspaceKeyBySession.get(sessionId)
    if (previousKey) {
      const bucket = openByWorkspaceKey.get(previousKey)
      bucket?.delete(sessionId)
      if (bucket && bucket.size === 0) {
        openByWorkspaceKey.delete(previousKey)
      }
    }
    workspaceKeyBySession.delete(sessionId)
  }

  const upsertIndexedSession = (
    byWorkspaceKey: Map<string, Set<string>>,
    bySession: Map<string, string | null>,
    recordStore: OpenChatIndexStore,
    sessionId: string
  ): void => {
    const record = recordStore.getRecord(sessionId)
    const workspaceKey = record ? cleanupLocationKey(record.location, record.purpose) : null
    bySession.set(sessionId, workspaceKey)
    if (workspaceKey !== null) {
      const bucket = byWorkspaceKey.get(workspaceKey) ?? new Set<string>()
      bucket.add(sessionId)
      byWorkspaceKey.set(workspaceKey, bucket)
    }
  }

  const ensureStoreSubscription = (recordStore: OpenChatIndexStore): boolean => {
    if (recordStore === subscribedStore) {
      return unsubscribeStore !== null
    }
    clearSubscription()
    subscribedStore = recordStore
    if (!disposed && typeof recordStore.onRecordsChanged === 'function') {
      unsubscribeStore = recordStore.onRecordsChanged((sessionIds, tabsChanged) => {
        if (!openByWorkspaceKey || !workspaceKeyBySession) {
          return
        }
        for (const id of sessionIds) {
          pendingChangedIds.add(id)
        }
        if (tabsChanged && sessionIds.length === 0) {
          pendingTabsReconcile = true
        }
      })
      return true
    }
    return false
  }

  const readFallbackOpenIds = (
    recordStore: OpenChatIndexStore,
    worktreeId: string
  ): { status: 'ok'; sessionIds: Iterable<string> } | { status: 'unverified' } => {
    const lookupKey = localWorkspaceCleanupCheckoutKey(worktreeId)
    if (ensureStoreSubscription(recordStore)) {
      if (!openByWorkspaceKey || !workspaceKeyBySession) {
        const nextByWorkspaceKey = new Map<string, Set<string>>()
        const nextBySession = new Map<string, string | null>()
        for (const sessionId of listRawOpenChatIds(recordStore)) {
          upsertIndexedSession(nextByWorkspaceKey, nextBySession, recordStore, sessionId)
        }
        pendingChangedIds.clear()
        pendingTabsReconcile = false
        openByWorkspaceKey = nextByWorkspaceKey
        workspaceKeyBySession = nextBySession
      } else {
        for (const sessionId of pendingChangedIds) {
          removeIndexedSession(sessionId)
          if (isRawChatOpen(recordStore, sessionId)) {
            upsertIndexedSession(openByWorkspaceKey, workspaceKeyBySession, recordStore, sessionId)
          }
          pendingChangedIds.delete(sessionId)
        }
        if (pendingTabsReconcile) {
          const liveOpen = listRawOpenChatIds(recordStore)
          for (const sessionId of workspaceKeyBySession.keys()) {
            if (!liveOpen.has(sessionId)) {
              removeIndexedSession(sessionId)
            }
          }
          for (const sessionId of liveOpen) {
            if (!workspaceKeyBySession.has(sessionId)) {
              upsertIndexedSession(
                openByWorkspaceKey,
                workspaceKeyBySession,
                recordStore,
                sessionId
              )
            }
          }
          pendingTabsReconcile = false
        }
      }
      if (
        (openByWorkspaceKey.get(UNTRUSTED_LOCATION_KEY)?.size ?? 0) > 0 ||
        (recordStore.isSessionUnreadable &&
          [...workspaceKeyBySession.keys()].some((id) => recordStore.isSessionUnreadable!(id)))
      ) {
        return { status: 'unverified' }
      }
      const matched = [...(openByWorkspaceKey.get(lookupKey) ?? [])].filter((sessionId) => {
        const record = recordStore.getRecord(sessionId)
        return !record || matchesWslBoundary(worktreeId, record.location.wslDistro)
      })
      return { status: 'ok', sessionIds: matched }
    }
    const matched: string[] = []
    for (const sessionId of listRawOpenChatIds(recordStore)) {
      if (recordStore.isSessionUnreadable?.(sessionId)) {
        return { status: 'unverified' }
      }
      const record = recordStore.getRecord(sessionId)
      if (!record) {
        continue
      }
      const key = cleanupLocationKey(record.location, record.purpose)
      if (key === UNTRUSTED_LOCATION_KEY) {
        return { status: 'unverified' }
      }
      if (key === lookupKey && matchesWslBoundary(worktreeId, record.location.wslDistro)) {
        matched.push(sessionId)
      }
    }
    return { status: 'ok', sessionIds: matched }
  }

  return {
    dispose,
    collectOpenSessionIds: (recordStore, worktreeId, target) => {
      if (hasStoreUnreadableOpenHold(recordStore, worktreeId)) {
        return 'unverified'
      }
      if (typeof recordStore.conversationsKeyedBy === 'function') {
        for (const conversation of recordStore.conversationsKeyedBy(
          localWorkspaceConversationKeys,
          UNTRUSTED_LOCATION_KEY
        )) {
          if (isSessionPotentiallyOpenForHold(recordStore, conversation.sessionId)) {
            return 'unverified'
          }
        }
        const lookupKey = localWorkspaceCleanupCheckoutKey(worktreeId)
        for (const conversation of recordStore.conversationsKeyedBy(
          localWorkspaceConversationKeys,
          lookupKey
        )) {
          if (!matchesWslBoundary(worktreeId, conversation.location.wslDistro)) {
            continue
          }
          if (recordStore.isSessionUnreadable?.(conversation.sessionId)) {
            if (isSessionPotentiallyOpenForHold(recordStore, conversation.sessionId)) {
              return 'unverified'
            }
            continue
          }
          if (
            conversation.purpose !== 'inline-chat' &&
            isUsageLimitChatOpen(recordStore, conversation.sessionId)
          ) {
            target.add(conversation.sessionId)
          }
        }
        return 'ok'
      }
      const fallback = readFallbackOpenIds(recordStore, worktreeId)
      if (fallback.status !== 'ok') {
        return 'unverified'
      }
      for (const sessionId of fallback.sessionIds) {
        target.add(sessionId)
      }
      return 'ok'
    }
  }
}
