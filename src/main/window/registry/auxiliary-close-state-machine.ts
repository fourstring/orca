import type { WindowSlotKey } from '../../../shared/multi-window/window-descriptor-types'
import {
  REDOCK_ADOPT_TIMEOUT_MS,
  auxiliaryCloseEffects as fx,
  cancelAuxiliarySlotTimers as cancelTimers,
  createInitialAuxiliaryCloseState,
  enterPrimaryVetoHold,
  isTerminalCloseMode,
  noopCloseTransition as noop,
  releasePrimaryVetoHold,
  toPreservingTopologyMode,
  withAuxiliarySlotMode as withMode,
  type AuxiliaryCloseEffect,
  type AuxiliaryCloseEvent,
  type AuxiliaryCloseMachineState,
  type AuxiliaryCloseTimerDirective,
  type AuxiliaryCloseTransition,
  type AuxiliarySlotCloseEntry
} from './auxiliary-close-state-machine-types'

export * from './auxiliary-close-state-machine-types'

type E = AuxiliarySlotCloseEntry

export function reduceAuxiliaryCloseState(
  state: AuxiliaryCloseMachineState,
  event: AuxiliaryCloseEvent
): AuxiliaryCloseTransition {
  switch (event.type) {
    case 'register-auxiliary-window': {
      const entry: E = {
        slotKey: event.slotKey,
        windowId: event.windowId,
        surfaceKind: event.surfaceKind,
        hiddenWithTray: false,
        mode: { kind: 'live' }
      }
      return {
        nextState: { ...state, slots: { ...state.slots, [event.slotKey]: entry } },
        effects: [],
        timers: cancelTimers(event.slotKey),
        preventNativeClose: false
      }
    }
    case 'unregister-auxiliary-window': {
      const cur = state.slots[event.slotKey]
      if (!cur || (event.windowId && cur.windowId !== event.windowId)) {
        return noop(state)
      }
      const { [event.slotKey]: _removed, ...slots } = state.slots
      return {
        nextState: { ...state, slots },
        effects: [],
        timers: cancelTimers(event.slotKey),
        preventNativeClose: false
      }
    }
    case 'primary-window-attached':
      return noop({ ...state, primaryClosePhase: 'idle' })
    case 'primary-hidden-to-tray':
    case 'primary-revealed-from-tray': {
      const hiding = event.type === 'primary-hidden-to-tray'
      const slots: Record<string, E> = { ...state.slots }
      const effects: AuxiliaryCloseEffect[] = []
      for (const e of Object.values(state.slots)) {
        if (hiding ? e.mode.kind === 'live' && !e.hiddenWithTray : e.hiddenWithTray) {
          slots[e.slotKey] = { ...e, hiddenWithTray: hiding }
          effects.push(fx.tray(e, hiding))
        }
      }
      return { nextState: { ...state, slots }, effects, timers: [], preventNativeClose: false }
    }
    case 'global-quit-started':
    case 'primary-close-requested':
      return { ...enterPrimaryVetoHold(state), preventNativeClose: true }
    case 'primary-close-cancelled':
    case 'quit-aborted':
      return releasePrimaryVetoHold(state)
    case 'primary-close-confirmed': {
      const held = enterPrimaryVetoHold({ ...state, primaryClosePhase: 'confirmed' })
      const slots: Record<string, E> = { ...held.nextState.slots }
      const effects = [...held.effects]
      const timers = [...held.timers]
      for (const e of Object.values(slots)) {
        if (e.mode.kind === 'held-for-primary-veto' && e.mode.stageState !== 'staging') {
          slots[e.slotKey] = {
            ...e,
            mode: toPreservingTopologyMode(e.mode.attemptId, e.mode.preemptedRedockRequestId)
          }
          timers.push({ kind: 'cancel-stage-timer', slotKey: e.slotKey })
          effects.push(fx.destroy(e, e.mode.stageState === 'timed-out'))
        }
      }
      return {
        nextState: { ...held.nextState, primaryClosePhase: 'confirmed', slots },
        effects,
        timers,
        preventNativeClose: false
      }
    }
    case 'primary-bypass-gone': {
      let nextStageAttemptId = state.nextStageAttemptId
      const slots: Record<string, E> = { ...state.slots }
      const effects: AuxiliaryCloseEffect[] = []
      const timers: AuxiliaryCloseTimerDirective[] = []
      for (const e of Object.values(state.slots)) {
        timers.push(...cancelTimers(e.slotKey))
        if (!isTerminalCloseMode(e.mode)) {
          const attemptId =
            e.mode.kind === 'held-for-primary-veto' ? e.mode.attemptId : nextStageAttemptId++
          slots[e.slotKey] = { ...e, mode: { kind: 'closing-preserving-topology', attemptId } }
          effects.push(fx.destroy(e, true))
        }
      }
      return {
        nextState: { ...state, primaryClosePhase: 'bypassed', nextStageAttemptId, slots },
        effects,
        timers,
        preventNativeClose: false
      }
    }
    case 'auxiliary-stage-confirmed':
    case 'auxiliary-stage-timed-out': {
      const e = state.slots[event.slotKey]
      if (
        !e ||
        e.mode.kind !== 'held-for-primary-veto' ||
        e.mode.stageState !== 'staging' ||
        (event.attemptId !== undefined && e.mode.attemptId !== event.attemptId)
      ) {
        return noop(state)
      }
      const timedOut = event.type === 'auxiliary-stage-timed-out'
      const timers: AuxiliaryCloseTimerDirective[] = [
        { kind: 'cancel-stage-timer', slotKey: e.slotKey }
      ]
      if (state.primaryClosePhase === 'confirmed' || state.primaryClosePhase === 'bypassed') {
        return {
          nextState: withMode(
            state,
            e,
            toPreservingTopologyMode(e.mode.attemptId, e.mode.preemptedRedockRequestId)
          ),
          effects: [fx.destroy(e, timedOut || state.primaryClosePhase === 'bypassed')],
          timers,
          preventNativeClose: false
        }
      }
      return {
        nextState: withMode(state, e, {
          ...e.mode,
          stageState: timedOut ? 'timed-out' : 'staged'
        }),
        effects: [],
        timers,
        preventNativeClose: true
      }
    }
    case 'auxiliary-native-close':
    case 'auxiliary-request-close':
    case 'redock-requested': {
      const e = state.slots[event.slotKey]
      if (!e || isTerminalCloseMode(e.mode)) {
        return noop(state)
      }
      if (state.primaryClosePhase === 'bypassed') {
        const attemptId = state.nextStageAttemptId
        return {
          nextState: withMode({ ...state, nextStageAttemptId: attemptId + 1 }, e, {
            kind: 'closing-preserving-topology',
            attemptId
          }),
          effects: event.type === 'auxiliary-native-close' ? [] : [fx.destroy(e, true)],
          timers: [],
          preventNativeClose: false
        }
      }
      if (event.isAppQuitting === true || state.primaryClosePhase !== 'idle') {
        return { ...enterPrimaryVetoHold(state, e.slotKey), preventNativeClose: true }
      }
      if (e.mode.kind !== 'live') {
        return noop(state, !isTerminalCloseMode(e.mode))
      }
      const requestId = state.nextRedockRequestId
      return {
        nextState: withMode({ ...state, nextRedockRequestId: requestId + 1 }, e, {
          kind: 'redocking',
          requestId
        }),
        effects: [fx.hold(e), fx.redock(e, requestId)],
        timers: [
          {
            kind: 'arm-redock-timer',
            slotKey: e.slotKey,
            requestId,
            delayMs: REDOCK_ADOPT_TIMEOUT_MS
          }
        ],
        preventNativeClose: true
      }
    }
    case 'redock-adopt-succeeded':
    case 'redock-adopt-failed':
    case 'redock-adopt-timed-out': {
      const e = state.slots[event.slotKey]
      const activeMatch = e?.mode.kind === 'redocking' && e.mode.requestId === event.requestId
      const preemptedMatch =
        (e?.mode.kind === 'held-for-primary-veto' ||
          e?.mode.kind === 'live' ||
          e?.mode.kind === 'closing-preserving-topology') &&
        e.mode.preemptedRedockRequestId === event.requestId
      if (!e || (!activeMatch && !preemptedMatch)) {
        return noop(state)
      }
      if (preemptedMatch && event.type !== 'redock-adopt-succeeded') {
        const { preemptedRedockRequestId: _cleared, ...restMode } = e.mode
        return noop(withMode(state, e, restMode), e.mode.kind === 'held-for-primary-veto')
      }
      const durable = event.type === 'redock-adopt-succeeded'
      return {
        nextState: withMode(state, e, { kind: 'closing-after-redock', durable }),
        effects: [
          durable ? fx.tombstone(e.slotKey) : fx.fallbackStage(e, event.requestId),
          fx.clearSlot(e),
          fx.dock(e),
          fx.closeRedocked(e, false)
        ],
        timers: cancelTimers(e.slotKey),
        preventNativeClose: false
      }
    }
  }
}

export function createAuxiliaryCloseStateMachine(options?: {
  onEffects?: (effects: readonly AuxiliaryCloseEffect[]) => void
}) {
  let state = createInitialAuxiliaryCloseState()
  const stageTimers = new Map<WindowSlotKey, ReturnType<typeof setTimeout>>()
  const redockTimers = new Map<WindowSlotKey, ReturnType<typeof setTimeout>>()
  const clearSlot = (map: Map<WindowSlotKey, ReturnType<typeof setTimeout>>, s: WindowSlotKey) => {
    const cur = map.get(s)
    if (cur !== undefined) {
      clearTimeout(cur)
      map.delete(s)
    }
  }
  const armSlot = (
    map: Map<WindowSlotKey, ReturnType<typeof setTimeout>>,
    slot: WindowSlotKey,
    delayMs: number,
    ev: AuxiliaryCloseEvent
  ) => {
    clearSlot(map, slot)
    const timer = setTimeout(() => {
      map.delete(slot)
      dispatch(ev)
    }, delayMs)
    timer.unref?.()
    map.set(slot, timer)
  }
  const dispatch = (event: AuxiliaryCloseEvent): AuxiliaryCloseTransition => {
    const t = reduceAuxiliaryCloseState(state, event)
    state = t.nextState
    for (const d of t.timers) {
      if (d.kind === 'cancel-stage-timer') {
        clearSlot(stageTimers, d.slotKey)
      } else if (d.kind === 'cancel-redock-timer') {
        clearSlot(redockTimers, d.slotKey)
      } else if (d.kind === 'arm-stage-timer') {
        armSlot(stageTimers, d.slotKey, d.delayMs, {
          type: 'auxiliary-stage-timed-out',
          slotKey: d.slotKey,
          attemptId: d.attemptId
        })
      } else {
        armSlot(redockTimers, d.slotKey, d.delayMs, {
          type: 'redock-adopt-timed-out',
          slotKey: d.slotKey,
          requestId: d.requestId
        })
      }
    }
    if (t.effects.length > 0) {
      options?.onEffects?.(t.effects)
    }
    return t
  }
  return {
    getState: () => state,
    dispatch,
    dispose: (): void => {
      stageTimers.forEach(clearTimeout)
      redockTimers.forEach(clearTimeout)
      stageTimers.clear()
      redockTimers.clear()
    }
  }
}
