// The inline-chat DB worker: all inline-chat SQLite writes/reads and read-only agent-session-domain.db
// lookups run here, off Electron main and orcad's event loop. Requests are serialized FIFO by the client.
import { parentPort } from 'node:worker_threads'
import { installWorkerSendLedger } from '../../worker-threads/worker-send-ledger'
import { InlineChatDatabase } from '../inline-chat-database'
import { InlineChatDatabaseReadOnlyError } from '../inline-chat-database-types'
import {
  INLINE_CHAT_DB_METHOD_OPS,
  isInlineChatDbMethodOp,
  type InlineChatDbMethodOp
} from './inline-chat-db-client-interface'
import {
  INLINE_CHAT_DB_READ_ONLY_ERROR_CODE,
  type InlineChatDbOpenResult,
  type InlineChatDbWorkerRequest,
  type InlineChatDbWorkerResponse
} from './inline-chat-db-worker-protocol'
import {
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

type OpenInlineChatEntry = {
  db: InlineChatDatabase
  nowMs: number | undefined
}

const opened = new Map<string, OpenInlineChatEntry>()

function physicalDbPath(pathKey: string): string {
  return pathKey.startsWith(':memory:') ? ':memory:' : pathKey
}

function openInlineChatEntry(pathKey: string, nowMs?: number): OpenInlineChatEntry {
  const existing = opened.get(pathKey)
  if (existing && existing.db.isOpen()) {
    return existing
  }
  const clock: { nowMs: number | undefined } = { nowMs }
  const db = InlineChatDatabase.open(physicalDbPath(pathKey), {
    now: () => clock.nowMs ?? Date.now()
  })
  clock.nowMs = undefined
  const entry: OpenInlineChatEntry = { db, nowMs: undefined }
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

function callInlineChatDbMethod(
  db: InlineChatDatabase,
  op: InlineChatDbMethodOp,
  args: readonly unknown[]
): unknown {
  const method: (...params: never[]) => unknown = db[op]
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: args crossed the worker boundary from a typed InlineChatDatabaseClient call of this same op.
  return method.apply(db, args as never[])
}

function handleInlineChatStoreRequest(request: InlineChatDbWorkerRequest): unknown {
  if (request.op === 'open') {
    const entry = openInlineChatEntry(request.path, request.nowMs)
    const result: InlineChatDbOpenResult = {
      readOnly: entry.db.readOnly,
      dbCreatedAt: entry.db.getDbCreatedAt()
    }
    return result
  }
  if (request.op === 'close') {
    const existing = opened.get(request.path)
    if (existing) {
      existing.db.close()
      opened.delete(request.path)
    }
    return undefined
  }
  if (!isInlineChatDbMethodOp(request.op)) {
    throw new Error(`The inline-chat DB worker has no inlineChat.${request.op}.`)
  }
  let entry = opened.get(request.path)
  if (!entry || !entry.db.isOpen()) {
    if (request.path.startsWith(':memory:')) {
      throw new Error('InlineChatDatabase is closed')
    }
    entry = openInlineChatEntry(request.path, request.nowMs)
  }
  entry.nowMs = request.nowMs
  try {
    return callInlineChatDbMethod(entry.db, request.op, request.args)
  } finally {
    entry.nowMs = undefined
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
    default:
      throw new Error(`The inline-chat DB worker has no domainRead.${request.op}.`)
  }
}

/** Exported for tests, which run it in process behind the same async worker boundary. */
export function handleInlineChatDbRequest(
  request: InlineChatDbWorkerRequest
): InlineChatDbWorkerResponse {
  try {
    if (request.store === 'inlineChat') {
      return { id: request.id, ok: true, value: handleInlineChatStoreRequest(request) }
    }
    if (request.store === 'domainRead') {
      return { id: request.id, ok: true, value: handleDomainReadRequest(request) }
    }
    throw new Error(`The inline-chat DB worker has no ${String(request.store)} store.`)
  } catch (error) {
    if (error instanceof InlineChatDatabaseReadOnlyError) {
      return {
        id: request.id,
        ok: false,
        error: error.message,
        code: INLINE_CHAT_DB_READ_ONLY_ERROR_CODE
      }
    }
    return {
      id: request.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error)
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
    for (const entry of opened.values()) {
      entry.db.shrinkMemory()
    }
  }, IDLE_SHRINK_MS)
  idleShrinkTimer.unref?.()
}

/** Closes every open inline-chat database handle; the next request reopens on demand. */
export function closeInlineChatDbStores(): void {
  clearIdleShrink()
  for (const entry of opened.values()) {
    entry.db.close()
  }
  opened.clear()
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
