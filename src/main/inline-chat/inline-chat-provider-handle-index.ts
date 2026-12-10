import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import { hasAppEnvironment } from '../../shared/app-lifecycle/app-environment'
import { decodePersistedAgentSessionProviderHandleChain } from '../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle'
import { splitOrcaJournalSessionPath } from '../../shared/ai-vault/session-display/orca-journal-session-path'
import {
  LOCAL_EXECUTION_HOST_ID,
  normalizeExecutionHostId
} from '../../shared/execution-host/execution-host'
import { parseWslUncPath } from '../../shared/file-access/wsl-paths'
import { asRecord } from '../ai-vault/parsing/session-record-fields'
import {
  historyRowOwners,
  providerHandleChainRowSessionIds,
  providerHistoryOwnershipKey
} from '../ai-vault/structured-sessions/history-row-ownership-lookup'
import { codexRolloutThreadId } from '../codex/history/cleanup/codex-rollout-names'
import { journalDomainDatabasePath } from '../native-chat/agent-session-journal/database/journal-host-database'
import { getProfileUserDataPath } from '../orca-profiles/profile-storage-paths'
import { onInlineChatRecordWrite } from '../runtime/agent-session/records/agent-session-records-changed'
import SyncDatabase, { isSqliteAvailable } from '../sqlite/sync-database'

export type InlineChatProviderHandleEntry = {
  readonly sessionId: string
  readonly provider: string
  readonly providerSessionId: string
  readonly wslDistro: string | null
}

export type InlineChatProviderHandleIndex = {
  /** False when the database file exists but failed to read; deletion callers must fail closed. */
  readonly readable: boolean
  readonly orcaSessionIds: ReadonlySet<string>
  readonly providerHandleKeys: ReadonlySet<string>
  readonly entries: readonly InlineChatProviderHandleEntry[]
  matchesHistoryRow(row: { agent: string; sessionId: string; filePath?: string }): boolean
  matchesTranscriptPath(target: { agent: string; filePath: string }): boolean
}

const READ_TIMEOUT_MS = 1_500
const MAX_CACHED_DB_PATHS = 64
const EMPTY_SET: ReadonlySet<string> = new Set()
const EMPTY_ENTRIES: readonly InlineChatProviderHandleEntry[] = []

const emptyIndex = (readable: boolean): InlineChatProviderHandleIndex => ({
  readable,
  orcaSessionIds: EMPTY_SET,
  providerHandleKeys: EMPTY_SET,
  entries: EMPTY_ENTRIES,
  matchesHistoryRow: () => false,
  matchesTranscriptPath: () => false
})

const EMPTY_READABLE_INDEX = emptyIndex(true)
const UNREADABLE_INDEX = emptyIndex(false)
const indexCache = new Map<string, { stamp: string; index: InlineChatProviderHandleIndex }>()

onInlineChatRecordWrite((stateDirectory) => {
  invalidateInlineChatProviderHandleIndex(journalDomainDatabasePath(stateDirectory))
})

function cacheKey(domainDbPath: string): string {
  const resolved = resolve(domainDbPath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function defaultInlineChatDomainDbPath(): string | null {
  return hasAppEnvironment() ? journalDomainDatabasePath(getProfileUserDataPath()) : null
}

export function invalidateInlineChatProviderHandleIndex(domainDbPath?: string): void {
  if (domainDbPath === undefined) {
    indexCache.clear()
    return
  }
  indexCache.delete(cacheKey(domainDbPath))
}

function readDbFileStamp(domainDbPath: string): string | null | 'unreadable' {
  try {
    const mainStat = statSync(domainDbPath, { bigint: true, throwIfNoEntry: false })
    if (!mainStat) {
      return null
    }
    const walStat = statSync(`${domainDbPath}-wal`, { bigint: true, throwIfNoEntry: false })
    const walPart = walStat ? `${walStat.ino}:${walStat.size}:${walStat.mtimeNs}` : ''
    return `${mainStat.ino}:${mainStat.size}:${mainStat.mtimeNs}|${walPart}`
  } catch {
    return 'unreadable'
  }
}

function parseInlineChatRecord(rawJson: unknown): Record<string, unknown> | null {
  if (typeof rawJson !== 'string') {
    return null
  }
  try {
    const parsed = asRecord(JSON.parse(rawJson))
    return parsed?.purpose === 'inline-chat' ? parsed : null
  } catch {
    return null
  }
}

function queryInlineChatIndex(domainDbPath: string): InlineChatProviderHandleIndex {
  const db = new SyncDatabase(domainDbPath, {
    readonly: true,
    fileMustExist: true,
    timeout: READ_TIMEOUT_MS
  })
  try {
    db.pragma('query_only = ON')
    const tablePresent = db
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get('agent_session_records')
    if (!tablePresent) {
      return EMPTY_READABLE_INDEX
    }
    const rows = db
      .prepare(
        `SELECT session_id, record_json FROM agent_session_records
         WHERE json_valid(record_json) AND json_extract(record_json, '$.purpose') = 'inline-chat'`
      )
      .all()
    if (rows.length === 0) {
      return EMPTY_READABLE_INDEX
    }
    const orcaSessionIds = new Set<string>()
    const orcaSessionProviders = new Map<string, string>()
    const providerHandleKeys = new Set<string>()
    const entries: InlineChatProviderHandleEntry[] = []

    for (const row of rows) {
      const sessionId = typeof row.session_id === 'string' ? row.session_id : null
      const parsed = parseInlineChatRecord(row.record_json)
      const provider = parsed && typeof parsed.provider === 'string' ? parsed.provider : null
      const location = asRecord(parsed?.location)
      const rawHostId =
        typeof location?.executionHostId === 'string' ? location.executionHostId : null
      if (
        !parsed ||
        !sessionId ||
        !provider ||
        (rawHostId !== null && normalizeExecutionHostId(rawHostId) !== LOCAL_EXECUTION_HOST_ID)
      ) {
        continue
      }
      const wslDistro = typeof location?.wslDistro === 'string' ? location.wslDistro : null
      orcaSessionIds.add(sessionId)
      orcaSessionProviders.set(sessionId, provider)
      const chain = decodePersistedAgentSessionProviderHandleChain(parsed.providerHandleChain)
      for (const providerSessionId of chain
        ? providerHandleChainRowSessionIds(provider, chain)
        : []) {
        providerHandleKeys.add(providerHistoryOwnershipKey({ provider, providerSessionId }))
        entries.push({ sessionId, provider, providerSessionId, wslDistro })
      }
    }
    return orcaSessionIds.size === 0 && providerHandleKeys.size === 0
      ? EMPTY_READABLE_INDEX
      : buildIndex(orcaSessionIds, orcaSessionProviders, providerHandleKeys, entries)
  } finally {
    db.close()
  }
}

function buildIndex(
  orcaSessionIds: ReadonlySet<string>,
  orcaSessionProviders: ReadonlyMap<string, string>,
  providerHandleKeys: ReadonlySet<string>,
  entries: readonly InlineChatProviderHandleEntry[]
): InlineChatProviderHandleIndex {
  return {
    readable: true,
    orcaSessionIds,
    providerHandleKeys,
    entries,
    matchesHistoryRow(row) {
      const journal = row.filePath ? splitOrcaJournalSessionPath(row.filePath) : null
      if (journal) {
        return orcaSessionIds.has(journal.orcaSessionId)
      }
      const owners = historyRowOwners(row.agent)
      const candidates = owners.length > 0 ? owners : [row.agent]
      if (
        candidates.some((provider) =>
          providerHandleKeys.has(
            providerHistoryOwnershipKey({ provider, providerSessionId: row.sessionId })
          )
        )
      ) {
        return true
      }
      if (!row.filePath) {
        const provider = orcaSessionProviders.get(row.sessionId)
        return provider !== undefined && candidates.includes(provider)
      }
      return false
    },
    matchesTranscriptPath(target) {
      const journal = splitOrcaJournalSessionPath(target.filePath)
      if (journal) {
        return orcaSessionIds.has(journal.orcaSessionId)
      }
      if (entries.length === 0) {
        return false
      }
      const owners = new Set<string>(historyRowOwners(target.agent))
      if (owners.size === 0) {
        owners.add(target.agent)
      }
      const requestDistro = parseWslUncPath(target.filePath)?.distro.toLowerCase() ?? null
      return entries.some(
        (entry) =>
          owners.has(entry.provider) &&
          (entry.wslDistro?.toLowerCase() ?? null) === requestDistro &&
          transcriptPathMatchesProviderSessionId(
            target.agent,
            target.filePath,
            entry.providerSessionId
          )
      )
    }
  }
}

function transcriptPathMatchesProviderSessionId(
  agent: string,
  filePath: string,
  providerSessionId: string
): boolean {
  const hashIndex = filePath.lastIndexOf('#')
  if (hashIndex !== -1 && hashIndex < filePath.length - 1) {
    return filePath.slice(hashIndex + 1) === providerSessionId
  }
  const segments = filePath.split(/[\\/]/)
  const fileName = segments.at(-1) ?? ''
  const idLower = providerSessionId.toLowerCase()
  if (agent === 'claude') {
    return (
      fileName.toLowerCase() === `${idLower}.jsonl` ||
      segments.slice(-3, -1).some((segment) => segment.toLowerCase() === idLower)
    )
  }
  if (agent === 'codex') {
    const normalized = fileName.replace(/\.orca-legacy-copy\.[^.\\/]+$/i, '')
    const threadId = codexRolloutThreadId(normalized)
    if (threadId !== null) {
      return threadId === idLower
    }
    const base = normalized.replace(/(?:\.jsonl)?(?:\.zst)?$/i, '').toLowerCase()
    return (
      base === idLower ||
      base.endsWith(`-${idLower}`) ||
      base.startsWith(`${idLower}_`) ||
      base.includes(`-${idLower}_`)
    )
  }
  const base = fileName.replace(/\.(?:jsonl(?:\.zst)?|json|db)$/i, '')
  return (
    segments.at(-2) === providerSessionId ||
    base === providerSessionId ||
    base.endsWith(`-${providerSessionId}`) ||
    base.endsWith(`_${providerSessionId}`)
  )
}

/** Read-only, host-independent index of inline-chat handles from `agent-session-domain.db`. */
export function readInlineChatProviderHandleIndex(
  domainDbPath?: string
): InlineChatProviderHandleIndex {
  const dbPath = domainDbPath ?? defaultInlineChatDomainDbPath()
  if (!dbPath || !isSqliteAvailable()) {
    return EMPTY_READABLE_INDEX
  }
  const key = cacheKey(dbPath)
  const stamp = readDbFileStamp(dbPath)
  if (stamp === null || stamp === 'unreadable') {
    indexCache.delete(key)
    return stamp === null ? EMPTY_READABLE_INDEX : UNREADABLE_INDEX
  }
  const cached = indexCache.get(key)
  if (cached?.stamp === stamp) {
    return cached.index
  }
  try {
    const index = queryInlineChatIndex(dbPath)
    if (indexCache.size >= MAX_CACHED_DB_PATHS) {
      const oldest = indexCache.keys().next().value
      if (oldest !== undefined) {
        indexCache.delete(oldest)
      }
    }
    indexCache.set(key, { stamp, index })
    return index
  } catch (error) {
    indexCache.delete(key)
    console.warn('[inline-chat] Failed to read inline-chat provider handle index:', error)
    return UNREADABLE_INDEX
  }
}

export function readInlineChatProviderHandleIds(domainDbPath?: string): ReadonlySet<string> {
  return readInlineChatProviderHandleIndex(domainDbPath).providerHandleKeys
}

/** Fail-closed transcript protection check for deleted-workspace cleanup sweeps. */
export function isInlineChatTranscriptProtected(
  target: { agent: string; filePath: string },
  domainDbPath?: string
): boolean {
  const index = readInlineChatProviderHandleIndex(domainDbPath)
  return !index.readable || index.matchesTranscriptPath(target)
}
