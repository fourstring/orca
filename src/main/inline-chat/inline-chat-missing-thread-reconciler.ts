import { journalDomainDatabasePath } from '../native-chat/agent-session-journal/database/journal-host-database'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { AgentSessionRecordStore } from '../runtime/agent-session/records/agent-session-record-store'
import { isSqliteAvailable } from '../sqlite/sqlite-availability'
import type { InlineChatDatabaseClient } from './db-worker/inline-chat-db-client-interface'
import { getSharedInlineChatDbWorkerClient } from './db-worker/inline-chat-db-worker-client'
import { FORGOTTEN_CHAT_META_PREFIX } from './db-worker/inline-chat-db-worker-protocol'
import { defaultInlineChatDomainDbPath } from './inline-chat-provider-handle-index'

export { FORGOTTEN_CHAT_META_PREFIX }

export type InlineChatReconcileHost = {
  deps: {
    store: Pick<AgentSessionRecordStore, 'readOnly' | 'selectWritableRecord'>
    journalDatabase?: { stateDirectory: string }
  }
}

export type ReconcileMissingInlineChatThreadsDeps = {
  inlineChatDb: Pick<InlineChatDatabaseClient, 'isOpen' | 'readOnly' | 'deleteThreadBySessionId'>
  getHost?: () => InlineChatReconcileHost | null
  domainDbPath?: string | null
  logger?: Pick<Console, 'warn'>
}

export type ReconcileMissingInlineChatThreadsResult = {
  prunedSessionIds: string[]
  deletedAnchorIds: string[]
}

/** Reads Spec §5.1.3 explicit `journal.forgotten-chat:<sessionId>` tombstones without requiring an installed host. */
export async function readForgottenChatTombstones(
  domainDbPath: string | null,
  sessionIds: readonly string[],
  logger: Pick<Console, 'warn'> = console
): Promise<Set<string>> {
  if (!domainDbPath || sessionIds.length === 0 || !isSqliteAvailable()) {
    return new Set<string>()
  }
  try {
    const result = await getSharedInlineChatDbWorkerClient().readDomainForgottenChatTombstones(
      domainDbPath,
      sessionIds
    )
    if (result.warning) {
      logger.warn(
        '[inline-chat] Failed to read forgotten-chat tombstones; failing closed:',
        result.warning
      )
    }
    return new Set(result.tombstones)
  } catch (error) {
    logger.warn('[inline-chat] Failed to read forgotten-chat tombstones; failing closed:', error)
    return new Set<string>()
  }
}

function resolveReconcileDomainDbPath(
  deps: ReconcileMissingInlineChatThreadsDeps,
  host: InlineChatReconcileHost | null
): string | null {
  if (deps.domainDbPath !== undefined) {
    return deps.domainDbPath
  }
  if (host?.deps.journalDatabase?.stateDirectory) {
    return journalDomainDatabasePath(host.deps.journalDatabase.stateDirectory)
  }
  return defaultInlineChatDomainDbPath()
}

/**
 * Read-time confirmed-missing thread reconciliation (Spec §5.1.3 P2-5): prunes a thread ONLY when
 * an explicit per-session tombstone exists OR a writable installed store confirms `'missing'`.
 */
export async function reconcileMissingInlineChatThreads(
  deps: ReconcileMissingInlineChatThreadsDeps,
  sessionIds: readonly string[]
): Promise<ReconcileMissingInlineChatThreadsResult> {
  const { inlineChatDb } = deps
  if (!inlineChatDb.isOpen() || inlineChatDb.readOnly || sessionIds.length === 0) {
    return { prunedSessionIds: [], deletedAnchorIds: [] }
  }
  const uniqueSessionIds = [...new Set(sessionIds.filter((id) => id.length > 0))]
  if (uniqueSessionIds.length === 0) {
    return { prunedSessionIds: [], deletedAnchorIds: [] }
  }
  const host = (deps.getHost ?? getStructuredAgentSessionHost)()
  const writableStore = host && !host.deps.store.readOnly ? host.deps.store : null
  // When a writable host store is installed, its in-memory state distinguishes 'writable' / 'unreadable' / 'missing'
  // without opening agent-session-domain.db on every file open; otherwise fall back strictly to explicit tombstones.
  const tombstones =
    writableStore === null
      ? await readForgottenChatTombstones(
          resolveReconcileDomainDbPath(deps, host),
          uniqueSessionIds,
          deps.logger ?? console
        )
      : null

  const prunedSessionIds: string[] = []
  const deletedAnchorIds: string[] = []
  for (const sessionId of uniqueSessionIds) {
    if (!inlineChatDb.isOpen() || inlineChatDb.readOnly) {
      break
    }
    const confirmedMissing =
      writableStore !== null
        ? writableStore.selectWritableRecord(sessionId).kind === 'missing'
        : tombstones !== null && tombstones.has(sessionId)
    if (!confirmedMissing) {
      continue
    }
    const removed = await inlineChatDb.deleteThreadBySessionId(sessionId)
    if (removed.deleted) {
      prunedSessionIds.push(sessionId)
      if (removed.anchorDeleted && removed.anchorId) {
        deletedAnchorIds.push(removed.anchorId)
      }
    }
  }
  return { prunedSessionIds, deletedAnchorIds }
}
