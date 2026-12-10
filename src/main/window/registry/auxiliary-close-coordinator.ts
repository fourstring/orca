import type { NativeSettingsProjection } from '../../core-desktop/native-settings-projection'
import {
  isWindowSlotKey,
  type OrcaWindowId,
  type WindowSlotKey
} from '../../../shared/multi-window/window-descriptor-types'
import { emitMainWindowBusEvent } from '../bus/window-bus-hub'
import * as closeBus from './auxiliary-close-bus-registration'
import {
  createAuxiliaryCloseStateMachine,
  type AuxiliaryCloseEffect,
  type AuxiliaryCloseEvent
} from './auxiliary-close-state-machine'

export * from './auxiliary-close-bus-registration'
export * from './auxiliary-close-state-machine'

type RedockResult = { ok: boolean; reason?: string }

export function createAuxiliaryCloseCoordinator(deps: closeBus.AuxiliaryCloseCoordinatorDeps = {}) {
  const handles = new Map<WindowSlotKey, closeBus.ManagedAuxiliaryCloseWindowHandle>()
  const redockWaiters = new Map<WindowSlotKey, Set<(result: RedockResult) => void>>()
  const emitToWindow =
    deps.emitToWindow ??
    ((windowId: OrcaWindowId, topic: string, payload: unknown): void =>
      emitMainWindowBusEvent({ kind: 'unicast', windowId }, topic, payload))

  const settleRedockWaiters = (
    slotKey: WindowSlotKey,
    result: RedockResult = { ok: true }
  ): void => {
    const waiters = redockWaiters.get(slotKey)
    if (waiters) {
      redockWaiters.delete(slotKey)
      waiters.forEach((resolve) => resolve(result))
    }
  }

  const clearDetachedSlotInUI = (slotKey: WindowSlotKey): Promise<void> =>
    closeBus.clearDetachedSlotInNativeSettings(deps.getNativeSettings?.() ?? null, slotKey)

  const runEffects = (effects: readonly AuxiliaryCloseEffect[]): void => {
    const preCloseWrites: Promise<unknown>[] = []
    let postRedockClose: Extract<
      AuxiliaryCloseEffect,
      { kind: 'close-auxiliary-after-redock' }
    > | null = null
    for (const effect of effects) {
      const handle = handles.get(effect.slotKey)
      switch (effect.kind) {
        case 'hold-auxiliary-close':
          handle?.suspendCloseTeardown()
          break
        case 'release-auxiliary-close-hold': {
          handle?.resumeAfterAbortedClose()
          const m = machine.getState().slots[effect.slotKey]?.mode
          if (!(m?.kind === 'live' && m.preemptedRedockRequestId !== undefined)) {
            closeBus.emitAuxiliaryCloseHoldReleased(emitToWindow, effect.windowId, effect.slotKey)
            settleRedockWaiters(effect.slotKey, { ok: false, reason: 'redock_preempted' })
          }
          break
        }
        case 'begin-auxiliary-unload-stage':
          closeBus.emitPrimaryRedockState(emitToWindow, effect.slotKey, true)
          emitToWindow(effect.windowId, closeBus.AUXILIARY_STAGE_UNLOAD_TOPIC, {
            slotKey: effect.slotKey,
            attemptId: effect.attemptId
          })
          break
        case 'destroy-auxiliary-preserving-topology':
          closeBus.closeAuxiliaryWindowHandle(handle, effect.forceDestroy)
          break
        case 'begin-redock-adoption':
          closeBus.emitAuxiliaryBeginRedock(
            emitToWindow,
            effect.windowId,
            effect.slotKey,
            effect.surfaceKind,
            effect.requestId
          )
          break
        case 'fallback-stage-auxiliary-deck':
          emitToWindow(effect.windowId, closeBus.AUXILIARY_FALLBACK_STAGE_TOPIC, {
            slotKey: effect.slotKey,
            requestId: effect.requestId
          })
          break
        case 'write-empty-deck-tombstone':
          preCloseWrites.push(
            Promise.resolve(deps.getDeckPort?.()?.clearAuxiliaryDeck(effect.slotKey)).catch(
              () => false
            )
          )
          break
        case 'clear-detached-window-slot':
          preCloseWrites.push(clearDetachedSlotInUI(effect.slotKey).catch(() => undefined))
          break
        case 'dock-primary-surface':
          emitToWindow('win_primary', closeBus.PRIMARY_DOCK_SURFACE_TOPIC, {
            slotKey: effect.slotKey,
            surfaceKind: effect.surfaceKind
          })
          break
        case 'close-auxiliary-after-redock':
          postRedockClose = effect
          break
        case 'hide-auxiliary-for-tray':
          if (handle && !handle.window.isDestroyed()) {
            handle.window.hide()
          }
          break
        case 'reveal-auxiliary-from-tray-inactive':
          if (handle && !handle.window.isDestroyed() && !deps.isWindowlessLaunch?.()) {
            handle.window.showInactive()
          }
          break
      }
    }
    if (postRedockClose) {
      const target = postRedockClose
      const finalize = (): void => {
        const cur = handles.get(target.slotKey)
        if (!cur || cur.window.isDestroyed()) {
          settleRedockWaiters(target.slotKey)
          return
        }
        closeBus.closeAuxiliaryWindowHandle(cur, target.forceDestroy)
      }
      if (preCloseWrites.length === 0) {
        finalize()
      } else {
        void Promise.allSettled(preCloseWrites).then(finalize)
      }
    }
  }

  const machine = createAuxiliaryCloseStateMachine({ onEffects: runEffects })

  const trackAuxiliaryWindow = (
    handle: closeBus.ManagedAuxiliaryCloseWindowHandle
  ): (() => void) => {
    handles.set(handle.slotKey, handle)
    machine.dispatch({
      type: 'register-auxiliary-window',
      slotKey: handle.slotKey,
      windowId: handle.windowId,
      surfaceKind: handle.surfaceKind
    })
    const onNativeClose = (event: { preventDefault: () => void }): void => {
      if (
        machine.dispatch({
          type: 'auxiliary-native-close',
          slotKey: handle.slotKey,
          isAppQuitting: deps.isAppQuitting?.() === true
        }).preventNativeClose
      ) {
        event.preventDefault()
      }
    }
    const onClosed = (): void => {
      if (handles.get(handle.slotKey) === handle) {
        handles.delete(handle.slotKey)
      }
      const priorState = machine.getState()
      const priorSlot = priorState.slots[handle.slotKey]
      const redocked =
        priorSlot?.windowId === handle.windowId && priorSlot.mode.kind === 'closing-after-redock'
      const unexpectedIdleClose =
        priorSlot?.windowId === handle.windowId &&
        priorSlot.mode.kind === 'live' &&
        priorState.primaryClosePhase === 'idle' &&
        deps.isAppQuitting?.() !== true
      closeBus.emitPrimaryRedockState(emitToWindow, handle.slotKey, false)
      machine.dispatch({
        type: 'unregister-auxiliary-window',
        slotKey: handle.slotKey,
        windowId: handle.windowId
      })
      if (unexpectedIdleClose) {
        void clearDetachedSlotInUI(handle.slotKey).catch(() => undefined)
        closeBus.emitPrimaryRightSidebarDocked(emitToWindow, handle.slotKey)
      }
      settleRedockWaiters(
        handle.slotKey,
        redocked ? { ok: true } : { ok: false, reason: 'window_closed_before_redock' }
      )
    }
    handle.window.on('close', onNativeClose)
    handle.window.once('closed', onClosed)
    return () => {
      if (!handle.window.isDestroyed()) {
        handle.window.removeListener?.('close', onNativeClose)
      }
      onClosed()
    }
  }

  const requestRedock = async (
    slotKey: WindowSlotKey
  ): Promise<{ ok: boolean; reason?: string }> => {
    if (!isWindowSlotKey(slotKey) || slotKey === 'primary') {
      return { ok: false, reason: 'invalid_slot' }
    }
    if (deps.isAppQuitting?.() === true || machine.getState().primaryClosePhase !== 'idle') {
      return { ok: false, reason: 'primary_closing' }
    }
    const handle = handles.get(slotKey)
    if (!handle || handle.window.isDestroyed()) {
      await clearDetachedSlotInUI(slotKey)
      closeBus.emitPrimaryRightSidebarDocked(emitToWindow, slotKey)
      return { ok: true }
    }
    return new Promise((resolve) => {
      const set = redockWaiters.get(slotKey) ?? new Set<(result: RedockResult) => void>()
      redockWaiters.set(slotKey, set)
      set.add(resolve)
      machine.dispatch({ type: 'redock-requested', slotKey, isAppQuitting: false })
    })
  }

  const isSlotDetachedOrLive = (slotKey: WindowSlotKey): boolean => {
    const persisted = deps.getNativeSettings?.()?.getUI().detachedWindows
    return Boolean(
      (persisted && Object.hasOwn(persisted, slotKey)) ||
      handles.has(slotKey) ||
      deps.hasLiveWindowForSlot?.(slotKey)
    )
  }

  return {
    getState: machine.getState,
    dispatch: (event: AuxiliaryCloseEvent) => machine.dispatch(event),
    trackAuxiliaryWindow,
    requestRedock,
    requestAuxiliaryWindowClose: (slotKey: WindowSlotKey): void => {
      machine.dispatch({
        type: 'auxiliary-request-close',
        slotKey,
        isAppQuitting: deps.isAppQuitting?.() === true
      })
    },
    confirmAuxiliaryStage: (slotKey: WindowSlotKey): void => {
      machine.dispatch({ type: 'auxiliary-stage-confirmed', slotKey })
    },
    canAcceptRedockAdoption: (slotKey: WindowSlotKey): boolean =>
      closeBus.isRedockAdoptionAcceptableInState(machine.getState(), slotKey),
    completeRedockAdoption: (
      slotKey: WindowSlotKey,
      requestId: number,
      durable: boolean
    ): { accepted: boolean } => {
      const transition = machine.dispatch({
        type: durable ? 'redock-adopt-succeeded' : 'redock-adopt-failed',
        slotKey,
        requestId
      })
      const liveSlot = transition.nextState.slots[slotKey]
      const accepted = liveSlot?.mode.kind === 'closing-after-redock'
      if (!accepted) {
        if (
          liveSlot?.mode.kind === 'live' &&
          liveSlot.mode.preemptedRedockRequestId === undefined
        ) {
          closeBus.emitAuxiliaryCloseHoldReleased(emitToWindow, liveSlot.windowId, slotKey)
        }
        settleRedockWaiters(slotKey, { ok: false, reason: 'redock_preempted' })
      }
      return { accepted }
    },
    isSlotDeckWriteBlocked: (slotKey: WindowSlotKey): boolean => {
      const mode = machine.getState().slots[slotKey]?.mode
      return mode?.kind === 'closing-after-redock' && mode.durable
    },
    listStrandedDecks: (): { slotKey: WindowSlotKey; deck: unknown }[] =>
      closeBus.readStrandedAuxiliaryDecks(deps.getDeckPort?.(), isSlotDetachedOrLive),
    clearStrandedDeck: async (slotKey: WindowSlotKey): Promise<boolean> =>
      isWindowSlotKey(slotKey) && slotKey !== 'primary' && !isSlotDetachedOrLive(slotKey)
        ? Boolean(await deps.getDeckPort?.()?.clearAuxiliaryDeck(slotKey))
        : false,
    dispose: (): void => {
      machine.dispose()
      handles.clear()
      Array.from(redockWaiters.keys()).forEach((slotKey) =>
        settleRedockWaiters(slotKey, { ok: false, reason: 'coordinator_disposed' })
      )
    }
  }
}

export type AuxiliaryCloseCoordinator = ReturnType<typeof createAuxiliaryCloseCoordinator>

export const auxiliaryCloseCoordinator = createAuxiliaryCloseCoordinator(
  closeBus.defaultCoordinatorRuntimeDeps
)

export function configureAuxiliaryCloseCoordinatorRuntime(options: {
  getNativeSettings: () => NativeSettingsProjection | null
  isAppQuitting: () => boolean
  isWindowlessLaunch: () => boolean
}): void {
  closeBus.bindDefaultAuxiliaryCloseRuntime(auxiliaryCloseCoordinator, options)
}

export const isAuxiliarySlotDeckWriteBlocked = (slotKey: WindowSlotKey): boolean =>
  auxiliaryCloseCoordinator.isSlotDeckWriteBlocked(slotKey)
