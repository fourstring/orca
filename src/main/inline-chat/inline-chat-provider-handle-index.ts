import fsPromises from 'node:fs/promises'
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
import type {
  DomainDbStampConfirmResult,
  DomainProviderHandleReadResult
} from './db-worker/inline-chat-db-worker-protocol'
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
  | { readonly kind: 'changed' }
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
    const info = await fsPromises.stat(filePath, { bigint: true })
    return { kind: 'present', token: `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}` }
  } catch (error) {
    return isMissingPathError(error) ? { kind: 'missing' } : { kind: 'unreadable' }
  }
}

/** Revalidates both the main DB file and `-wal` across trailing awaits so neither replacement nor WAL-only commits assemble a stale stamp. */
async function readDbFileStamp(domainDbPath: string): Promise<DbFileStampResult> {
  const mainBefore = await statOptionalBigInt(domainDbPath)
  if (mainBefore.kind !== 'present') {
    return mainBefore
  }
  const walBefore = await statOptionalBigInt(`${domainDbPath}-wal`)
  if (walBefore.kind === 'unreadable') {
    return { kind: 'unreadable' }
  }
  const mainAfter = await statOptionalBigInt(domainDbPath)
  if (mainAfter.kind !== 'present') {
    return mainAfter
  }
  if (mainAfter.token !== mainBefore.token) {
    return { kind: 'changed' }
  }
  const walAfter = await statOptionalBigInt(`${domainDbPath}-wal`)
  if (walAfter.kind === 'unreadable') {
    return { kind: 'unreadable' }
  }
  const walBeforeToken = walBefore.kind === 'present' ? walBefore.token : ''
  const walAfterToken = walAfter.kind === 'present' ? walAfter.token : ''
  if (walAfterToken !== walBeforeToken) {
    return { kind: 'changed' }
  }
  return { kind: 'present', stamp: `${mainBefore.token}|${walBeforeToken}` }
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

type ReadProviderHandleIndexResult = {
  index: InlineChatProviderHandleIndex
  fromCache: boolean
}

async function readInlineChatProviderHandleIndexInternal(
  domainDbPath: string | undefined,
  options: { bypassCache?: boolean } = {}
): Promise<ReadProviderHandleIndexResult> {
  if (!isSqliteAvailable()) {
    return { index: UNREADABLE_INDEX, fromCache: false }
  }
  const explicitPath = domainDbPath !== undefined
  const dbPath = domainDbPath ?? defaultInlineChatDomainDbPath()
  if (!dbPath) {
    return { index: UNREADABLE_INDEX, fromCache: false }
  }
  const key = cacheKey(dbPath)
  for (let attempt = 0; attempt < MAX_INDEX_READ_ATTEMPTS; attempt += 1) {
    const startGeneration = invalidationGeneration
    const stampResult = await readDbFileStamp(dbPath)
    if (invalidationGeneration !== startGeneration) {
      indexCache.delete(key)
      continue
    }
    if (stampResult.kind === 'changed') {
      indexCache.delete(key)
      continue
    }
    if (stampResult.kind === 'unreadable') {
      indexCache.delete(key)
      return { index: UNREADABLE_INDEX, fromCache: false }
    }
    if (stampResult.kind === 'missing') {
      indexCache.delete(key)
      if (explicitPath || observedPresentDbKeys.has(key)) {
        return { index: UNREADABLE_INDEX, fromCache: false }
      }
      const verifiedFresh = await isVerifiedFreshProfileWithoutDomainDb(dbPath)
      if (invalidationGeneration !== startGeneration) {
        continue
      }
      return { index: verifiedFresh ? EMPTY_READABLE_INDEX : UNREADABLE_INDEX, fromCache: false }
    }
    observedPresentDbKeys.add(key)
    const { stamp } = stampResult
    const cached = !options.bypassCache ? indexCache.get(key) : undefined
    if (
      cached &&
      cached.stamp === stamp &&
      cached.generation === startGeneration &&
      invalidationGeneration === startGeneration
    ) {
      return { index: cached.index, fromCache: true }
    }
    if (isSharedInlineChatDbWorkerClientDisposed()) {
      indexCache.delete(key)
      return { index: UNREADABLE_INDEX, fromCache: false }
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
      return { index: UNREADABLE_INDEX, fromCache: false }
    }
    if (invalidationGeneration !== startGeneration) {
      indexCache.delete(key)
      continue
    }
    if (!result.readable) {
      indexCache.delete(key)
      if (result.changed) {
        continue
      }
      if (result.warning) {
        console.warn(
          '[inline-chat] Failed to read inline-chat provider handle index:',
          result.warning
        )
      }
      return { index: UNREADABLE_INDEX, fromCache: false }
    }
    if (result.fileStamp !== undefined && result.fileStamp !== stamp) {
      indexCache.delete(key)
      continue
    }
    const postStamp = await readDbFileStamp(dbPath)
    if (invalidationGeneration !== startGeneration) {
      indexCache.delete(key)
      continue
    }
    if (postStamp.kind === 'changed') {
      indexCache.delete(key)
      continue
    }
    if (postStamp.kind !== 'present') {
      indexCache.delete(key)
      return { index: UNREADABLE_INDEX, fromCache: false }
    }
    if (postStamp.stamp !== stamp) {
      indexCache.delete(key)
      continue
    }
    if (isSharedInlineChatDbWorkerClientDisposed()) {
      indexCache.delete(key)
      return { index: UNREADABLE_INDEX, fromCache: false }
    }
    let confirmed: DomainDbStampConfirmResult
    try {
      confirmed = await getSharedInlineChatDbWorkerClient().confirmDomainDbStamp(
        dbPath,
        stamp,
        result.snapshotStamp
      )
    } catch (error) {
      indexCache.delete(key)
      if (
        !isSharedInlineChatDbWorkerClientDisposed() &&
        invalidationGeneration !== startGeneration
      ) {
        continue
      }
      console.warn('[inline-chat] Failed to confirm inline-chat provider handle index:', error)
      return { index: UNREADABLE_INDEX, fromCache: false }
    }
    if (invalidationGeneration !== startGeneration || confirmed.kind === 'changed') {
      indexCache.delete(key)
      continue
    }
    if (confirmed.kind !== 'matched') {
      indexCache.delete(key)
      return { index: UNREADABLE_INDEX, fromCache: false }
    }
    const index = buildInlineChatIndexFromRows(result.rows)
    if (!index.readable) {
      indexCache.delete(key)
      return { index: UNREADABLE_INDEX, fromCache: false }
    }
    if (invalidationGeneration !== startGeneration) {
      indexCache.delete(key)
      continue
    }
    if (indexCache.size >= MAX_CACHED_DB_PATHS) {
      indexCache.delete(indexCache.keys().next().value!)
    }
    indexCache.set(key, { stamp, generation: startGeneration, index })
    return { index, fromCache: false }
  }
  indexCache.delete(key)
  return { index: UNREADABLE_INDEX, fromCache: false }
}

/** Read-only, host-independent index of inline-chat handles from `agent-session-domain.db`. */
export async function readInlineChatProviderHandleIndex(
  domainDbPath?: string
): Promise<InlineChatProviderHandleIndex> {
  return (await readInlineChatProviderHandleIndexInternal(domainDbPath)).index
}

export const readInlineChatProviderHandleIds = async (
  domainDbPath?: string
): Promise<ReadonlySet<string>> =>
  (await readInlineChatProviderHandleIndex(domainDbPath)).providerHandleKeys

/** Fail-closed transcript protection check for deleted-workspace cleanup sweeps; never authorizes deletion from a cached negative. */
export async function isInlineChatTranscriptProtected(
  target: { agent: string; filePath: string },
  domainDbPath?: string
): Promise<boolean> {
  const initial = await readInlineChatProviderHandleIndexInternal(domainDbPath)
  if (!initial.index.readable || initial.index.matchesTranscriptPath(target)) {
    return true
  }
  if (!initial.fromCache) {
    return false
  }
  const fresh = await readInlineChatProviderHandleIndexInternal(domainDbPath, { bypassCache: true })
  return !fresh.index.readable || fresh.index.matchesTranscriptPath(target)
}
