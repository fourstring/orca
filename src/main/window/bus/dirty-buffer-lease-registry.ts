import {
  buildComparableEditorFileKey,
  type BuildComparableEditorFileKeyArgs
} from '../../../shared/multi-window/comparable-editor-file-key'
import {
  isOrcaWindowId,
  isWindowSlotKey,
  type OrcaWindowId,
  type WindowRole,
  type WindowSlotKey
} from '../../../shared/multi-window/window-descriptor-types'
import {
  windowRegistry,
  type FrameTokenRotatedEvent,
  type ManagedWindowRecord,
  type WindowGoneEvent
} from '../registry/managed-window-registry'
import {
  emitMainWindowBusEvent,
  registerMainWindowBusAuthenticatedHandler,
  subscribeMainWindowBusEvent,
  type WindowBusHub,
  type WindowBusMainCallContext
} from './window-bus-hub'

export const DIRTY_BUFFER_LEASE_RPC_NAMESPACE = 'dirtyBufferLease'
export const DIRTY_BUFFER_LEASES_CHANGED_TOPIC = 'dirtyBufferLease.changed'
export const DIRTY_BUFFER_LEASE_ACQUIRE_TOPIC = 'dirtyBufferLease.acquire'
export const DIRTY_BUFFER_LEASE_RELEASE_TOPIC = 'dirtyBufferLease.release'

type DirtyBufferLeaseScope = Omit<BuildComparableEditorFileKeyArgs, 'filePath'>
export type DirtyBufferLeaseRecord = {
  readonly comparableKey: string
  readonly ownerWindowId: OrcaWindowId
  readonly ownerSlotKey: WindowSlotKey
  readonly ownerFrameToken: string
  readonly worktreeId: string
  readonly fileId: string
  readonly filePath: string
  readonly relativePath: string
  readonly updatedAt: number
}
export type DirtyBufferLeaseAcquireInput = DirtyBufferLeaseScope & {
  readonly ownerWindowId: OrcaWindowId
  readonly ownerSlotKey?: WindowSlotKey
  readonly ownerFrameToken?: string | null
  readonly worktreeId: string
  readonly fileId: string
  readonly filePath: string
  readonly relativePath: string
}
export type DirtyBufferLeaseReleaseInput = DirtyBufferLeaseScope & {
  readonly comparableKey?: string
  readonly filePath?: string
  readonly ownerWindowId: OrcaWindowId
  readonly ownerFrameToken?: string | null
}
export type DirtyBufferLeaseWindowRecord = Pick<
  ManagedWindowRecord,
  'windowId' | 'role' | 'slotKey' | 'mainFrameToken'
>
export type DirtyBufferLeaseWindowLookup = {
  getRecordByWindowId: (windowId: OrcaWindowId) => DirtyBufferLeaseWindowRecord | null
  onWindowGone: (listener: (info: WindowGoneEvent) => void) => () => void
  onFrameTokenRotated: (listener: (info: FrameTokenRotatedEvent) => void) => () => void
}
export type DirtyBufferLeaseRegistryDeps = {
  readonly registry: DirtyBufferLeaseWindowLookup
  readonly broadcastDirtyLeases: (leases: readonly DirtyBufferLeaseRecord[]) => void
  readonly now?: () => number
}
type DirtyBufferLeaseBusBinding = Pick<
  WindowBusHub,
  'registerAuthenticatedMainHandler' | 'subscribeMainEvent'
>

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const isNonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0
const isWorkbenchRole = (r: WindowRole): boolean => r === 'primary' || r === 'auxiliary-workbench'
const optNullStr = (v: unknown): string | null | undefined =>
  typeof v === 'string' || v === null ? v : undefined
const readPlatform = (v: unknown): NodeJS.Platform | undefined =>
  v === 'win32' || v === 'darwin' || v === 'linux' || v === 'freebsd' || v === 'openbsd'
    ? v
    : undefined
const toKey = (s: DirtyBufferLeaseScope, filePath: string): string =>
  buildComparableEditorFileKey({ ...s, filePath })

function readAuthScope(raw: unknown, ctx: WindowBusMainCallContext | null | undefined) {
  if (
    !ctx ||
    !isOrcaWindowId(ctx.senderWindowId) ||
    !isWindowSlotKey(ctx.senderSlotKey) ||
    !isNonEmptyStr(ctx.senderFrameToken) ||
    !isRecord(raw)
  ) {
    return null
  }
  return {
    raw,
    base: {
      ownerWindowId: ctx.senderWindowId,
      ownerSlotKey: ctx.senderSlotKey,
      ownerFrameToken: ctx.senderFrameToken,
      environmentId: optNullStr(raw.environmentId),
      hostId: optNullStr(raw.hostId),
      platform: readPlatform(raw.platform)
    }
  }
}

const isAuthCtx = (ctx: WindowBusMainCallContext | null | undefined): boolean =>
  Boolean(
    ctx &&
    isOrcaWindowId(ctx.senderWindowId) &&
    isWindowSlotKey(ctx.senderSlotKey) &&
    isNonEmptyStr(ctx.senderFrameToken)
  )

export function createDirtyBufferLeaseRegistry(deps: DirtyBufferLeaseRegistryDeps) {
  const now = deps.now ?? (() => Date.now())
  const leasesByKey = new Map<string, Map<OrcaWindowId, DirtyBufferLeaseRecord>>()
  const listDirtyLeases = (): DirtyBufferLeaseRecord[] =>
    Array.from(leasesByKey.values()).flatMap((b) => Array.from(b.values(), (e) => ({ ...e })))
  const broadcast = (): void => deps.broadcastDirtyLeases(listDirtyLeases())

  const purge = (pred: (lease: DirtyBufferLeaseRecord) => boolean): void => {
    let removed = 0
    for (const [key, bucket] of Array.from(leasesByKey.entries())) {
      for (const [ownerId, lease] of Array.from(bucket.entries())) {
        if (pred(lease)) {
          bucket.delete(ownerId)
          removed += 1
        }
      }
      if (bucket.size === 0) {
        leasesByKey.delete(key)
      }
    }
    if (removed > 0) {
      broadcast()
    }
  }

  const acquireOrRefreshDirtyLease = (
    input: DirtyBufferLeaseAcquireInput
  ): DirtyBufferLeaseRecord | null => {
    const win = isOrcaWindowId(input.ownerWindowId)
      ? deps.registry.getRecordByWindowId(input.ownerWindowId)
      : null
    if (
      !win ||
      !isWorkbenchRole(win.role) ||
      !isNonEmptyStr(win.mainFrameToken) ||
      !isNonEmptyStr(input.worktreeId) ||
      !isNonEmptyStr(input.fileId) ||
      !isNonEmptyStr(input.filePath) ||
      (input.ownerSlotKey !== undefined && input.ownerSlotKey !== win.slotKey) ||
      (typeof input.ownerFrameToken === 'string' && input.ownerFrameToken !== win.mainFrameToken)
    ) {
      return null
    }
    const comparableKey = toKey(input, input.filePath)
    const record: DirtyBufferLeaseRecord = {
      comparableKey,
      ownerWindowId: win.windowId,
      ownerSlotKey: win.slotKey,
      ownerFrameToken: win.mainFrameToken,
      worktreeId: input.worktreeId,
      fileId: input.fileId,
      filePath: input.filePath,
      relativePath: input.relativePath,
      updatedAt: now()
    }
    const bucket = leasesByKey.get(comparableKey) ?? new Map<OrcaWindowId, DirtyBufferLeaseRecord>()
    leasesByKey.set(comparableKey, bucket)
    bucket.set(win.windowId, record)
    broadcast()
    return { ...record }
  }

  const releaseDirtyLease = (input: DirtyBufferLeaseReleaseInput): boolean => {
    const key = isNonEmptyStr(input.comparableKey)
      ? input.comparableKey
      : isNonEmptyStr(input.filePath)
        ? toKey(input, input.filePath)
        : ''
    const bucket = key.length > 0 ? leasesByKey.get(key) : undefined
    const existing = bucket?.get(input.ownerWindowId)
    if (
      !bucket ||
      !existing ||
      (typeof input.ownerFrameToken === 'string' &&
        existing.ownerFrameToken !== input.ownerFrameToken)
    ) {
      return false
    }
    bucket.delete(input.ownerWindowId)
    if (bucket.size === 0) {
      leasesByKey.delete(key)
    }
    broadcast()
    return true
  }

  const getDirtyLeases = (key: string): DirtyBufferLeaseRecord[] =>
    Array.from(leasesByKey.get(key)?.values() ?? [], (e) => ({ ...e }))
  const getDirtyLease = (key: string): DirtyBufferLeaseRecord | null => {
    const entries = getDirtyLeases(key)
    return entries.length === 0
      ? null
      : entries.reduce((best, cur) => (cur.updatedAt >= best.updatedAt ? cur : best))
  }
  const unsubs = [
    deps.registry.onFrameTokenRotated((i) =>
      purge(
        (l) =>
          l.ownerWindowId === i.windowId &&
          (!isNonEmptyStr(i.nextFrameToken) || l.ownerFrameToken !== i.nextFrameToken)
      )
    ),
    deps.registry.onWindowGone((i) => purge((l) => l.ownerWindowId === i.windowId))
  ]
  return {
    acquireOrRefreshDirtyLease,
    releaseDirtyLease,
    getDirtyLease,
    getDirtyLeases,
    listDirtyLeases,
    dispose: () => {
      unsubs.forEach((u) => u())
      leasesByKey.clear()
    }
  }
}

export type DirtyBufferLeaseRegistry = ReturnType<typeof createDirtyBufferLeaseRegistry>

export function bindDirtyBufferLeaseBusHandlers(
  bus: DirtyBufferLeaseBusBinding,
  reg: DirtyBufferLeaseRegistry
): () => void {
  const acquire = (ctx: WindowBusMainCallContext, raw: unknown) => {
    const p = readAuthScope(raw, ctx)
    if (
      !p ||
      !isNonEmptyStr(p.raw.worktreeId) ||
      !isNonEmptyStr(p.raw.fileId) ||
      !isNonEmptyStr(p.raw.filePath) ||
      typeof p.raw.relativePath !== 'string'
    ) {
      return null
    }
    return reg.acquireOrRefreshDirtyLease({
      ...p.base,
      worktreeId: p.raw.worktreeId,
      fileId: p.raw.fileId,
      filePath: p.raw.filePath,
      relativePath: p.raw.relativePath
    })
  }
  const release = (ctx: WindowBusMainCallContext, raw: unknown) => {
    const p = readAuthScope(raw, ctx)
    return p
      ? reg.releaseDirtyLease({
          ...p.base,
          comparableKey: typeof p.raw.comparableKey === 'string' ? p.raw.comparableKey : undefined,
          filePath: typeof p.raw.filePath === 'string' ? p.raw.filePath : undefined
        })
      : false
  }
  const unsubs = [
    bus.registerAuthenticatedMainHandler(DIRTY_BUFFER_LEASE_RPC_NAMESPACE, {
      acquireOrRefresh: acquire,
      release,
      list: (ctx) => (isAuthCtx(ctx) ? reg.listDirtyLeases() : []),
      get: (ctx, k: unknown) =>
        isAuthCtx(ctx) && typeof k === 'string' ? reg.getDirtyLease(k) : null,
      getAll: (ctx, k: unknown) =>
        isAuthCtx(ctx) && typeof k === 'string' ? reg.getDirtyLeases(k) : []
    }),
    bus.subscribeMainEvent(DIRTY_BUFFER_LEASE_ACQUIRE_TOPIC, (p, m) => void acquire(m, p)),
    bus.subscribeMainEvent(DIRTY_BUFFER_LEASE_RELEASE_TOPIC, (p, m) => void release(m, p))
  ]
  return () => unsubs.forEach((u) => u())
}

let defaultLeaseRegistry: DirtyBufferLeaseRegistry | null = null
let uninstallDefaultBusHandlers: (() => void) | null = null

export const getDefaultDirtyBufferLeaseRegistry = (): DirtyBufferLeaseRegistry =>
  (defaultLeaseRegistry ??= createDirtyBufferLeaseRegistry({
    registry: windowRegistry,
    broadcastDirtyLeases: (leases) =>
      emitMainWindowBusEvent({ kind: 'broadcast' }, DIRTY_BUFFER_LEASES_CHANGED_TOPIC, { leases })
  }))

export function installDirtyBufferLeaseRegistry(
  reg: DirtyBufferLeaseRegistry = getDefaultDirtyBufferLeaseRegistry()
): () => void {
  uninstallDefaultBusHandlers?.()
  const uninstall = bindDirtyBufferLeaseBusHandlers(
    {
      registerAuthenticatedMainHandler: registerMainWindowBusAuthenticatedHandler,
      subscribeMainEvent: subscribeMainWindowBusEvent
    },
    reg
  )
  uninstallDefaultBusHandlers = uninstall
  return () => {
    uninstallDefaultBusHandlers =
      uninstallDefaultBusHandlers === uninstall ? null : uninstallDefaultBusHandlers
    uninstall()
  }
}
