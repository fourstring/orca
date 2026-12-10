import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import { hasAppEnvironment } from '../../shared/app-lifecycle/app-environment'
import { decodePersistedAgentSessionProviderHandleChain } from '../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle'
import { splitOpenCodeSqliteCandidate } from '../../shared/agent-session/lifecycle/provider-handles/opencode-sqlite-session-path'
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

onInlineChatRecordWrite((stateDirectory) =>
  invalidateInlineChatProviderHandleIndex(journalDomainDatabasePath(stateDirectory))
)

const cacheKey = (domainDbPath: string): string =>
  process.platform === 'win32' ? resolve(domainDbPath).toLowerCase() : resolve(domainDbPath)
const transcriptLookupKey = (provider: string, distroLower: string, idLower: string): string =>
  `${provider}\0${distroLower}\0${idLower}`
const ownerProviders = (agent: string): readonly string[] => {
  const owners = historyRowOwners(agent)
  return owners.length > 0 ? owners : [agent]
}

export const defaultInlineChatDomainDbPath = (): string | null =>
  hasAppEnvironment() ? journalDomainDatabasePath(getProfileUserDataPath()) : null

export function invalidateInlineChatProviderHandleIndex(domainDbPath?: string): void {
  if (domainDbPath === undefined) {
    indexCache.clear()
  } else {
    indexCache.delete(cacheKey(domainDbPath))
  }
}

function readDbFileStamp(domainDbPath: string): string | null | 'unreadable' {
  try {
    const main = statSync(domainDbPath, { bigint: true, throwIfNoEntry: false })
    if (!main) {
      return null
    }
    const wal = statSync(`${domainDbPath}-wal`, { bigint: true, throwIfNoEntry: false })
    return `${main.ino}:${main.size}:${main.mtimeNs}|${wal ? `${wal.ino}:${wal.size}:${wal.mtimeNs}` : ''}`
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
    if (
      !db
        .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get('agent_session_records')
    ) {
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
    const {
      orcaSessionIds,
      orcaSessionProviders,
      providerHandleKeys,
      transcriptLookupKeys,
      entries
    } = readInlineChatEntries(rows)
    if (orcaSessionIds.size === 0 && providerHandleKeys.size === 0) {
      return EMPTY_READABLE_INDEX
    }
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
        const providers = ownerProviders(row.agent)
        if (
          providers.some((provider) =>
            providerHandleKeys.has(
              providerHistoryOwnershipKey({ provider, providerSessionId: row.sessionId })
            )
          )
        ) {
          return true
        }
        if (!row.filePath) {
          const provider = orcaSessionProviders.get(row.sessionId)
          return provider !== undefined && providers.includes(provider)
        }
        return false
      },
      matchesTranscriptPath(target) {
        const journal = splitOrcaJournalSessionPath(target.filePath)
        if (journal) {
          return orcaSessionIds.has(journal.orcaSessionId)
        }
        if (transcriptLookupKeys.size === 0) {
          return false
        }
        const distroLower = parseWslUncPath(target.filePath)?.distro.toLowerCase() ?? ''
        const candidateIds = extractTranscriptCandidateIds(target.agent, target.filePath)
        return ownerProviders(target.agent).some((provider) =>
          candidateIds.some((id) =>
            transcriptLookupKeys.has(transcriptLookupKey(provider, distroLower, id))
          )
        )
      }
    }
  } finally {
    db.close()
  }
}

function readInlineChatEntries(rows: readonly Record<string, unknown>[]) {
  const orcaSessionIds = new Set<string>()
  const orcaSessionProviders = new Map<string, string>()
  const providerHandleKeys = new Set<string>()
  const transcriptLookupKeys = new Set<string>()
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
    const distroLower = wslDistro?.toLowerCase() ?? ''
    orcaSessionIds.add(sessionId)
    orcaSessionProviders.set(sessionId, provider)
    const chain = decodePersistedAgentSessionProviderHandleChain(parsed.providerHandleChain)
    for (const providerSessionId of chain
      ? providerHandleChainRowSessionIds(provider, chain)
      : []) {
      providerHandleKeys.add(providerHistoryOwnershipKey({ provider, providerSessionId }))
      transcriptLookupKeys.add(
        transcriptLookupKey(provider, distroLower, providerSessionId.toLowerCase())
      )
      entries.push({ sessionId, provider, providerSessionId, wslDistro })
    }
  }
  return { orcaSessionIds, orcaSessionProviders, providerHandleKeys, transcriptLookupKeys, entries }
}

function pushDelimitedSuffixes(target: Set<string>, value: string, delimiter: '-' | '_'): void {
  target.add(value)
  for (let i = value.indexOf(delimiter); i !== -1; i = value.indexOf(delimiter, i + 1)) {
    if (i + 1 < value.length) {
      target.add(value.slice(i + 1))
    }
  }
}

function extractTranscriptCandidateIds(agent: string, filePath: string): readonly string[] {
  const sqliteCandidate = splitOpenCodeSqliteCandidate(filePath, 'any')
  if (sqliteCandidate) {
    return [sqliteCandidate.sessionId.toLowerCase()]
  }
  const segments = filePath.split(/[\\/]/)
  const fileName = segments.at(-1) ?? ''
  if (agent === 'claude') {
    const lowerName = fileName.toLowerCase()
    return [
      ...(lowerName.endsWith('.jsonl') ? [lowerName.slice(0, -6)] : []),
      ...segments
        .slice(-3, -1)
        .filter(Boolean)
        .map((segment) => segment.toLowerCase())
    ]
  }
  if (agent === 'codex') {
    const normalized = fileName.replace(/\.orca-legacy-copy\.[^.\\/]+$/i, '')
    const threadId = codexRolloutThreadId(normalized)
    if (threadId !== null) {
      return [threadId]
    }
    const base = normalized.replace(/(?:\.jsonl)?(?:\.zst)?$/i, '').toLowerCase()
    const candidates = new Set<string>([base])
    pushDelimitedSuffixes(candidates, base.split('_')[0] ?? base, '-')
    return [...candidates]
  }
  const base = fileName.replace(/\.(?:jsonl(?:\.zst)?|json|db)$/i, '').toLowerCase()
  const parentDir = segments.at(-2)?.toLowerCase()
  const candidates = new Set<string>(parentDir ? [parentDir] : [])
  pushDelimitedSuffixes(candidates, base, '-')
  pushDelimitedSuffixes(candidates, base, '_')
  return [...candidates]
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
      indexCache.delete(indexCache.keys().next().value!)
    }
    indexCache.set(key, { stamp, index })
    return index
  } catch (error) {
    indexCache.delete(key)
    console.warn('[inline-chat] Failed to read inline-chat provider handle index:', error)
    return UNREADABLE_INDEX
  }
}

export const readInlineChatProviderHandleIds = (domainDbPath?: string): ReadonlySet<string> =>
  readInlineChatProviderHandleIndex(domainDbPath).providerHandleKeys

/** Fail-closed transcript protection check for deleted-workspace cleanup sweeps. */
export function isInlineChatTranscriptProtected(
  target: { agent: string; filePath: string },
  domainDbPath?: string
): boolean {
  const index = readInlineChatProviderHandleIndex(domainDbPath)
  return !index.readable || index.matchesTranscriptPath(target)
}
