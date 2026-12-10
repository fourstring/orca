import type { NativeSettingsProjection } from '../../core-desktop/native-settings-projection'
import type { AuxiliaryDeckGetResult } from '../../../shared/multi-window/window-bus-protocol'
import {
  isWindowSlotKey,
  type DetachedSurfaceKind,
  type OrcaWindowId,
  type WindowRole,
  type WindowSlotKey
} from '../../../shared/multi-window/window-descriptor-types'
import {
  registerMainWindowBusAuthenticatedHandler,
  type WindowBusMainCallContext
} from '../bus/window-bus-hub'
import type { AuxiliaryCloseMachineState } from './auxiliary-close-state-machine-types'
import { windowRegistry } from './managed-window-registry'

export function isRedockAdoptionAcceptableInState(
  state: AuxiliaryCloseMachineState,
  slotKey: WindowSlotKey
): boolean {
  if (state.primaryClosePhase === 'confirmed' || state.primaryClosePhase === 'bypassed') {
    return false
  }
  const mode = state.slots[slotKey]?.mode
  return Boolean(
    mode &&
    (mode.kind === 'redocking' ||
      ((mode.kind === 'held-for-primary-veto' || mode.kind === 'live') &&
        mode.preemptedRedockRequestId !== undefined))
  )
}

export const AUXILIARY_CLOSE_BUS_NAMESPACE = 'auxiliaryClose'
export const AUXILIARY_STAGE_UNLOAD_TOPIC = 'auxiliaryClose.stageUnload'
export const AUXILIARY_RELEASE_UNLOAD_STAGE_TOPIC = 'auxiliaryClose.releaseUnloadStage'
export const AUXILIARY_BEGIN_REDOCK_TOPIC = 'auxiliaryClose.beginRedock'
export const AUXILIARY_FALLBACK_STAGE_TOPIC = 'auxiliaryClose.fallbackStage'
export const PRIMARY_DOCK_SURFACE_TOPIC = 'auxiliaryClose.dockPrimarySurface'
export const PRIMARY_AUXILIARY_REDOCK_STATE_TOPIC = 'auxiliaryClose.primarySlotRedockState'

export function emitPrimaryRedockState(
  emitToWindow: (windowId: OrcaWindowId, topic: string, payload: unknown) => void,
  slotKey: WindowSlotKey,
  redocking: boolean
): void {
  emitToWindow('win_primary', PRIMARY_AUXILIARY_REDOCK_STATE_TOPIC, { slotKey, redocking })
}

export function emitAuxiliaryCloseHoldReleased(
  emitToWindow: (windowId: OrcaWindowId, topic: string, payload: unknown) => void,
  windowId: OrcaWindowId,
  slotKey: WindowSlotKey
): void {
  emitToWindow(windowId, AUXILIARY_RELEASE_UNLOAD_STAGE_TOPIC, { slotKey })
  emitPrimaryRedockState(emitToWindow, slotKey, false)
}

export function emitPrimaryRightSidebarDocked(
  emitToWindow: (windowId: OrcaWindowId, topic: string, payload: unknown) => void,
  slotKey: WindowSlotKey
): void {
  if (slotKey === 'right-sidebar') {
    emitToWindow('win_primary', PRIMARY_DOCK_SURFACE_TOPIC, {
      slotKey,
      surfaceKind: 'right-sidebar'
    })
  }
}

export function emitAuxiliaryBeginRedock(
  emitToWindow: (windowId: OrcaWindowId, topic: string, payload: unknown) => void,
  windowId: OrcaWindowId,
  slotKey: WindowSlotKey,
  surfaceKind: DetachedSurfaceKind,
  requestId: number
): void {
  emitPrimaryRedockState(emitToWindow, slotKey, true)
  emitToWindow(windowId, AUXILIARY_BEGIN_REDOCK_TOPIC, { slotKey, surfaceKind, requestId })
}

export type AuxiliaryDeckPersistencePort = {
  readonly listAuxiliaryDeckSlots: () => readonly WindowSlotKey[]
  readonly readAuxiliaryDeck: (slotKey: WindowSlotKey) => AuxiliaryDeckGetResult
  readonly clearAuxiliaryDeck: (slotKey: WindowSlotKey) => Promise<boolean> | boolean
}

export type ManagedAuxiliaryCloseWindowHandle = {
  readonly windowId: OrcaWindowId
  readonly slotKey: WindowSlotKey
  readonly surfaceKind: DetachedSurfaceKind
  readonly window: {
    isDestroyed: () => boolean
    close: () => void
    destroy: () => void
    hide: () => void
    showInactive: () => void
    on(event: 'close', listener: (event: { preventDefault: () => void }) => void): unknown
    once(event: 'closed', listener: () => void): unknown
    removeListener?(
      event: 'close',
      listener: (event: { preventDefault: () => void }) => void
    ): unknown
    readonly webContents: {
      isDestroyed: () => boolean
      isCrashed?: () => boolean
    }
  }
  readonly freezeBounds: () => void
  readonly suspendCloseTeardown: () => void
  readonly resumeAfterAbortedClose: () => void
}

export type AuxiliaryCloseCoordinatorDeps = {
  readonly getNativeSettings?: () => NativeSettingsProjection | null
  readonly isAppQuitting?: () => boolean
  readonly isWindowlessLaunch?: () => boolean
  readonly emitToWindow?: (windowId: OrcaWindowId, topic: string, payload: unknown) => void
  readonly getDeckPort?: () => AuxiliaryDeckPersistencePort | null
  readonly hasLiveWindowForSlot?: (slotKey: WindowSlotKey) => boolean
}

export type AuxiliaryCloseBusTarget = {
  canAcceptRedockAdoption: (slotKey: WindowSlotKey) => boolean
  completeRedockAdoption: (
    slotKey: WindowSlotKey,
    requestId: number,
    durable: boolean
  ) => { accepted: boolean }
  listStrandedDecks: () => { slotKey: WindowSlotKey; deck: unknown }[]
  clearStrandedDeck: (slotKey: WindowSlotKey) => Promise<boolean>
}

export function readStrandedAuxiliaryDecks(
  port: AuxiliaryDeckPersistencePort | null | undefined,
  isSlotDetachedOrLive: (slotKey: WindowSlotKey) => boolean
): { slotKey: WindowSlotKey; deck: unknown }[] {
  if (!port) {
    return []
  }
  return port.listAuxiliaryDeckSlots().flatMap((slotKey) => {
    if (isSlotDetachedOrLive(slotKey)) {
      return []
    }
    const read = port.readAuxiliaryDeck(slotKey)
    return read.status === 'ok' && read.deck !== null ? [{ slotKey, deck: read.deck }] : []
  })
}

const POST_REDOCK_CLOSE_FALLBACK_MS = 500

export async function clearDetachedSlotInNativeSettings(
  nativeSettings: NativeSettingsProjection | null,
  slotKey: WindowSlotKey
): Promise<void> {
  const current = nativeSettings?.getUI().detachedWindows
  if (!nativeSettings || !current || !Object.hasOwn(current, slotKey)) {
    return
  }
  const remaining = Object.fromEntries(Object.entries(current).filter(([key]) => key !== slotKey))
  await nativeSettings.requestCoreWrite({ kind: 'ui', updates: { detachedWindows: remaining } })
}

export function closeAuxiliaryWindowHandle(
  handle: ManagedAuxiliaryCloseWindowHandle | undefined,
  forceDestroy: boolean
): void {
  if (!handle || handle.window.isDestroyed()) {
    return
  }
  handle.freezeBounds()
  if (forceDestroy || (handle.window.webContents.isCrashed?.() ?? false)) {
    handle.window.destroy()
    return
  }
  const fallback = setTimeout(() => {
    if (!handle.window.isDestroyed()) {
      handle.window.destroy()
    }
  }, POST_REDOCK_CLOSE_FALLBACK_MS)
  fallback.unref?.()
  handle.window.once('closed', () => clearTimeout(fallback))
  handle.window.close()
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

function isAuthorizedRole(ctx: WindowBusMainCallContext, role: WindowRole): boolean {
  const rec = windowRegistry.getRecordByWindowId(ctx.senderWindowId)
  return Boolean(
    rec &&
    rec.role === role &&
    typeof ctx.senderFrameToken === 'string' &&
    ctx.senderFrameToken.length > 0 &&
    rec.mainFrameToken === ctx.senderFrameToken
  )
}

export function bindAuxiliaryCloseMainBusHandlers(
  coordinator: AuxiliaryCloseBusTarget,
  getDeckPort: () => AuxiliaryDeckPersistencePort | null
): () => void {
  return registerMainWindowBusAuthenticatedHandler(AUXILIARY_CLOSE_BUS_NAMESPACE, {
    canAcceptRedockAdoption: (ctx, raw: unknown) => {
      if (
        !isAuthorizedRole(ctx, 'primary') ||
        !isRecord(raw) ||
        !isWindowSlotKey(raw.slotKey) ||
        raw.slotKey === 'primary'
      ) {
        return { allowed: false }
      }
      return { allowed: coordinator.canAcceptRedockAdoption(raw.slotKey) }
    },
    completeRedock: (ctx, raw: unknown) => {
      if (
        !isAuthorizedRole(ctx, 'auxiliary-workbench') ||
        !isRecord(raw) ||
        !isWindowSlotKey(raw.slotKey) ||
        raw.slotKey !== ctx.senderSlotKey ||
        typeof raw.requestId !== 'number'
      ) {
        return { ok: false, accepted: false }
      }
      const { accepted } = coordinator.completeRedockAdoption(
        raw.slotKey,
        raw.requestId,
        raw.durable === true
      )
      return { ok: true, accepted }
    },
    readSlotDeckForAdoption: (ctx, raw: unknown): AuxiliaryDeckGetResult => {
      if (!isRecord(raw) || !isWindowSlotKey(raw.slotKey) || raw.slotKey === 'primary') {
        return { status: 'unavailable' }
      }
      const allowed =
        isAuthorizedRole(ctx, 'primary') ||
        (isAuthorizedRole(ctx, 'auxiliary-workbench') && ctx.senderSlotKey === raw.slotKey)
      const port = getDeckPort()
      return allowed && port ? port.readAuxiliaryDeck(raw.slotKey) : { status: 'unavailable' }
    },
    listStrandedDecks: (ctx) =>
      isAuthorizedRole(ctx, 'primary') ? coordinator.listStrandedDecks() : [],
    clearStrandedDeck: (ctx, raw: unknown) =>
      isAuthorizedRole(ctx, 'primary') && isRecord(raw) && isWindowSlotKey(raw.slotKey)
        ? coordinator.clearStrandedDeck(raw.slotKey)
        : false
  })
}

let activeDeckPort: AuxiliaryDeckPersistencePort | null = null
let activeNativeSettingsGetter: () => NativeSettingsProjection | null = () => null
let activeIsAppQuitting: () => boolean = () => false
let activeIsWindowlessLaunch: () => boolean = () => false
let uninstallBusHandlers: (() => void) | null = null

export const defaultCoordinatorRuntimeDeps: AuxiliaryCloseCoordinatorDeps = {
  getNativeSettings: () => activeNativeSettingsGetter(),
  isAppQuitting: () => activeIsAppQuitting(),
  isWindowlessLaunch: () => activeIsWindowlessLaunch(),
  getDeckPort: () => activeDeckPort,
  hasLiveWindowForSlot: (slotKey) => windowRegistry.getWindowBySlot(slotKey) !== null
}

export function bindDefaultAuxiliaryCloseRuntime(
  coordinator: AuxiliaryCloseBusTarget,
  options: {
    getNativeSettings: () => NativeSettingsProjection | null
    isAppQuitting: () => boolean
    isWindowlessLaunch: () => boolean
  }
): void {
  activeNativeSettingsGetter = options.getNativeSettings
  activeIsAppQuitting = options.isAppQuitting
  activeIsWindowlessLaunch = options.isWindowlessLaunch
  uninstallBusHandlers ??= bindAuxiliaryCloseMainBusHandlers(coordinator, () => activeDeckPort)
}

export function setAuxiliaryDeckPersistencePort(
  port: AuxiliaryDeckPersistencePort | null
): () => void {
  activeDeckPort = port
  return () => {
    if (activeDeckPort === port) {
      activeDeckPort = null
    }
  }
}
