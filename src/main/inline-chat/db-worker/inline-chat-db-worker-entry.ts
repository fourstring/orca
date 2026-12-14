// The inline-chat DB worker: all inline-chat SQLite writes/reads and read-only agent-session-domain.db
// lookups run here, off Electron main and orcad's event loop. Requests are serialized FIFO by the client.
import { parentPort } from 'node:worker_threads'
import { installWorkerSendLedger } from '../../worker-threads/worker-send-ledger'
import type { InlineChatDatabase } from '../inline-chat-database'
import {
  InlineChatDatabaseReadOnlyError,
  InlineChatDatabaseReplacedError
} from '../inline-chat-database-types'
import {
  INLINE_CHAT_DB_METHOD_OPS,
  isInlineChatDbMethodOp,
  type InlineChatDbMethodOp
} from './inline-chat-db-client-interface'
import {
  INLINE_CHAT_DB_READ_ONLY_ERROR_CODE,
  INLINE_CHAT_DB_REPLACED_ERROR_CODE,
  type InlineChatDbOpenState,
  type InlineChatDbWorkerRequest,
  type InlineChatDbWorkerResponse
} from './inline-chat-db-worker-protocol'
import {
  assertInlineChatRequestFences,
  closeAllOpenedInlineChatEntries,
  closeOpenedInlineChatEntry,
  currentInlineChatOpenState,
  getOpenedInlineChatEntries,
  getOpenedInlineChatEntry,
  openFreshInlineChatEntry,
  physicalInlineChatDbPath,
  readInlineChatFileIdentity,
  reopenExistingInlineChatEntry,
  snapshotInlineChatOpenState,
  syncEntryAccessOrEvict,
  syncEntryIdentityAndAccess
} from './inline-chat-db-worker-store-registry'
import {
  confirmDomainDbStamp,
  readDomainForgottenChatTombstones,
  readDomainProviderHandleRows,
  readDomainSessionMetadata
} from './inline-chat-domain-db-reader'

installWorkerSendLedger('orca-inline-chat-db')

// Compile-time check that every method op exists on InlineChatDatabase.
const VERIFIED_METHOD_OPS: readonly (keyof InlineChatDatabase)[] = INLINE_CHAT_DB_METHOD_OPS
void VERIFIED_METHOD_OPS

const IDLE_SHRINK_MS = 30_000
let idleShrinkTimer: ReturnType<typeof setTimeout> | undefined

function callInlineChatDbMethod(
  db: InlineChatDatabase,
  op: InlineChatDbMethodOp,
  args: readonly unknown[]
): unknown {
  const method: (...params: never[]) => unknown = db[op]
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: args crossed the worker boundary from a typed InlineChatDatabaseClient call of this same op.
  return method.apply(db, args as never[])
}

type InlineChatStoreReply = {
  value: unknown
  openState?: InlineChatDbOpenState
}

function handleInlineChatStoreRequest(
  request: InlineChatDbWorkerRequest,
  onEvictedOpenState: (openState: InlineChatDbOpenState) => void
): InlineChatStoreReply {
  if (request.op === 'open') {
    const createIfMissing = request.createIfMissing !== false
    const hasExpectedWatermark =
      request.expectedDbCreatedAt !== undefined && request.expectedDbCreatedAt !== null
    const hasExpectedFileIdentity =
      request.expectedFileIdentity !== undefined && request.expectedFileIdentity !== null
    const existing = getOpenedInlineChatEntry(request.path)
    if (
      existing &&
      syncEntryIdentityAndAccess(
        request.path,
        existing,
        true,
        onEvictedOpenState,
        request.nowMs,
        request
      )
    ) {
      assertInlineChatRequestFences(request, existing, onEvictedOpenState)
      const openState = snapshotInlineChatOpenState(existing)
      return { value: openState, openState }
    }
    if (request.expectedOpenGeneration !== undefined) {
      throw new InlineChatDatabaseReplacedError('Inline chat database open generation changed')
    }
    const physicalPath = physicalInlineChatDbPath(request.path)
    if (
      physicalPath !== ':memory:' &&
      (!createIfMissing || hasExpectedWatermark || hasExpectedFileIdentity)
    ) {
      const preStat = readInlineChatFileIdentity(physicalPath)
      if (!preStat.exists) {
        if (hasExpectedFileIdentity || hasExpectedWatermark) {
          throw new InlineChatDatabaseReplacedError(
            'Inline chat database file vanished before open'
          )
        }
        return { value: null }
      }
      if (hasExpectedFileIdentity && preStat.identity !== request.expectedFileIdentity) {
        throw new InlineChatDatabaseReplacedError(
          'Inline chat database file identity changed before open'
        )
      }
      const entry = openFreshInlineChatEntry(request.path, request.nowMs, {
        fileMustExist: true,
        expectedPreOpenIdentity: preStat.identity,
        expectedDbCreatedAt: request.expectedDbCreatedAt
      })
      const openState = snapshotInlineChatOpenState(entry)
      return { value: openState, openState }
    }
    const entry = openFreshInlineChatEntry(request.path, request.nowMs, {
      expectedDbCreatedAt: request.expectedDbCreatedAt
    })
    const openState = snapshotInlineChatOpenState(entry)
    return { value: openState, openState }
  }
  if (request.op === 'close') {
    closeOpenedInlineChatEntry(request.path)
    return { value: undefined }
  }
  if (request.op === 'refreshOpenState') {
    let entry = getOpenedInlineChatEntry(request.path)
    if (
      !entry ||
      !syncEntryIdentityAndAccess(
        request.path,
        entry,
        true,
        onEvictedOpenState,
        request.nowMs,
        request
      )
    ) {
      entry = reopenExistingInlineChatEntry(request.path, request.nowMs, request)
    }
    assertInlineChatRequestFences(request, entry, onEvictedOpenState)
    const openState = snapshotInlineChatOpenState(entry)
    return { value: openState, openState }
  }
  if (request.op === 'getThreadBySessionId' && request.requireWritable) {
    const sessionId = typeof request.args[0] === 'string' ? request.args[0] : ''
    let entry = getOpenedInlineChatEntry(request.path)
    if (!entry || !syncEntryIdentityAndAccess(request.path, entry, false)) {
      entry = reopenExistingInlineChatEntry(request.path, request.nowMs, request)
    }
    assertInlineChatRequestFences(request, entry, onEvictedOpenState)
    entry.nowMs = request.nowMs
    let thread: unknown
    try {
      thread = entry.db.getThreadBySessionIdWritable(sessionId, request.expectedDbCreatedAt)
    } finally {
      entry.nowMs = undefined
      if (entry.db.isOpen()) {
        syncEntryAccessOrEvict(request.path, entry, onEvictedOpenState)
      }
    }
    if (!syncEntryIdentityAndAccess(request.path, entry, false)) {
      throw new InlineChatDatabaseReplacedError(
        'Inline chat database file vanished or changed during writable lookup'
      )
    }
    assertInlineChatRequestFences(request, entry, onEvictedOpenState)
    return { value: thread, openState: snapshotInlineChatOpenState(entry) }
  }
  if (!isInlineChatDbMethodOp(request.op)) {
    throw new Error(`The inline-chat DB worker has no inlineChat.${request.op}.`)
  }
  let entry = getOpenedInlineChatEntry(request.path)
  if (!entry || !syncEntryIdentityAndAccess(request.path, entry, false)) {
    entry = reopenExistingInlineChatEntry(request.path, request.nowMs, request)
  }
  assertInlineChatRequestFences(request, entry, onEvictedOpenState)
  entry.nowMs = request.nowMs
  entry.db.setRequestExpectedDbCreatedAt(request.expectedDbCreatedAt)
  try {
    const value = callInlineChatDbMethod(entry.db, request.op, request.args)
    const openState =
      syncEntryAccessOrEvict(request.path, entry, onEvictedOpenState) ??
      snapshotInlineChatOpenState(entry)
    return { value, openState }
  } finally {
    entry.nowMs = undefined
    if (entry.db.isOpen()) {
      entry.db.setRequestExpectedDbCreatedAt(undefined)
      syncEntryAccessOrEvict(request.path, entry, onEvictedOpenState)
    }
  }
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}

function handleDomainReadRequest(request: InlineChatDbWorkerRequest): unknown {
  switch (request.op) {
    case 'readSessionMetadata':
      return readDomainSessionMetadata(
        request.path,
        asStringArray(request.args[0]),
        asStringArray(request.args[1])
      )
    case 'readForgottenChatTombstones':
      return readDomainForgottenChatTombstones(request.path, asStringArray(request.args[0]))
    case 'readProviderHandleRows':
      return readDomainProviderHandleRows(request.path)
    case 'confirmDomainDbStamp':
      return confirmDomainDbStamp(
        request.path,
        typeof request.args[0] === 'string' ? request.args[0] : '',
        typeof request.args[1] === 'string' ? request.args[1] : undefined
      )
    default:
      throw new Error(`The inline-chat DB worker has no domainRead.${request.op}.`)
  }
}

/** Exported for tests, which run it in process behind the same async worker boundary. */
export function handleInlineChatDbRequest(
  request: InlineChatDbWorkerRequest
): InlineChatDbWorkerResponse {
  let evictedOpenState: InlineChatDbOpenState | undefined
  const captureEvictedOpenState = (openState: InlineChatDbOpenState) => {
    evictedOpenState = openState
  }
  try {
    if (request.store === 'inlineChat') {
      const reply = handleInlineChatStoreRequest(request, captureEvictedOpenState)
      return reply.openState
        ? { id: request.id, ok: true, value: reply.value, openState: reply.openState }
        : { id: request.id, ok: true, value: reply.value }
    }
    if (request.store === 'domainRead') {
      return { id: request.id, ok: true, value: handleDomainReadRequest(request) }
    }
    throw new Error(`The inline-chat DB worker has no ${String(request.store)} store.`)
  } catch (error) {
    const openState =
      request.store === 'inlineChat'
        ? (currentInlineChatOpenState(request.path) ?? evictedOpenState)
        : undefined
    if (error instanceof InlineChatDatabaseReadOnlyError) {
      return {
        id: request.id,
        ok: false,
        error: error.message,
        code: INLINE_CHAT_DB_READ_ONLY_ERROR_CODE,
        ...(openState ? { openState } : {})
      }
    }
    if (error instanceof InlineChatDatabaseReplacedError) {
      return {
        id: request.id,
        ok: false,
        error: error.message,
        code: INLINE_CHAT_DB_REPLACED_ERROR_CODE,
        ...(openState ? { openState } : {})
      }
    }
    return {
      id: request.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      ...(openState ? { openState } : {})
    }
  }
}

function clearIdleShrink(): void {
  if (idleShrinkTimer !== undefined) {
    clearTimeout(idleShrinkTimer)
    idleShrinkTimer = undefined
  }
}

function scheduleIdleShrink(): void {
  clearIdleShrink()
  idleShrinkTimer = setTimeout(() => {
    idleShrinkTimer = undefined
    for (const entry of getOpenedInlineChatEntries()) {
      entry.db.shrinkMemory()
    }
  }, IDLE_SHRINK_MS)
  idleShrinkTimer.unref?.()
}

/** Closes every open inline-chat database handle; the next request reopens on demand. */
export function closeInlineChatDbStores(): void {
  clearIdleShrink()
  closeAllOpenedInlineChatEntries()
}

const port = parentPort
if (port) {
  port.on('message', (request: InlineChatDbWorkerRequest) => {
    clearIdleShrink()
    port.postMessage(handleInlineChatDbRequest(request))
    scheduleIdleShrink()
  })
  port.on('close', closeInlineChatDbStores)
}
