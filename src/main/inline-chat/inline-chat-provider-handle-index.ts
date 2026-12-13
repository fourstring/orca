import { stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { hasAppEnvironment } from '../../shared/app-lifecycle/app-environment'
import { journalDomainDatabasePath } from '../native-chat/agent-session-journal/database/journal-host-database'
import { getProfileUserDataPath } from '../orca-profiles/profile-storage-paths'
import { onInlineChatRecordWrite } from '../runtime/agent-session/records/agent-session-records-changed'
import { isSqliteAvailable } from '../sqlite/sqlite-availability'
import {
  getSharedInlineChatDbWorkerClient,
  isSharedInlineChatDbWorkerClientDisposed
} from './db-worker/inline-chat-db-worker-client'
import type { DomainProviderHandleReadResult } from './db-worker/inline-chat-db-worker-protocol'
import {
  buildInlineChatIndexFromRows,
  EMPTY_READABLE_INDEX,
  UNREADABLE_INDEX,
  type InlineChatProviderHandleEntry,
  type InlineChatProviderHandleIndex
} from './inline-chat-provider-handle-matcher'

export type { InlineChatProviderHandleEntry, InlineChatProviderHandleIndex }

const MAX_CACHED_DB_PATHS = 64
const MAX_INDEX_READ_ATTEMPTS = 4
const INLINE_CHAT_DB_FILENAME = 'inline-chats.db'

const indexCache = new Map<
  string,
  { stamp: string; generation: number; index: InlineChatProviderHandleIndex }
>()
const observedPresentDbKeys = new Set<string>()
let invalidationGeneration = 0

onInlineChatRecordWrite((stateDirectory) => {
  const dbPath = journalDomainDatabasePath(stateDirectory)
  observedPresentDbKeys.add(cacheKey(dbPath))
  invalidateInlineChatProviderHandleIndex(dbPath)
})

const cacheKey = (domainDbPath: string): string =>
  process.platform === 'win32' ? resolve(domainDbPath).toLowerCase() : resolve(domainDbPath)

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

/** Clears test-scoped presence memory alongside the cache (never call in production). */
export function resetInlineChatProviderHandleIndexForTests(): void {
  invalidationGeneration += 1
  indexCache.clear()
  observedPresentDbKeys.clear()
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

/** Positive evidence that a default profile has never created domain or inline-chat databases. */
async function isVerifiedFreshProfileWithoutDomainDb(domainDbPath: string): Promise<boolean> {
  const profileDir = dirname(domainDbPath)
  const siblingPaths = [
    `${domainDbPath}-wal`,
    `${domainDbPath}-shm`,
    `${domainDbPath}-journal`,
    join(profileDir, INLINE_CHAT_DB_FILENAME),
    join(profileDir, `${INLINE_CHAT_DB_FILENAME}-wal`),
    join(profileDir, `${INLINE_CHAT_DB_FILENAME}-shm`)
  ]
  const probes = await Promise.all(siblingPaths.map((filePath) => statOptionalBigInt(filePath)))
  if (probes.some((probe) => probe.kind !== 'missing')) {
    return false
  }
  return (await statOptionalBigInt(domainDbPath)).kind === 'missing'
}

/** Read-only, host-independent index of inline-chat handles from `agent-session-domain.db`. */
export async function readInlineChatProviderHandleIndex(
  domainDbPath?: string
): Promise<InlineChatProviderHandleIndex> {
  if (!isSqliteAvailable()) {
    return UNREADABLE_INDEX
  }
  const explicitPath = domainDbPath !== undefined
  const dbPath = domainDbPath ?? defaultInlineChatDomainDbPath()
  if (!dbPath) {
    return UNREADABLE_INDEX
  }
  const key = cacheKey(dbPath)
  for (let attempt = 0; attempt < MAX_INDEX_READ_ATTEMPTS; attempt += 1) {
    const startGeneration = invalidationGeneration
    const stampResult = await readDbFileStamp(dbPath)
    if (invalidationGeneration !== startGeneration) {
      indexCache.delete(key)
      continue
    }
    if (stampResult.kind === 'unreadable') {
      indexCache.delete(key)
      return UNREADABLE_INDEX
    }
    if (stampResult.kind === 'missing') {
      indexCache.delete(key)
      if (explicitPath || observedPresentDbKeys.has(key)) {
        return UNREADABLE_INDEX
      }
      const verifiedFresh = await isVerifiedFreshProfileWithoutDomainDb(dbPath)
      if (invalidationGeneration !== startGeneration) {
        continue
      }
      return verifiedFresh ? EMPTY_READABLE_INDEX : UNREADABLE_INDEX
    }
    observedPresentDbKeys.add(key)
    const { stamp } = stampResult
    const cached = indexCache.get(key)
    if (
      cached &&
      cached.stamp === stamp &&
      cached.generation === startGeneration &&
      invalidationGeneration === startGeneration
    ) {
      return cached.index
    }
    if (isSharedInlineChatDbWorkerClientDisposed()) {
      indexCache.delete(key)
      return UNREADABLE_INDEX
    }
    let result: DomainProviderHandleReadResult
    try {
      result = await getSharedInlineChatDbWorkerClient().readDomainProviderHandleRows(dbPath)
    } catch (error) {
      indexCache.delete(key)
      if (invalidationGeneration !== startGeneration) {
        continue
      }
      console.warn('[inline-chat] Failed to read inline-chat provider handle index:', error)
      return UNREADABLE_INDEX
    }
    if (invalidationGeneration !== startGeneration) {
      indexCache.delete(key)
      continue
    }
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
    const postStamp = await readDbFileStamp(dbPath)
    if (invalidationGeneration !== startGeneration) {
      indexCache.delete(key)
      continue
    }
    if (postStamp.kind !== 'present') {
      indexCache.delete(key)
      return UNREADABLE_INDEX
    }
    if (postStamp.stamp !== stamp) {
      indexCache.delete(key)
      continue
    }
    const index = buildInlineChatIndexFromRows(result.rows)
    if (!index.readable) {
      indexCache.delete(key)
      return UNREADABLE_INDEX
    }
    if (invalidationGeneration !== startGeneration) {
      indexCache.delete(key)
      continue
    }
    if (indexCache.size >= MAX_CACHED_DB_PATHS) {
      indexCache.delete(indexCache.keys().next().value!)
    }
    indexCache.set(key, { stamp, generation: startGeneration, index })
    return index
  }
  indexCache.delete(key)
  return UNREADABLE_INDEX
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
