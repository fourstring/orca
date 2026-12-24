// Short-lived per-runtime guard isolating in-flight anchored worker chat creation from concurrent passive restoration.
import type { WorkspaceSessionState } from '../../../../shared/workspace-session/workspace-session-state-types'
import type { VerifiedSourceGroupAnchor } from '../../../persistence/terminal-topology/pane-admission/source-group-anchor'
import type { OrchestrationDb } from '../../orchestration/db/orchestration-db'
import { isUndeliveredUnknownStructuredWorkerSession } from '../../orchestration/workers/turn-stops/worker-start-delivery-state'

export type AnchoredChatTabCommit = {
  readonly tabId: string
  readonly groupId: string
  readonly afterTabId?: string
}

export type PendingAnchoredChatPublication = {
  readonly token: symbol
  readonly sessionId: string
  readonly expectedList: string
  committed?: AnchoredChatTabCommit
}

const pendingByRuntime = new WeakMap<object, Map<string, PendingAnchoredChatPublication>>()

export function beginPendingAnchoredChatPublication(
  runtime: object,
  sessionId: string,
  expectedList: string
): PendingAnchoredChatPublication {
  let bySession = pendingByRuntime.get(runtime)
  if (!bySession) {
    bySession = new Map()
    pendingByRuntime.set(runtime, bySession)
  }
  const entry: PendingAnchoredChatPublication = {
    token: Symbol(`anchored-chat:${sessionId}`),
    sessionId,
    expectedList
  }
  bySession.set(sessionId, entry)
  return entry
}

export function isPendingAnchoredChatPublication(runtime: object, sessionId: string): boolean {
  return pendingByRuntime.get(runtime)?.has(sessionId) === true
}

function hasSavedChatTabInSessions(
  sessionId: string,
  savedSessions: readonly (WorkspaceSessionState | null | undefined)[] | undefined
): boolean {
  if (!savedSessions) {
    return false
  }
  for (const session of savedSessions) {
    const tabsByWorktree = session?.unifiedTabs
    if (!tabsByWorktree) {
      continue
    }
    for (const tabs of Object.values(tabsByWorktree)) {
      if (tabs.some((tab) => tab.contentType === 'agent-session' && tab.entityId === sessionId)) {
        return true
      }
    }
  }
  return false
}

/** Suppress passive unanchored restore for both in-flight anchored creates and durable pre-delivery start_unknown workers with no saved tab. */
export function shouldSuppressPassiveStructuredTabRestore(
  runtime: {
    getExistingOrchestrationDb?: () => OrchestrationDb | null
    getRuntimeId?: () => string
  },
  sessionId: string,
  savedSessions?: readonly (WorkspaceSessionState | null | undefined)[]
): boolean {
  if (isPendingAnchoredChatPublication(runtime, sessionId)) {
    return true
  }
  if (hasSavedChatTabInSessions(sessionId, savedSessions)) {
    return false
  }
  const db = runtime.getExistingOrchestrationDb?.() ?? null
  return isUndeliveredUnknownStructuredWorkerSession(sessionId, db, runtime.getRuntimeId?.())
}

export function recordPendingAnchoredChatCommit(
  pending: PendingAnchoredChatPublication,
  commit: AnchoredChatTabCommit
): void {
  pending.committed = commit
}

export function endPendingAnchoredChatPublication(
  runtime: object,
  pending: PendingAnchoredChatPublication | undefined
): void {
  if (!pending) {
    return
  }
  const bySession = pendingByRuntime.get(runtime)
  if (bySession?.get(pending.sessionId)?.token === pending.token) {
    bySession.delete(pending.sessionId)
    if (bySession.size === 0) {
      pendingByRuntime.delete(runtime)
    }
  }
}

export function beginTrackedAnchoredWorkerPublication(
  runtime: object,
  sessionId: string,
  sourceAnchor: VerifiedSourceGroupAnchor | undefined
): {
  pending: PendingAnchoredChatPublication | undefined
  trackedAnchor: VerifiedSourceGroupAnchor | undefined
  release: () => void
} {
  if (!sourceAnchor) {
    return { pending: undefined, trackedAnchor: undefined, release: () => {} }
  }
  const pending = beginPendingAnchoredChatPublication(runtime, sessionId, sourceAnchor.expectedList)
  const trackedAnchor: VerifiedSourceGroupAnchor = {
    ...sourceAnchor,
    onCommitted: (commit: AnchoredChatTabCommit) => {
      sourceAnchor.onCommitted?.(commit)
      recordPendingAnchoredChatCommit(pending, commit)
    }
  }
  return {
    pending,
    trackedAnchor,
    release: () => endPendingAnchoredChatPublication(runtime, pending)
  }
}
