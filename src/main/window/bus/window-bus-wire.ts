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
export type WindowBusHubDeps = {
  registry: WindowBusHubRegistry
  deliverToWindow: (windowId: OrcaWindowId, envelope: WindowBusEnvelope) => void
  createMessageId?: () => string
}
export type MainWindowBusRpcHandler = (...args: never[]) => unknown
export type MainWindowBusRpcHandlerMap = Record<string, MainWindowBusRpcHandler>
export type MainWindowBusEventMeta = {
  readonly senderWindowId: OrcaWindowId
  readonly senderSlotKey: WindowSlotKey
}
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

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export function isWorkbenchRole(role: WindowRole): boolean {
  return role === 'primary' || role === 'auxiliary-workbench'
}

export function isWindowBusErrorCode(value: unknown): value is WindowBusErrorCode {
  return typeof value === 'string' && VALID_ERROR_CODES.has(value)
}

export function readWindowBusErrorCode(error: unknown): WindowBusErrorCode {
  return isRecord(error) && isWindowBusErrorCode(error.code) ? error.code : 'HANDLER_ERROR'
}

export function readWindowBusErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message
  }
  return typeof error === 'string' && error.length > 0 ? error : 'Window bus handler failed'
}

export function parseWindowBusTarget(value: unknown): WindowBusTarget | null {
  if (!isRecord(value) || typeof value.kind !== 'string') {
    return null
  }
  switch (value.kind) {
    case 'main':
      return { kind: 'main' }
    case 'broadcast':
      if (value.excludeSelf !== undefined && typeof value.excludeSelf !== 'boolean') {
        return null
      }
      return value.excludeSelf === undefined
        ? { kind: 'broadcast' }
        : { kind: 'broadcast', excludeSelf: value.excludeSelf }
    case 'unicast':
      return isOrcaWindowId(value.windowId) ? { kind: 'unicast', windowId: value.windowId } : null
    case 'surface-owner':
      return isDetachedSurfaceKind(value.surfaceKind)
        ? { kind: 'surface-owner', surfaceKind: value.surfaceKind }
        : null
    default:
      return null
  }
}

function isWindowBusWirePayload(value: unknown): value is WindowBusWirePayload {
  if (!isRecord(value)) {
    return false
  }
  if (value.kind === 'event') {
    return typeof value.topic === 'string'
  }
  if (typeof value.callId !== 'string' || value.callId.length === 0) {
    return false
  }
  if (value.kind === 'rpc-request') {
    return (
      typeof value.namespace === 'string' &&
      typeof value.method === 'string' &&
      Array.isArray(value.args)
    )
  }
  return (
    value.kind === 'rpc-response' &&
    (value.ok === true ||
      (value.ok === false &&
        isWindowBusErrorCode(value.errorCode) &&
        typeof value.errorMessage === 'string'))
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

export function parseIncomingWindowBusEnvelope(
  raw: unknown,
  fallbackMessageId: () => string
): {
  messageId: string
  serializedPayload: string
  payload: WindowBusWirePayload
  target: WindowBusTarget | null
} | null {
  if (
    !isRecord(raw) ||
    typeof raw.serializedPayload !== 'string' ||
    typeof raw.messageId !== 'string'
  ) {
    return null
  }
  const payload = parseWindowBusWirePayload(raw.serializedPayload)
  if (!payload) {
    return null
  }
  return {
    messageId: raw.messageId || fallbackMessageId(),
    serializedPayload: raw.serializedPayload,
    payload,
    target: parseWindowBusTarget(raw.target)
  }
}

export function encodeWindowBusWirePayload(payload: WindowBusWirePayload): string {
  return devalueStringify(payload)
}

export function createMainWindowBusEnvelope(
  messageId: string,
  target: WindowBusTarget,
  wire: WindowBusWirePayload
): WindowBusEnvelope {
  return {
    messageId,
    senderWindowId: MAIN_BUS_WINDOW_ID,
    senderSlotKey: MAIN_BUS_SLOT_KEY,
    target,
    serializedPayload: devalueStringify(wire)
  }
}

export function invokeMainWindowBusHandler(
  handler: MainWindowBusRpcHandler,
  args: unknown[]
): unknown {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Wire arguments match the registered main-process RPC handler contract.
  return handler(...(args as never[]))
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

export function buildWindowTopologySnapshot(
  registry: WindowBusHubRegistry
): WindowTopologySnapshot {
  return {
    windows: listWorkbenchHubRecords(registry).map(({ windowId, role, slotKey, surfaceKind }) => ({
      windowId,
      role,
      slotKey,
      surfaceKind
    }))
  }
}

export function resolveWindowBusTargetRecord(
  registry: WindowBusHubRegistry,
  target: Extract<WindowBusTarget, { kind: 'unicast' | 'surface-owner' }>
): WindowBusHubRecord | null {
  if (target.kind === 'unicast') {
    const record = registry.getRecordByWindowId(target.windowId)
    return record && isWorkbenchRole(record.role) ? record : null
  }
  if (registry.getSurfaceOwnerRecord) {
    return registry.getSurfaceOwnerRecord(target.surfaceKind)
  }
  const owner = registry.getSurfaceOwnerWindow?.(target.surfaceKind)
  return owner && registry.getRecordByWebContentsId
    ? registry.getRecordByWebContentsId(owner.webContents.id)
    : null
}

export function registerMainBusHandlersInMap(
  map: Map<string, MainWindowBusRpcHandler>,
  namespace: string,
  handlers: MainWindowBusRpcHandlerMap
): () => void {
  const entries = Object.entries(handlers).map(
    ([method, fn]) => [`${namespace}\0${method}`, fn] as const
  )
  for (const [key, fn] of entries) {
    map.set(key, fn)
  }
  return () => {
    for (const [key, fn] of entries) {
      if (map.get(key) === fn) {
        map.delete(key)
      }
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
