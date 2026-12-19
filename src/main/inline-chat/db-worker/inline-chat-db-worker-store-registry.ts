// Worker-local registry of open InlineChatDatabase instances, tracking authoritative physical-open
// generation, backing file identity, and live schema access.
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import type { SqliteSchemaAccess } from '../../sqlite/sqlite-schema-write-floor'
import { InlineChatDatabase } from '../inline-chat-database'
import { InlineChatDatabaseReplacedError } from '../inline-chat-database-types'
import {
  assertExpectedInlineChatDbCreatedAt,
  assertExpectedInlineChatFileIdentity,
  assertExpectedInlineChatOpenGeneration,
  type InlineChatDbOpenState,
  type InlineChatDbWorkerRequest
} from './inline-chat-db-worker-protocol'

const workerInstanceId = randomUUID()
let openGenerationSeq = 0

export const nextInlineChatOpenGeneration = (): string =>
  `${workerInstanceId}:${++openGenerationSeq}`

export type OpenInlineChatEntry = {
  db: InlineChatDatabase
  openGeneration: string
  fileIdentity: string | null
  lastSchemaAccess: SqliteSchemaAccess
  lastDbCreatedAt: number | null
  nowMs: number | undefined
}

const opened = new Map<string, OpenInlineChatEntry>()

export const physicalInlineChatDbPath = (pathKey: string): string =>
  pathKey.startsWith(':memory:') ? ':memory:' : pathKey

const isEnoent = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'

export function readInlineChatFileIdentity(
  physicalPath: string
): { exists: true; identity: string } | { exists: false } {
  try {
    const info = fs.statSync(physicalPath, { bigint: true })
    return { exists: true, identity: `${info.dev.toString()}:${info.ino.toString()}` }
  } catch (error) {
    if (isEnoent(error)) {
      return { exists: false }
    }
    throw error
  }
}

export const snapshotInlineChatOpenState = (entry: OpenInlineChatEntry): InlineChatDbOpenState => ({
  openGeneration: entry.openGeneration,
  fileIdentity: entry.fileIdentity,
  schemaAccess: entry.db.schemaAccess,
  readOnly: entry.db.readOnly,
  dbCreatedAt: entry.db.getDbCreatedAt()
})

export const getOpenedInlineChatEntry = (pathKey: string): OpenInlineChatEntry | undefined =>
  opened.get(pathKey)

export const getOpenedInlineChatEntries = (): IterableIterator<OpenInlineChatEntry> =>
  opened.values()

export function currentInlineChatOpenState(pathKey: string): InlineChatDbOpenState | undefined {
  const entry = opened.get(pathKey)
  return entry?.db.isOpen() ? snapshotInlineChatOpenState(entry) : undefined
}

export function closeOpenedInlineChatEntry(pathKey: string): void {
  const existing = opened.get(pathKey)
  if (existing) {
    existing.db.close()
    opened.delete(pathKey)
  }
}

export function closeAllOpenedInlineChatEntries(): void {
  for (const entry of opened.values()) {
    entry.db.close()
  }
  opened.clear()
}

export function recordEntryAccessChange(entry: OpenInlineChatEntry): void {
  const nextAccess = entry.db.schemaAccess
  const nextCreatedAt = entry.db.getDbCreatedAt()
  if (nextAccess !== entry.lastSchemaAccess || nextCreatedAt !== entry.lastDbCreatedAt) {
    entry.lastSchemaAccess = nextAccess
    entry.lastDbCreatedAt = nextCreatedAt
    entry.openGeneration = nextInlineChatOpenGeneration()
  }
}

/** Evicts a file-backed entry when its logical db_created_at watermark changes so fresh opens bootstrap cleanly. */
export function syncEntryAccessOrEvict(
  pathKey: string,
  entry: OpenInlineChatEntry,
  onEvictedOpenState?: (openState: InlineChatDbOpenState) => void
): InlineChatDbOpenState | null {
  const prevDbCreatedAt = entry.lastDbCreatedAt
  const nextDbCreatedAt = entry.db.getDbCreatedAt()
  recordEntryAccessChange(entry)
  if (
    physicalInlineChatDbPath(pathKey) !== ':memory:' &&
    prevDbCreatedAt !== null &&
    nextDbCreatedAt !== prevDbCreatedAt
  ) {
    const evictedState = snapshotInlineChatOpenState(entry)
    entry.db.close()
    opened.delete(pathKey)
    onEvictedOpenState?.(evictedState)
    return evictedState
  }
  return null
}

function runOrEvictInvalidWatermark<T>(
  pathKey: string,
  entry: OpenInlineChatEntry,
  onEvictedOpenState: ((openState: InlineChatDbOpenState) => void) | undefined,
  action: () => T
): T {
  try {
    return action()
  } catch (error) {
    if (error instanceof InlineChatDatabaseReplacedError) {
      if (syncEntryAccessOrEvict(pathKey, entry, onEvictedOpenState) === null) {
        entry.db.close()
        opened.delete(pathKey)
      }
    }
    throw error
  }
}

type InlineChatEntryFences = Pick<
  InlineChatDbWorkerRequest,
  'expectedFileIdentity' | 'expectedDbCreatedAt' | 'expectedOpenGeneration'
>

export function syncEntryIdentityAndAccess(
  pathKey: string,
  entry: OpenInlineChatEntry,
  refreshSchema: boolean,
  onEvictedOpenState?: (openState: InlineChatDbOpenState) => void,
  nowMs?: number,
  fences: InlineChatEntryFences = {}
): boolean {
  if (!entry.db.isOpen()) {
    opened.delete(pathKey)
    return false
  }
  const physicalPath = physicalInlineChatDbPath(pathKey)
  if (physicalPath !== ':memory:') {
    const fileState = readInlineChatFileIdentity(physicalPath)
    if (!fileState.exists || fileState.identity !== entry.fileIdentity) {
      entry.db.close()
      opened.delete(pathKey)
      return false
    }
  }
  // Verify caller physical identity before any write-capable schema refresh or watermark write.
  assertExpectedInlineChatFileIdentity(entry.fileIdentity, fences.expectedFileIdentity)
  if (!refreshSchema) {
    return true
  }
  assertExpectedInlineChatOpenGeneration(entry.openGeneration, fences.expectedOpenGeneration)
  const liveDbCreatedAt = runOrEvictInvalidWatermark(pathKey, entry, onEvictedOpenState, () =>
    entry.db.readLiveDbCreatedAt()
  )
  if (fences.expectedDbCreatedAt != null && liveDbCreatedAt !== fences.expectedDbCreatedAt) {
    syncEntryAccessOrEvict(pathKey, entry, onEvictedOpenState)
    throw new InlineChatDatabaseReplacedError('Inline chat database logical identity changed')
  }
  if (
    physicalPath !== ':memory:' &&
    entry.lastDbCreatedAt !== null &&
    liveDbCreatedAt !== entry.lastDbCreatedAt
  ) {
    syncEntryAccessOrEvict(pathKey, entry, onEvictedOpenState)
    return false
  }
  const previousNowMs = entry.nowMs
  entry.nowMs = nowMs
  try {
    runOrEvictInvalidWatermark(pathKey, entry, onEvictedOpenState, () =>
      entry.db.refreshSchemaAccess()
    )
  } finally {
    entry.nowMs = previousNowMs
  }
  return syncEntryAccessOrEvict(pathKey, entry, onEvictedOpenState) === null
}

export type OpenFreshInlineChatOptions = {
  fileMustExist?: boolean
  expectedPreOpenIdentity?: string | null
  expectedDbCreatedAt?: number | null
}

function assertDiskIdentityMatches(
  physicalPath: string,
  expectedId: string | null | undefined,
  message: string
): string {
  const current = readInlineChatFileIdentity(physicalPath)
  if (!current.exists || (expectedId != null && current.identity !== expectedId)) {
    throw new InlineChatDatabaseReplacedError(message)
  }
  return current.identity
}

export function openFreshInlineChatEntry(
  pathKey: string,
  nowMs?: number,
  options: OpenFreshInlineChatOptions = {}
): OpenInlineChatEntry {
  const physicalPath = physicalInlineChatDbPath(pathKey)
  const clock: { nowMs: number | undefined } = { nowMs }
  const expectedPreId = options.expectedPreOpenIdentity
  const verifyPreOpenIdentity =
    physicalPath !== ':memory:' && expectedPreId !== undefined && expectedPreId !== null
      ? () =>
          void assertDiskIdentityMatches(
            physicalPath,
            expectedPreId,
            'Inline chat database file vanished or changed before initialization'
          )
      : undefined
  const requireExistingFile =
    options.fileMustExist === true ||
    (physicalPath !== ':memory:' &&
      options.expectedDbCreatedAt !== undefined &&
      options.expectedDbCreatedAt !== null)
  let db: InlineChatDatabase
  try {
    db = InlineChatDatabase.open(physicalPath, {
      now: () => clock.nowMs ?? Date.now(),
      ...(requireExistingFile ? { fileMustExist: true } : {}),
      ...(options.expectedDbCreatedAt !== undefined
        ? { expectedDbCreatedAt: options.expectedDbCreatedAt }
        : {}),
      ...(verifyPreOpenIdentity ? { beforeBootstrap: verifyPreOpenIdentity } : {})
    })
  } catch (error) {
    if (!(error instanceof InlineChatDatabaseReplacedError) && verifyPreOpenIdentity) {
      assertDiskIdentityMatches(
        physicalPath,
        expectedPreId,
        'Inline chat database file vanished or changed during open'
      )
    }
    throw error
  }
  clock.nowMs = undefined
  let fileIdentity: string | null = null
  if (physicalPath !== ':memory:') {
    try {
      fileIdentity = assertDiskIdentityMatches(
        physicalPath,
        expectedPreId,
        'Inline chat database file vanished during open'
      )
    } catch (error) {
      db.close()
      throw error
    }
  }
  const entry: OpenInlineChatEntry = {
    db,
    openGeneration: nextInlineChatOpenGeneration(),
    fileIdentity,
    lastSchemaAccess: db.schemaAccess,
    lastDbCreatedAt: db.getDbCreatedAt(),
    nowMs: undefined
  }
  Object.defineProperty(entry, 'nowMs', {
    get: () => clock.nowMs,
    set: (value: number | undefined) => {
      clock.nowMs = value
    },
    enumerable: true
  })
  opened.set(pathKey, entry)
  return entry
}

export function reopenExistingInlineChatEntry(
  pathKey: string,
  nowMs?: number,
  fences: InlineChatEntryFences = {}
): OpenInlineChatEntry {
  if (pathKey.startsWith(':memory:')) {
    throw new Error('InlineChatDatabase is closed')
  }
  if (fences.expectedOpenGeneration !== undefined) {
    throw new InlineChatDatabaseReplacedError('Inline chat database open generation changed')
  }
  const fileState = readInlineChatFileIdentity(physicalInlineChatDbPath(pathKey))
  if (!fileState.exists) {
    throw new InlineChatDatabaseReplacedError('Inline chat database file no longer exists')
  }
  assertExpectedInlineChatFileIdentity(fileState.identity, fences.expectedFileIdentity)
  return openFreshInlineChatEntry(pathKey, nowMs, {
    fileMustExist: true,
    expectedPreOpenIdentity: fileState.identity,
    expectedDbCreatedAt: fences.expectedDbCreatedAt
  })
}

export function assertInlineChatRequestFences(
  request: InlineChatDbWorkerRequest,
  entry: OpenInlineChatEntry,
  onEvictedOpenState?: (openState: InlineChatDbOpenState) => void
): void {
  assertExpectedInlineChatFileIdentity(entry.fileIdentity, request.expectedFileIdentity)
  const liveDbCreatedAt = runOrEvictInvalidWatermark(request.path, entry, onEvictedOpenState, () =>
    entry.db.readLiveDbCreatedAt()
  )
  syncEntryAccessOrEvict(request.path, entry, onEvictedOpenState)
  assertExpectedInlineChatDbCreatedAt(liveDbCreatedAt, request.expectedDbCreatedAt)
  assertExpectedInlineChatOpenGeneration(entry.openGeneration, request.expectedOpenGeneration)
}
