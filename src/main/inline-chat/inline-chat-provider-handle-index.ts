import { stat } from 'node:fs/promises'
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
import { journalDomainDatabasePath } from '../native-chat/agent-session-journal/database/journal-host-database'
import { getProfileUserDataPath } from '../orca-profiles/profile-storage-paths'
import { onInlineChatRecordWrite } from '../runtime/agent-session/records/agent-session-records-changed'
import { isSqliteAvailable } from '../sqlite/sqlite-availability'
import { getSharedInlineChatDbWorkerClient } from './db-worker/inline-chat-db-worker-client'
import type { DomainProviderHandleRow } from './db-worker/inline-chat-db-worker-protocol'
import { extractInlineChatTranscriptCandidateIds } from './inline-chat-transcript-candidate-ids'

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
let invalidationGeneration = 0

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
  invalidationGeneration += 1
  if (domainDbPath === undefined) {
    indexCache.clear()
  } else {
    indexCache.delete(cacheKey(domainDbPath))
  }
}

type DbFileStampResult =
  | { readonly kind: 'missing' }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'present'; readonly stamp: string }

function isMissingPathError(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  )
}

async function statOptionalBigInt(
  filePath: string
): Promise<{ kind: 'missing' } | { kind: 'unreadable' } | { kind: 'present'; token: string }> {
  try {
    const info = await stat(filePath, { bigint: true })
    return { kind: 'present', token: `${info.ino}:${info.size}:${info.mtimeNs}` }
  } catch (error) {
    return isMissingPathError(error) ? { kind: 'missing' } : { kind: 'unreadable' }
  }
}

async function readDbFileStamp(domainDbPath: string): Promise<DbFileStampResult> {
  const main = await statOptionalBigInt(domainDbPath)
  if (main.kind !== 'present') {
    return main
  }
  const wal = await statOptionalBigInt(`${domainDbPath}-wal`)
  if (wal.kind === 'unreadable') {
    return { kind: 'unreadable' }
  }
  return {
    kind: 'present',
    stamp: `${main.token}|${wal.kind === 'present' ? wal.token : ''}`
  }
}

function parseInlineChatRecord(rawJson: string): Record<string, unknown> | null {
  try {
    const parsed = asRecord(JSON.parse(rawJson))
    return parsed?.purpose === 'inline-chat' ? parsed : null
  } catch {
    return null
  }
}

function buildInlineChatIndexFromRows(
  rows: readonly DomainProviderHandleRow[]
): InlineChatProviderHandleIndex {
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
      const candidateIds = extractInlineChatTranscriptCandidateIds(target.agent, target.filePath)
      return ownerProviders(target.agent).some((provider) =>
        candidateIds.some((id) =>
          transcriptLookupKeys.has(transcriptLookupKey(provider, distroLower, id))
        )
      )
    }
  }
}

function readInlineChatEntries(rows: readonly DomainProviderHandleRow[]) {
  const orcaSessionIds = new Set<string>()
  const orcaSessionProviders = new Map<string, string>()
  const providerHandleKeys = new Set<string>()
  const transcriptLookupKeys = new Set<string>()
  const entries: InlineChatProviderHandleEntry[] = []
  for (const row of rows) {
    const parsed = parseInlineChatRecord(row.recordJson)
    const provider = parsed && typeof parsed.provider === 'string' ? parsed.provider : null
    const location = asRecord(parsed?.location)
    const rawHostId =
      typeof location?.executionHostId === 'string' ? location.executionHostId : null
    if (
      !parsed ||
      !row.sessionId ||
      !provider ||
      (rawHostId !== null && normalizeExecutionHostId(rawHostId) !== LOCAL_EXECUTION_HOST_ID)
    ) {
      continue
    }
    const wslDistro = typeof location?.wslDistro === 'string' ? location.wslDistro : null
    const distroLower = wslDistro?.toLowerCase() ?? ''
    orcaSessionIds.add(row.sessionId)
    orcaSessionProviders.set(row.sessionId, provider)
    const chain = decodePersistedAgentSessionProviderHandleChain(parsed.providerHandleChain)
    for (const providerSessionId of chain
      ? providerHandleChainRowSessionIds(provider, chain)
      : []) {
      providerHandleKeys.add(providerHistoryOwnershipKey({ provider, providerSessionId }))
      transcriptLookupKeys.add(
        transcriptLookupKey(provider, distroLower, providerSessionId.toLowerCase())
      )
      entries.push({ sessionId: row.sessionId, provider, providerSessionId, wslDistro })
    }
  }
  return { orcaSessionIds, orcaSessionProviders, providerHandleKeys, transcriptLookupKeys, entries }
}

/** Read-only, host-independent index of inline-chat handles from `agent-session-domain.db`. */
export async function readInlineChatProviderHandleIndex(
  domainDbPath?: string
): Promise<InlineChatProviderHandleIndex> {
  const dbPath = domainDbPath ?? defaultInlineChatDomainDbPath()
  if (!dbPath || !isSqliteAvailable()) {
    return EMPTY_READABLE_INDEX
  }
  const key = cacheKey(dbPath)
  const startGeneration = invalidationGeneration
  const stampResult = await readDbFileStamp(dbPath)
  if (stampResult.kind !== 'present') {
    indexCache.delete(key)
    return stampResult.kind === 'missing' ? EMPTY_READABLE_INDEX : UNREADABLE_INDEX
  }
  const { stamp } = stampResult
  const cached = indexCache.get(key)
  if (cached?.stamp === stamp) {
    return cached.index
  }
  try {
    const result = await getSharedInlineChatDbWorkerClient().readDomainProviderHandleRows(dbPath)
    if (!result.readable) {
      indexCache.delete(key)
      if (result.warning) {
        console.warn(
          '[inline-chat] Failed to read inline-chat provider handle index:',
          result.warning
        )
      }
      return UNREADABLE_INDEX
    }
    const index = buildInlineChatIndexFromRows(result.rows)
    if (startGeneration === invalidationGeneration) {
      if (indexCache.size >= MAX_CACHED_DB_PATHS) {
        indexCache.delete(indexCache.keys().next().value!)
      }
      indexCache.set(key, { stamp, index })
    }
    return index
  } catch (error) {
    indexCache.delete(key)
    console.warn('[inline-chat] Failed to read inline-chat provider handle index:', error)
    return UNREADABLE_INDEX
  }
}

export const readInlineChatProviderHandleIds = async (
  domainDbPath?: string
): Promise<ReadonlySet<string>> =>
  (await readInlineChatProviderHandleIndex(domainDbPath)).providerHandleKeys

/** Fail-closed transcript protection check for deleted-workspace cleanup sweeps. */
export async function isInlineChatTranscriptProtected(
  target: { agent: string; filePath: string },
  domainDbPath?: string
): Promise<boolean> {
  const index = await readInlineChatProviderHandleIndex(domainDbPath)
  return !index.readable || index.matchesTranscriptPath(target)
}
