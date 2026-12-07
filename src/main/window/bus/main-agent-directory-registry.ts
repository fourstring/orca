import { structuralValuesEqual } from '../../../shared/collections/structural-value-equality'
import type {
  GlobalAgentActivityState,
  GlobalAgentKind,
  GlobalAgentTargetRecord
} from '../../../shared/multi-window/global-agent-directory-types'
import type { WindowBusTarget } from '../../../shared/multi-window/window-bus-protocol'
import {
  isOrcaWindowId,
  isWindowSlotKey,
  type OrcaWindowId,
  type WindowRole
} from '../../../shared/multi-window/window-descriptor-types'
import {
  windowRegistry,
  type FrameTokenRotatedEvent,
  type ManagedWindowRecord,
  type WindowGoneEvent
} from '../registry/managed-window-registry'
import type {
  MainWindowBusAuthenticatedRpcHandlerMap,
  MainWindowBusEventListener,
  WindowBusMainCallContext
} from './window-bus-wire'

export const AGENT_DIRECTORY_RPC_NAMESPACE = 'agentDirectory'
export const AGENT_DIRECTORY_UPDATED_TOPIC = 'agentDirectory.updated'
export const AGENT_DIRECTORY_PUBLISH_TOPIC = 'agentDirectory.publishInventory'

export type GlobalAgentDirectorySnapshot = {
  readonly targets: readonly GlobalAgentTargetRecord[]
  readonly updatedAt: number
}
export type MainAgentDirectoryWindowRecord = Pick<
  ManagedWindowRecord,
  'windowId' | 'role' | 'slotKey' | 'mainFrameToken'
>
export type MainAgentDirectoryWindowLookup = {
  getRecordByWindowId: (windowId: OrcaWindowId) => MainAgentDirectoryWindowRecord | null
  onWindowGone: (listener: (info: WindowGoneEvent) => void) => () => void
  onFrameTokenRotated: (listener: (info: FrameTokenRotatedEvent) => void) => () => void
}
export type MainAgentDirectoryRegistryDeps = {
  readonly registry: MainAgentDirectoryWindowLookup
  readonly broadcastDirectory: (snapshot: GlobalAgentDirectorySnapshot) => void
  readonly now?: () => number
}
export type MainAgentDirectoryBusBinding = {
  registerAuthenticatedMainHandler: (
    ns: string,
    h: MainWindowBusAuthenticatedRpcHandlerMap
  ) => () => void
  subscribeMainEvent: (topic: string, fn: MainWindowBusEventListener) => () => void
  emitFromMain: (target: WindowBusTarget, topic: string, payload: unknown) => void
}

type WindowInventoryBucket = {
  readonly ownerFrameToken: string
  readonly targets: readonly GlobalAgentTargetRecord[]
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const isNonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0
const isWorkbenchRole = (r: WindowRole): boolean => r === 'primary' || r === 'auxiliary-workbench'
const isValidKind = (v: unknown): v is GlobalAgentKind =>
  v === 'tui-terminal' || v === 'structured-chat'
const isValidActivityState = (v: unknown): v is GlobalAgentActivityState =>
  v === 'idle' || v === 'working' || v === 'waiting' || v === 'blocked' || v === 'exited'
const readNullableStr = (v: unknown): string | null | undefined =>
  v === undefined || v === null ? null : typeof v === 'string' ? v : undefined
const isAuthCtx = (c: WindowBusMainCallContext | null | undefined): boolean =>
  Boolean(
    c &&
    isOrcaWindowId(c.senderWindowId) &&
    isWindowSlotKey(c.senderSlotKey) &&
    isNonEmptyStr(c.senderFrameToken)
  )

export const canonicalizeAgentDirectoryTargetKey = (
  hostWindowId: OrcaWindowId,
  rawTargetKey: string
): string =>
  rawTargetKey.startsWith(`${hostWindowId}:`) && rawTargetKey.length > hostWindowId.length + 1
    ? rawTargetKey
    : `${hostWindowId}:${rawTargetKey}`

const compareTargets = (a: GlobalAgentTargetRecord, b: GlobalAgentTargetRecord): number =>
  a.lastActiveAt !== b.lastActiveAt
    ? b.lastActiveAt - a.lastActiveAt
    : a.worktreeId.localeCompare(b.worktreeId) || a.targetKey.localeCompare(b.targetKey)

function normalizeTargetRecord(
  raw: unknown,
  hostWindowId: OrcaWindowId
): GlobalAgentTargetRecord | null {
  if (
    !isRecord(raw) ||
    !isNonEmptyStr(raw.targetKey) ||
    !isNonEmptyStr(raw.worktreeId) ||
    typeof raw.workspaceLabel !== 'string' ||
    !isValidKind(raw.kind) ||
    !isNonEmptyStr(raw.agentId) ||
    typeof raw.displayTitle !== 'string' ||
    !isNonEmptyStr(raw.tabId) ||
    !isValidActivityState(raw.activityState)
  ) {
    return null
  }
  const branchName = readNullableStr(raw.branchName)
  const executionHostId = readNullableStr(raw.executionHostId)
  const paneId = readNullableStr(raw.paneId)
  const sessionId = readNullableStr(raw.sessionId)
  const inputBlockedReason = readNullableStr(raw.inputBlockedReason)
  if (
    branchName === undefined ||
    executionHostId === undefined ||
    paneId === undefined ||
    sessionId === undefined ||
    inputBlockedReason === undefined
  ) {
    return null
  }
  const ts = raw.lastActiveAt
  return {
    targetKey: canonicalizeAgentDirectoryTargetKey(hostWindowId, raw.targetKey),
    hostWindowId,
    worktreeId: raw.worktreeId,
    workspaceLabel: raw.workspaceLabel,
    branchName,
    executionHostId,
    kind: raw.kind,
    agentId: raw.agentId,
    displayTitle: raw.displayTitle,
    tabId: raw.tabId,
    paneId,
    sessionId,
    activityState: raw.activityState,
    inputBlockedReason,
    lastActiveAt: typeof ts === 'number' && Number.isFinite(ts) && ts >= 0 ? ts : 0
  }
}

const extractPublishedTargets = (raw: unknown): readonly unknown[] | null =>
  Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw.targets) ? raw.targets : null

function normalizeInventory(rawTargets: readonly unknown[], hostWindowId: OrcaWindowId) {
  const byKey = new Map<string, GlobalAgentTargetRecord>()
  for (const raw of rawTargets) {
    const item = normalizeTargetRecord(raw, hostWindowId)
    if (item) {
      byKey.set(item.targetKey, item)
    }
  }
  return [...byKey.values()].sort(compareTargets)
}

export function createMainAgentDirectoryRegistry(deps: MainAgentDirectoryRegistryDeps) {
  const now = deps.now ?? (() => Date.now())
  const buckets = new Map<OrcaWindowId, WindowInventoryBucket>()
  let updatedAt = 0

  const listTargets = (): GlobalAgentTargetRecord[] =>
    [...buckets.values()].flatMap((b) => b.targets.map((t) => ({ ...t }))).sort(compareTargets)
  const getSnapshot = (): GlobalAgentDirectorySnapshot => ({ targets: listTargets(), updatedAt })
  const commitChange = (): GlobalAgentDirectorySnapshot => {
    updatedAt = now()
    const snapshot = getSnapshot()
    deps.broadcastDirectory(snapshot)
    return snapshot
  }
  const authorize = (
    windowId: OrcaWindowId,
    frameToken: string | null | undefined
  ): string | null => {
    const win = isOrcaWindowId(windowId) ? deps.registry.getRecordByWindowId(windowId) : null
    return win &&
      isWorkbenchRole(win.role) &&
      isNonEmptyStr(win.mainFrameToken) &&
      isNonEmptyStr(frameToken) &&
      frameToken === win.mainFrameToken
      ? win.mainFrameToken
      : null
  }

  const publishInventory = (
    senderWindowId: OrcaWindowId,
    rawTargets: readonly unknown[],
    senderFrameToken: string | null | undefined
  ): GlobalAgentDirectorySnapshot | null => {
    const liveFrameToken = authorize(senderWindowId, senderFrameToken)
    if (!liveFrameToken) {
      return null
    }
    const nextTargets = normalizeInventory(rawTargets, senderWindowId)
    const prev = buckets.get(senderWindowId)
    if (nextTargets.length === 0) {
      if (prev) {
        buckets.delete(senderWindowId)
        return commitChange()
      }
      return getSnapshot()
    }
    if (
      prev &&
      prev.ownerFrameToken === liveFrameToken &&
      structuralValuesEqual(prev.targets, nextTargets)
    ) {
      return getSnapshot()
    }
    buckets.set(senderWindowId, { ownerFrameToken: liveFrameToken, targets: nextTargets })
    return commitChange()
  }

  const purgeWindow = (windowId: OrcaWindowId, expectedFrameToken?: string | null): boolean => {
    const existing = buckets.get(windowId)
    if (
      !existing ||
      (isNonEmptyStr(expectedFrameToken) && existing.ownerFrameToken === expectedFrameToken)
    ) {
      return false
    }
    buckets.delete(windowId)
    commitChange()
    return true
  }

  const unsubs = [
    deps.registry.onWindowGone((i) => void purgeWindow(i.windowId)),
    deps.registry.onFrameTokenRotated((i) => void purgeWindow(i.windowId, i.nextFrameToken))
  ]
  return {
    publishInventory,
    purgeWindow,
    isAuthorizedSender: (id: OrcaWindowId, frameToken: string | null | undefined): boolean =>
      authorize(id, frameToken) !== null,
    getSnapshot,
    listTargets,
    dispose: () => {
      unsubs.forEach((u) => u())
      buckets.clear()
    }
  }
}

export type MainAgentDirectoryRegistry = ReturnType<typeof createMainAgentDirectoryRegistry>

export function bindMainAgentDirectoryBusHandlers(
  bus: Pick<
    MainAgentDirectoryBusBinding,
    'registerAuthenticatedMainHandler' | 'subscribeMainEvent'
  >,
  reg: MainAgentDirectoryRegistry
): () => void {
  const handlePublish = (ctx: WindowBusMainCallContext, raw: unknown) => {
    const rawTargets = isAuthCtx(ctx) ? extractPublishedTargets(raw) : null
    return rawTargets
      ? reg.publishInventory(ctx.senderWindowId, rawTargets, ctx.senderFrameToken)
      : null
  }
  const unsubs = [
    bus.registerAuthenticatedMainHandler(AGENT_DIRECTORY_RPC_NAMESPACE, {
      publishInventory: handlePublish,
      getSnapshot: (ctx) =>
        isAuthCtx(ctx) && reg.isAuthorizedSender(ctx.senderWindowId, ctx.senderFrameToken)
          ? reg.getSnapshot()
          : { targets: [], updatedAt: 0 }
    }),
    bus.subscribeMainEvent(AGENT_DIRECTORY_PUBLISH_TOPIC, (p, m) => void handlePublish(m, p))
  ]
  return () => unsubs.forEach((u) => u())
}

let defaultDirectoryRegistry: MainAgentDirectoryRegistry | null = null
let uninstallDefaultDirectoryHandlers: (() => void) | null = null

export const getDefaultMainAgentDirectoryRegistry = (
  emitFromMain: MainAgentDirectoryBusBinding['emitFromMain']
): MainAgentDirectoryRegistry =>
  (defaultDirectoryRegistry ??= createMainAgentDirectoryRegistry({
    registry: windowRegistry,
    broadcastDirectory: (snapshot) =>
      emitFromMain({ kind: 'broadcast' }, AGENT_DIRECTORY_UPDATED_TOPIC, snapshot)
  }))

export function installMainAgentDirectoryRegistry(
  bus: MainAgentDirectoryBusBinding,
  reg: MainAgentDirectoryRegistry = getDefaultMainAgentDirectoryRegistry(bus.emitFromMain)
): () => void {
  uninstallDefaultDirectoryHandlers?.()
  const uninstall = bindMainAgentDirectoryBusHandlers(bus, reg)
  uninstallDefaultDirectoryHandlers = uninstall
  return () => {
    uninstallDefaultDirectoryHandlers =
      uninstallDefaultDirectoryHandlers === uninstall ? null : uninstallDefaultDirectoryHandlers
    uninstall()
  }
}

export function installDefaultMainBusServices(
  bus: MainAgentDirectoryBusBinding,
  stopBus?: () => void
): () => void {
  let disposed = false
  const cleanups: (() => void)[] = stopBus
    ? [installMainAgentDirectoryRegistry(bus), stopBus]
    : [installMainAgentDirectoryRegistry(bus)]
  // Dynamic imports avoid static import cycles between window-bus-hub and M7 bus modules.
  void Promise.all([
    import('./dirty-buffer-lease-registry').then((m) => m.installDirtyBufferLeaseRegistry()),
    import('./workspace-drag-token-broker').then((m) => m.installWorkspaceDragTokenBroker())
  ])
    .then((installed) =>
      disposed ? installed.forEach((stop) => stop()) : void cleanups.push(...installed)
    )
    .catch(() => undefined)
  return () => {
    disposed = true
    cleanups.splice(0).forEach((stop) => stop())
  }
}
