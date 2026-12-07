import { parse as devalueParse, stringify as devalueStringify } from 'devalue'
import type {
  WindowBusEnvelope,
  WindowBusErrorCode,
  WindowBusTarget
} from '../../../shared/multi-window/window-bus-protocol'
import {
  isDetachedSurfaceKind,
  isOrcaWindowId,
  type DetachedSurfaceKind,
  type OrcaWindowId,
  type WindowRole,
  type WindowSlotKey
} from '../../../shared/multi-window/window-descriptor-types'
import type {
  FrameTokenRotatedEvent,
  ManagedSenderIdentity,
  ManagedWindowRecord,
  WindowGoneEvent
} from '../registry/managed-window-registry'

export const WINDOW_TOPOLOGY_CHANGED_TOPIC = 'windowTopology.changed'
export const MAIN_BUS_WINDOW_ID: OrcaWindowId = 'win_main'
export const MAIN_BUS_SLOT_KEY: WindowSlotKey = 'primary'

const VALID_ERROR_CODES: ReadonlySet<string> = new Set<WindowBusErrorCode>([
  'TARGET_WINDOW_CLOSED',
  'TARGET_FRAME_ROTATED',
  'SURFACE_NOT_DETACHED',
  'RPC_TIMEOUT',
  'INVALID_ENVELOPE',
  'HANDLER_ERROR',
  'AGENT_INPUT_BLOCKED',
  'AGENT_TARGET_NOT_FOUND'
])

export type WindowTopologyEntry = Pick<
  ManagedWindowRecord,
  'windowId' | 'role' | 'slotKey' | 'surfaceKind'
>
export type WindowTopologySnapshot = { readonly windows: readonly WindowTopologyEntry[] }
export type WindowBusHubRecord = WindowTopologyEntry &
  Pick<ManagedWindowRecord, 'webContentsId' | 'mainFrameToken'>
export type WindowBusSender = ManagedSenderIdentity & {
  readonly mainFrame?: { readonly frameToken?: string | null } | null
}
export type WindowBusHubRegistry = {
  fromSender: (sender: ManagedSenderIdentity) => WindowBusHubRecord | null
  getRecordByWindowId: (windowId: OrcaWindowId) => WindowBusHubRecord | null
  getRecordByWebContentsId?: (webContentsId: number) => WindowBusHubRecord | null
  listWorkbenchRecords?: () => readonly WindowBusHubRecord[]
  listWorkbenchWindows?: () => readonly { readonly webContents: { readonly id: number } }[]
  getSurfaceOwnerRecord?: (surfaceKind: DetachedSurfaceKind) => WindowBusHubRecord | null
  getSurfaceOwnerWindow?: (
    surfaceKind: DetachedSurfaceKind
  ) => { readonly webContents: { readonly id: number } } | null
  onWindowGone: (listener: (info: WindowGoneEvent) => void) => () => void
  onFrameTokenRotated: (listener: (info: FrameTokenRotatedEvent) => void) => () => void
  onWindowRegistered?: (listener: (record: WindowBusHubRecord) => void) => () => void
}
export type PendingWindowRpc = {
  readonly callerCallId: string
  readonly callerId: OrcaWindowId
  readonly callerFrame: string | null
  readonly targetId: OrcaWindowId
  readonly targetFrame: string | null
}
export type WindowBusHubDeps = {
  registry: WindowBusHubRegistry
  deliverToWindow: (windowId: OrcaWindowId, envelope: WindowBusEnvelope) => void
  createMessageId?: () => string
}
export type WindowBusMainCallContext = {
  readonly senderWindowId: OrcaWindowId
  readonly senderSlotKey: WindowSlotKey
  readonly senderFrameToken: string | null
}
export type MainWindowBusRpcHandler = (...args: never[]) => unknown
export type MainWindowBusRpcHandlerMap = Record<string, MainWindowBusRpcHandler>
export type MainWindowBusAuthenticatedRpcHandler = (
  context: WindowBusMainCallContext,
  ...args: never[]
) => unknown
export type MainWindowBusAuthenticatedRpcHandlerMap = Record<
  string,
  MainWindowBusAuthenticatedRpcHandler
>
export type RegisteredMainWindowBusRpcHandler =
  | { readonly authenticated: false; readonly fn: MainWindowBusRpcHandler }
  | { readonly authenticated: true; readonly fn: MainWindowBusAuthenticatedRpcHandler }
export type MainWindowBusEventMeta = WindowBusMainCallContext
export type MainWindowBusEventListener = (payload: unknown, meta: MainWindowBusEventMeta) => void

export type WindowBusWirePayload =
  | { kind: 'rpc-request'; callId: string; namespace: string; method: string; args: unknown[] }
  | { kind: 'rpc-response'; callId: string; ok: true; result: unknown }
  | {
      kind: 'rpc-response'
      callId: string
      ok: false
      errorCode: WindowBusErrorCode
      errorMessage: string
    }
  | { kind: 'event'; topic: string; payload: unknown }

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null
export const isWorkbenchRole = (r: WindowRole): boolean =>
  r === 'primary' || r === 'auxiliary-workbench'
export const isWindowBusErrorCode = (v: unknown): v is WindowBusErrorCode =>
  typeof v === 'string' && VALID_ERROR_CODES.has(v)
export const readWindowBusErrorCode = (e: unknown): WindowBusErrorCode =>
  isRecord(e) && isWindowBusErrorCode(e.code) ? e.code : 'HANDLER_ERROR'
export const readWindowBusErrorMessage = (e: unknown): string =>
  e instanceof Error && e.message.length > 0
    ? e.message
    : typeof e === 'string' && e.length > 0
      ? e
      : 'Window bus handler failed'

export function parseWindowBusTarget(v: unknown): WindowBusTarget | null {
  if (!isRecord(v) || typeof v.kind !== 'string') {
    return null
  }
  if (v.kind === 'main') {
    return { kind: 'main' }
  }
  if (v.kind === 'broadcast') {
    if (v.excludeSelf !== undefined && typeof v.excludeSelf !== 'boolean') {
      return null
    }
    return v.excludeSelf === undefined
      ? { kind: 'broadcast' }
      : { kind: 'broadcast', excludeSelf: v.excludeSelf }
  }
  if (v.kind === 'unicast') {
    return isOrcaWindowId(v.windowId) ? { kind: 'unicast', windowId: v.windowId } : null
  }
  return v.kind === 'surface-owner' && isDetachedSurfaceKind(v.surfaceKind)
    ? { kind: 'surface-owner', surfaceKind: v.surfaceKind }
    : null
}

function isWindowBusWirePayload(v: unknown): v is WindowBusWirePayload {
  if (!isRecord(v)) {
    return false
  }
  if (v.kind === 'event') {
    return typeof v.topic === 'string'
  }
  if (typeof v.callId !== 'string' || v.callId.length === 0) {
    return false
  }
  if (v.kind === 'rpc-request') {
    return typeof v.namespace === 'string' && typeof v.method === 'string' && Array.isArray(v.args)
  }
  return (
    v.kind === 'rpc-response' &&
    (v.ok === true ||
      (v.ok === false && isWindowBusErrorCode(v.errorCode) && typeof v.errorMessage === 'string'))
  )
}

export function parseWindowBusWirePayload(serialized: string): WindowBusWirePayload | null {
  try {
    const raw: unknown = devalueParse(serialized)
    return isWindowBusWirePayload(raw) ? raw : null
  } catch {
    return null
  }
}

export function parseIncomingWindowBusEnvelope(raw: unknown, fallbackMessageId: () => string) {
  if (
    !isRecord(raw) ||
    typeof raw.serializedPayload !== 'string' ||
    typeof raw.messageId !== 'string'
  ) {
    return null
  }
  const payload = parseWindowBusWirePayload(raw.serializedPayload)
  return payload
    ? {
        messageId: raw.messageId || fallbackMessageId(),
        serializedPayload: raw.serializedPayload,
        payload,
        target: parseWindowBusTarget(raw.target)
      }
    : null
}

export const encodeWindowBusWirePayload = (p: WindowBusWirePayload): string => devalueStringify(p)
export const createMainWindowBusEnvelope = (
  messageId: string,
  target: WindowBusTarget,
  w: WindowBusWirePayload
): WindowBusEnvelope => ({
  messageId,
  senderWindowId: MAIN_BUS_WINDOW_ID,
  senderSlotKey: MAIN_BUS_SLOT_KEY,
  target,
  serializedPayload: devalueStringify(w)
})

export function invokeMainWindowBusHandler(
  h: RegisteredMainWindowBusRpcHandler,
  args: unknown[],
  ctx: WindowBusMainCallContext
): unknown {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Wire arguments match the registered main-process RPC handler contract.
  return h.authenticated ? h.fn(ctx, ...(args as never[])) : h.fn(...(args as never[]))
}

export function listWorkbenchHubRecords(registry: WindowBusHubRegistry): WindowBusHubRecord[] {
  if (registry.listWorkbenchRecords) {
    return registry.listWorkbenchRecords().filter((record) => isWorkbenchRole(record.role))
  }
  if (!registry.listWorkbenchWindows || !registry.getRecordByWebContentsId) {
    return []
  }
  const records: WindowBusHubRecord[] = []
  for (const win of registry.listWorkbenchWindows()) {
    const record = registry.getRecordByWebContentsId(win.webContents.id)
    if (record && isWorkbenchRole(record.role)) {
      records.push(record)
    }
  }
  return records
}

export const buildWindowTopologySnapshot = (r: WindowBusHubRegistry): WindowTopologySnapshot => ({
  windows: listWorkbenchHubRecords(r).map(({ windowId, role, slotKey, surfaceKind }) => ({
    windowId,
    role,
    slotKey,
    surfaceKind
  }))
})

export function resolveWindowBusTargetRecord(
  registry: WindowBusHubRegistry,
  target: Extract<WindowBusTarget, { kind: 'unicast' | 'surface-owner' }>
): WindowBusHubRecord | null {
  if (target.kind === 'unicast') {
    const rec = registry.getRecordByWindowId(target.windowId)
    return rec && isWorkbenchRole(rec.role) ? rec : null
  }
  if (registry.getSurfaceOwnerRecord) {
    return registry.getSurfaceOwnerRecord(target.surfaceKind)
  }
  const owner = registry.getSurfaceOwnerWindow?.(target.surfaceKind)
  return owner && registry.getRecordByWebContentsId
    ? registry.getRecordByWebContentsId(owner.webContents.id)
    : null
}

function bindMainBusEntries(
  map: Map<string, RegisteredMainWindowBusRpcHandler>,
  entries: readonly (readonly [string, RegisteredMainWindowBusRpcHandler])[]
): () => void {
  entries.forEach(([k, e]) => map.set(k, e))
  return () => entries.forEach(([k, e]) => map.get(k) === e && map.delete(k))
}

export const registerMainBusHandlersInMap = (
  map: Map<string, RegisteredMainWindowBusRpcHandler>,
  ns: string,
  h: MainWindowBusRpcHandlerMap
): (() => void) =>
  bindMainBusEntries(
    map,
    Object.entries(h).map(([m, fn]) => [`${ns}\0${m}`, { authenticated: false, fn }])
  )

export const registerAuthenticatedMainBusHandlersInMap = (
  map: Map<string, RegisteredMainWindowBusRpcHandler>,
  ns: string,
  h: MainWindowBusAuthenticatedRpcHandlerMap
): (() => void) =>
  bindMainBusEntries(
    map,
    Object.entries(h).map(([m, fn]) => [`${ns}\0${m}`, { authenticated: true, fn }])
  )

export function dispatchMainBusEvent(
  map: Map<string, Set<MainWindowBusEventListener>>,
  topic: string,
  payload: unknown,
  meta: MainWindowBusEventMeta
): void {
  for (const listener of Array.from(map.get(topic) ?? [])) {
    try {
      listener(payload, meta)
    } catch {
      // Isolate main event listener exceptions so sibling listeners still receive updates.
    }
  }
}

export function subscribeMainBusEventInMap(
  map: Map<string, Set<MainWindowBusEventListener>>,
  topic: string,
  listener: MainWindowBusEventListener
): () => void {
  const listeners = map.get(topic) ?? new Set<MainWindowBusEventListener>()
  map.set(topic, listeners)
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) {
      map.delete(topic)
    }
  }
}
