// Worker-local registry of open InlineChatDatabase instances, tracking authoritative physical-open
// generation, backing file identity, and live schema access.
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import type { SqliteSchemaAccess } from '../../sqlite/sqlite-schema-write-floor'
import { InlineChatDatabase } from '../inline-chat-database'
import { InlineChatDatabaseReplacedError } from '../inline-chat-database-types'
import type {
  InlineChatDbOpenState,
  InlineChatDbWorkerRequest
} from './inline-chat-db-worker-protocol'

const workerInstanceId = randomUUID()
let openGenerationSeq = 0

export function nextInlineChatOpenGeneration(): string {
  return `${workerInstanceId}:${++openGenerationSeq}`
}

export type OpenInlineChatEntry = {
  db: InlineChatDatabase
  openGeneration: string
  fileIdentity: string | null
  lastSchemaAccess: SqliteSchemaAccess
  lastDbCreatedAt: number | null
  nowMs: number | undefined
}

const opened = new Map<string, OpenInlineChatEntry>()

export function physicalInlineChatDbPath(pathKey: string): string {
  return pathKey.startsWith(':memory:') ? ':memory:' : pathKey
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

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

export function snapshotInlineChatOpenState(entry: OpenInlineChatEntry): InlineChatDbOpenState {
  return {
    openGeneration: entry.openGeneration,
    fileIdentity: entry.fileIdentity,
    schemaAccess: entry.db.schemaAccess,
    readOnly: entry.db.readOnly,
    dbCreatedAt: entry.db.getDbCreatedAt()
  }
}

export function getOpenedInlineChatEntry(pathKey: string): OpenInlineChatEntry | undefined {
  return opened.get(pathKey)
}

export function getOpenedInlineChatEntries(): IterableIterator<OpenInlineChatEntry> {
  return opened.values()
}

export function currentInlineChatOpenState(pathKey: string): InlineChatDbOpenState | undefined {
  const entry = opened.get(pathKey)
  return entry && entry.db.isOpen() ? snapshotInlineChatOpenState(entry) : undefined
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

export function syncEntryIdentityAndAccess(
  pathKey: string,
  entry: OpenInlineChatEntry,
  refreshSchema: boolean,
  onEvictedOpenState?: (openState: InlineChatDbOpenState) => void,
  nowMs?: number,
  expectedDbCreatedAt?: number | null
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
  if (refreshSchema) {
    if (
      expectedDbCreatedAt !== undefined &&
      expectedDbCreatedAt !== null &&
      entry.db.readLiveDbCreatedAt() !== expectedDbCreatedAt
    ) {
      syncEntryAccessOrEvict(pathKey, entry, onEvictedOpenState)
      throw new InlineChatDatabaseReplacedError('Inline chat database logical identity changed')
    }
    const previousNowMs = entry.nowMs
    entry.nowMs = nowMs
    try {
      entry.db.refreshSchemaAccess()
    } finally {
      entry.nowMs = previousNowMs
    }
    if (syncEntryAccessOrEvict(pathKey, entry, onEvictedOpenState) !== null) {
      return false
    }
  }
  return true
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

export type OpenFreshInlineChatOptions = {
  fileMustExist?: boolean
  expectedPreOpenIdentity?: string | null
  expectedDbCreatedAt?: number | null
}

export function openFreshInlineChatEntry(
  pathKey: string,
  nowMs?: number,
  options: OpenFreshInlineChatOptions = {}
): OpenInlineChatEntry {
  const physicalPath = physicalInlineChatDbPath(pathKey)
  const clock: { nowMs: number | undefined } = { nowMs }
  const verifyPreOpenIdentity =
    physicalPath !== ':memory:' &&
    options.expectedPreOpenIdentity !== undefined &&
    options.expectedPreOpenIdentity !== null
      ? () => {
          const current = readInlineChatFileIdentity(physicalPath)
          if (!current.exists || current.identity !== options.expectedPreOpenIdentity) {
            throw new InlineChatDatabaseReplacedError(
              'Inline chat database file vanished or changed before initialization'
            )
          }
        }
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
    if (error instanceof InlineChatDatabaseReplacedError) {
      throw error
    }
    if (verifyPreOpenIdentity) {
      const after = readInlineChatFileIdentity(physicalPath)
      if (!after.exists || after.identity !== options.expectedPreOpenIdentity) {
        throw new InlineChatDatabaseReplacedError(
          'Inline chat database file vanished or changed during open'
        )
      }
    }
    throw error
  }
  clock.nowMs = undefined
  let fileIdentity: string | null = null
  if (physicalPath !== ':memory:') {
    const fileState = readInlineChatFileIdentity(physicalPath)
    if (
      !fileState.exists ||
      (options.expectedPreOpenIdentity !== undefined &&
        options.expectedPreOpenIdentity !== null &&
        fileState.identity !== options.expectedPreOpenIdentity)
    ) {
      db.close()
      throw new InlineChatDatabaseReplacedError('Inline chat database file vanished during open')
    }
    fileIdentity = fileState.identity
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
  fences: Pick<InlineChatDbWorkerRequest, 'expectedFileIdentity' | 'expectedDbCreatedAt'> = {}
): OpenInlineChatEntry {
  if (pathKey.startsWith(':memory:')) {
    throw new Error('InlineChatDatabase is closed')
  }
  const fileState = readInlineChatFileIdentity(physicalInlineChatDbPath(pathKey))
  if (!fileState.exists) {
    throw new InlineChatDatabaseReplacedError('Inline chat database file no longer exists')
  }
  if (
    fences.expectedFileIdentity !== undefined &&
    fences.expectedFileIdentity !== null &&
    fileState.identity !== fences.expectedFileIdentity
  ) {
    throw new InlineChatDatabaseReplacedError('Inline chat database file identity changed')
  }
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
  if (
    request.expectedFileIdentity !== undefined &&
    request.expectedFileIdentity !== null &&
    entry.fileIdentity !== request.expectedFileIdentity
  ) {
    throw new InlineChatDatabaseReplacedError('Inline chat database file identity changed')
  }
  if (request.expectedDbCreatedAt !== undefined && request.expectedDbCreatedAt !== null) {
    const liveDbCreatedAt = entry.db.readLiveDbCreatedAt()
    syncEntryAccessOrEvict(request.path, entry, onEvictedOpenState)
    if (liveDbCreatedAt !== request.expectedDbCreatedAt) {
      throw new InlineChatDatabaseReplacedError('Inline chat database logical identity changed')
    }
  }
  if (
    request.expectedOpenGeneration !== undefined &&
    entry.openGeneration !== request.expectedOpenGeneration
  ) {
    throw new InlineChatDatabaseReplacedError('Inline chat database open generation changed')
  }
}
