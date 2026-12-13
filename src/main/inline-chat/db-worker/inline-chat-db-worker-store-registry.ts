// Worker-local registry of open InlineChatDatabase instances, tracking authoritative physical-open
// generation, backing file identity, and live schema access.
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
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
    const info = statSync(physicalPath, { bigint: true })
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
  refreshSchema: boolean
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
    entry.db.refreshSchemaAccess()
    recordEntryAccessChange(entry)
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

export function openFreshInlineChatEntry(pathKey: string, nowMs?: number): OpenInlineChatEntry {
  const physicalPath = physicalInlineChatDbPath(pathKey)
  const clock: { nowMs: number | undefined } = { nowMs }
  const db = InlineChatDatabase.open(physicalPath, {
    now: () => clock.nowMs ?? Date.now()
  })
  clock.nowMs = undefined
  let fileIdentity: string | null = null
  if (physicalPath !== ':memory:') {
    const fileState = readInlineChatFileIdentity(physicalPath)
    if (!fileState.exists) {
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
  nowMs?: number
): OpenInlineChatEntry {
  if (pathKey.startsWith(':memory:')) {
    throw new Error('InlineChatDatabase is closed')
  }
  const fileState = readInlineChatFileIdentity(physicalInlineChatDbPath(pathKey))
  if (!fileState.exists) {
    throw new InlineChatDatabaseReplacedError('Inline chat database file no longer exists')
  }
  return openFreshInlineChatEntry(pathKey, nowMs)
}

export function assertInlineChatRequestFences(
  request: InlineChatDbWorkerRequest,
  entry: OpenInlineChatEntry
): void {
  if (
    request.expectedFileIdentity !== undefined &&
    request.expectedFileIdentity !== null &&
    entry.fileIdentity !== request.expectedFileIdentity
  ) {
    throw new InlineChatDatabaseReplacedError('Inline chat database file identity changed')
  }
  if (
    request.expectedOpenGeneration !== undefined &&
    entry.openGeneration !== request.expectedOpenGeneration
  ) {
    throw new InlineChatDatabaseReplacedError('Inline chat database open generation changed')
  }
}
