import { existsSync } from 'node:fs'
import { journalDomainDatabasePath } from '../native-chat/agent-session-journal/database/journal-host-database'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { AgentSessionRecordStore } from '../runtime/agent-session/records/agent-session-record-store'
import SyncDatabase, { isSqliteAvailable } from '../sqlite/sync-database'
import type { InlineChatDatabase } from './inline-chat-database'
import { defaultInlineChatDomainDbPath } from './inline-chat-provider-handle-index'

export const FORGOTTEN_CHAT_META_PREFIX = 'journal.forgotten-chat:'

const TOMBSTONE_READ_TIMEOUT_MS = 1_500
const TOMBSTONE_QUERY_CHUNK_SIZE = 200

export type InlineChatReconcileHost = {
  deps: {
    store: Pick<AgentSessionRecordStore, 'readOnly' | 'selectWritableRecord'>
    journalDatabase?: { stateDirectory: string }
  }
}

export type ReconcileMissingInlineChatThreadsDeps = {
  inlineChatDb: Pick<InlineChatDatabase, 'isOpen' | 'readOnly' | 'deleteThreadBySessionId'>
  getHost?: () => InlineChatReconcileHost | null
  domainDbPath?: string | null
  logger?: Pick<Console, 'warn'>
}

export type ReconcileMissingInlineChatThreadsResult = {
  prunedSessionIds: string[]
  deletedAnchorIds: string[]
}

/** Reads Spec §5.1.3 explicit `journal.forgotten-chat:<sessionId>` tombstones without requiring an installed host. */
export function readForgottenChatTombstones(
  domainDbPath: string | null,
  sessionIds: readonly string[],
  logger: Pick<Console, 'warn'> = console
): Set<string> {
  const tombstones = new Set<string>()
  if (
    !domainDbPath ||
    sessionIds.length === 0 ||
    !isSqliteAvailable() ||
    !existsSync(domainDbPath)
  ) {
    return tombstones
  }
  let db: SyncDatabase | null = null
  try {
    db = new SyncDatabase(domainDbPath, {
      readonly: true,
      fileMustExist: true,
      timeout: TOMBSTONE_READ_TIMEOUT_MS
    })
    db.pragma('query_only = ON')
    const hasMeta = db
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get('agent_session_store_meta')
    if (!hasMeta) {
      return tombstones
    }
    for (let offset = 0; offset < sessionIds.length; offset += TOMBSTONE_QUERY_CHUNK_SIZE) {
      const chunk = sessionIds.slice(offset, offset + TOMBSTONE_QUERY_CHUNK_SIZE)
      const placeholders = chunk.map(() => '?').join(', ')
      const keys = chunk.map((id) => `${FORGOTTEN_CHAT_META_PREFIX}${id}`)
      const rows = db
        .prepare(`SELECT key FROM agent_session_store_meta WHERE key IN (${placeholders})`)
        .all(...keys)
      for (const row of rows) {
        if (typeof row.key === 'string' && row.key.startsWith(FORGOTTEN_CHAT_META_PREFIX)) {
          tombstones.add(row.key.slice(FORGOTTEN_CHAT_META_PREFIX.length))
        }
      }
    }
  } catch (error) {
    logger.warn('[inline-chat] Failed to read forgotten-chat tombstones; failing closed:', error)
    return new Set<string>()
  } finally {
    try {
      db?.close()
    } catch (closeError) {
      logger.warn(
        '[inline-chat] Failed to close agent-session-domain.db after tombstone read:',
        closeError
      )
    }
  }
  return tombstones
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
export function reconcileMissingInlineChatThreads(
  deps: ReconcileMissingInlineChatThreadsDeps,
  sessionIds: readonly string[]
): ReconcileMissingInlineChatThreadsResult {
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
      ? readForgottenChatTombstones(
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
    const removed = inlineChatDb.deleteThreadBySessionId(sessionId)
    if (removed.deleted) {
      prunedSessionIds.push(sessionId)
      if (removed.anchorDeleted && removed.anchorId) {
        deletedAnchorIds.push(removed.anchorId)
      }
    }
  }
  return { prunedSessionIds, deletedAnchorIds }
}
