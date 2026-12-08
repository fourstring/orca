import type {
  DetachedSurfaceKind,
  OrcaWindowId,
  WindowSlotKey
} from '../../../shared/multi-window/window-descriptor-types'

export const AUXILIARY_QUIT_STAGE_TIMEOUT_MS = 2_500
export const REDOCK_ADOPT_TIMEOUT_MS = 3_000

export type PrimaryClosePhase = 'idle' | 'pending-confirmation' | 'confirmed' | 'bypassed'
export type AuxiliarySlotStageState = 'staging' | 'staged' | 'timed-out'

export type AuxiliarySlotCloseMode =
  | { readonly kind: 'live'; readonly preemptedRedockRequestId?: number }
  | { readonly kind: 'redocking'; readonly requestId: number }
  | { readonly kind: 'closing-after-redock'; readonly durable: boolean }
  | {
      readonly kind: 'held-for-primary-veto'
      readonly attemptId: number
      readonly stageState: AuxiliarySlotStageState
      readonly preemptedRedockRequestId?: number
    }
  | {
      readonly kind: 'closing-preserving-topology'
      readonly attemptId: number
      readonly preemptedRedockRequestId?: number
    }

export type AuxiliarySlotCloseEntry = {
  readonly slotKey: WindowSlotKey
  readonly windowId: OrcaWindowId
  readonly surfaceKind: DetachedSurfaceKind
  readonly hiddenWithTray: boolean
  readonly mode: AuxiliarySlotCloseMode
}

export type AuxiliaryCloseMachineState = {
  readonly primaryClosePhase: PrimaryClosePhase
  readonly nextStageAttemptId: number
  readonly nextRedockRequestId: number
  readonly slots: Readonly<Record<string, AuxiliarySlotCloseEntry>>
}

type SlotIdentity = {
  readonly slotKey: WindowSlotKey
  readonly windowId: OrcaWindowId
}

type SurfaceIdentity = {
  readonly slotKey: WindowSlotKey
  readonly surfaceKind: DetachedSurfaceKind
}

export type AuxiliaryCloseEvent =
  | ({
      readonly type: 'register-auxiliary-window'
      readonly surfaceKind: DetachedSurfaceKind
    } & SlotIdentity)
  | {
      readonly type: 'unregister-auxiliary-window'
      readonly slotKey: WindowSlotKey
      readonly windowId?: OrcaWindowId
    }
  | {
      readonly type:
        | 'primary-window-attached'
        | 'primary-hidden-to-tray'
        | 'primary-revealed-from-tray'
        | 'global-quit-started'
        | 'primary-close-cancelled'
        | 'quit-aborted'
        | 'primary-close-confirmed'
        | 'primary-bypass-gone'
    }
  | { readonly type: 'primary-close-requested'; readonly isQuitting?: boolean }
  | {
      readonly type: 'auxiliary-stage-confirmed'
      readonly slotKey: WindowSlotKey
      readonly attemptId?: number
    }
  | {
      readonly type: 'auxiliary-stage-timed-out'
      readonly slotKey: WindowSlotKey
      readonly attemptId: number
    }
  | {
      readonly type: 'auxiliary-native-close' | 'auxiliary-request-close' | 'redock-requested'
      readonly slotKey: WindowSlotKey
      readonly isAppQuitting?: boolean
    }
  | {
      readonly type: 'redock-adopt-succeeded' | 'redock-adopt-failed' | 'redock-adopt-timed-out'
      readonly slotKey: WindowSlotKey
      readonly requestId: number
    }

export type AuxiliaryCloseEffect =
  | ({
      readonly kind:
        | 'hold-auxiliary-close'
        | 'release-auxiliary-close-hold'
        | 'hide-auxiliary-for-tray'
        | 'reveal-auxiliary-from-tray-inactive'
    } & SlotIdentity)
  | ({ readonly kind: 'begin-auxiliary-unload-stage'; readonly attemptId: number } & SlotIdentity)
  | ({
      readonly kind: 'destroy-auxiliary-preserving-topology'
      readonly forceDestroy: boolean
    } & SlotIdentity)
  | ({
      readonly kind: 'begin-redock-adoption'
      readonly surfaceKind: DetachedSurfaceKind
      readonly requestId: number
    } & SlotIdentity)
  | ({ readonly kind: 'fallback-stage-auxiliary-deck'; readonly requestId: number } & SlotIdentity)
  | ({ readonly kind: 'clear-detached-window-slot' | 'dock-primary-surface' } & SurfaceIdentity)
  | { readonly kind: 'write-empty-deck-tombstone'; readonly slotKey: WindowSlotKey }
  | ({
      readonly kind: 'close-auxiliary-after-redock'
      readonly forceDestroy: boolean
    } & SlotIdentity)

export type AuxiliaryCloseTimerDirective =
  | {
      readonly kind: 'arm-stage-timer'
      readonly slotKey: WindowSlotKey
      readonly attemptId: number
      readonly delayMs: number
    }
  | {
      readonly kind: 'arm-redock-timer'
      readonly slotKey: WindowSlotKey
      readonly requestId: number
      readonly delayMs: number
    }
  | { readonly kind: 'cancel-stage-timer'; readonly slotKey: WindowSlotKey }
  | { readonly kind: 'cancel-redock-timer'; readonly slotKey: WindowSlotKey }

export type AuxiliaryCloseTransition = {
  readonly nextState: AuxiliaryCloseMachineState
  readonly effects: readonly AuxiliaryCloseEffect[]
  readonly timers: readonly AuxiliaryCloseTimerDirective[]
  readonly preventNativeClose: boolean
}

export const createInitialAuxiliaryCloseState = (): AuxiliaryCloseMachineState => ({
  primaryClosePhase: 'idle',
  nextStageAttemptId: 1,
  nextRedockRequestId: 1,
  slots: {}
})

export const toPreservingTopologyMode = (
  attemptId: number,
  preemptedRedockRequestId?: number
): AuxiliarySlotCloseMode => ({
  kind: 'closing-preserving-topology',
  attemptId,
  ...(preemptedRedockRequestId !== undefined ? { preemptedRedockRequestId } : {})
})

export const isTerminalCloseMode = (m: AuxiliarySlotCloseMode): boolean =>
  m.kind === 'closing-after-redock' || m.kind === 'closing-preserving-topology'

export const noopCloseTransition = (
  nextState: AuxiliaryCloseMachineState,
  preventNativeClose = false
): AuxiliaryCloseTransition => ({ nextState, effects: [], timers: [], preventNativeClose })

export const withAuxiliarySlotMode = (
  s: AuxiliaryCloseMachineState,
  e: AuxiliarySlotCloseEntry,
  mode: AuxiliarySlotCloseMode
): AuxiliaryCloseMachineState => ({
  ...s,
  slots: { ...s.slots, [e.slotKey]: { ...e, mode } }
})

export const cancelAuxiliarySlotTimers = (
  slotKey: WindowSlotKey
): AuxiliaryCloseTimerDirective[] => [
  { kind: 'cancel-stage-timer', slotKey },
  { kind: 'cancel-redock-timer', slotKey }
]

export function enterPrimaryVetoHold(state: AuxiliaryCloseMachineState, onlySlot?: WindowSlotKey) {
  let nextStageAttemptId = state.nextStageAttemptId
  const slots: Record<string, AuxiliarySlotCloseEntry> = { ...state.slots }
  const effects: AuxiliaryCloseEffect[] = []
  const timers: AuxiliaryCloseTimerDirective[] = []
  for (const e of Object.values(state.slots)) {
    if (
      (onlySlot && e.slotKey !== onlySlot) ||
      e.mode.kind === 'held-for-primary-veto' ||
      isTerminalCloseMode(e.mode)
    ) {
      continue
    }
    const preemptedRedockRequestId =
      e.mode.kind === 'redocking'
        ? e.mode.requestId
        : e.mode.kind === 'live'
          ? e.mode.preemptedRedockRequestId
          : undefined
    if (e.mode.kind === 'redocking') {
      timers.push({ kind: 'cancel-redock-timer', slotKey: e.slotKey })
    } else {
      effects.push(auxiliaryCloseEffects.hold(e))
    }
    const attemptId = nextStageAttemptId++
    slots[e.slotKey] = {
      ...e,
      mode: {
        kind: 'held-for-primary-veto',
        attemptId,
        stageState: 'staging',
        ...(preemptedRedockRequestId !== undefined ? { preemptedRedockRequestId } : {})
      }
    }
    effects.push(auxiliaryCloseEffects.stage(e, attemptId))
    timers.push({
      kind: 'arm-stage-timer',
      slotKey: e.slotKey,
      attemptId,
      delayMs: AUXILIARY_QUIT_STAGE_TIMEOUT_MS
    })
  }
  const primaryClosePhase =
    state.primaryClosePhase === 'idle' ? 'pending-confirmation' : state.primaryClosePhase
  return { nextState: { ...state, primaryClosePhase, nextStageAttemptId, slots }, effects, timers }
}

export function releasePrimaryVetoHold(
  state: AuxiliaryCloseMachineState
): AuxiliaryCloseTransition {
  const slots: Record<string, AuxiliarySlotCloseEntry> = { ...state.slots }
  const effects: AuxiliaryCloseEffect[] = []
  const timers: AuxiliaryCloseTimerDirective[] = []
  for (const e of Object.values(state.slots)) {
    if (e.mode.kind === 'held-for-primary-veto') {
      slots[e.slotKey] = {
        ...e,
        mode:
          e.mode.preemptedRedockRequestId !== undefined
            ? { kind: 'live', preemptedRedockRequestId: e.mode.preemptedRedockRequestId }
            : { kind: 'live' }
      }
      timers.push({ kind: 'cancel-stage-timer', slotKey: e.slotKey })
      effects.push(auxiliaryCloseEffects.release(e))
    }
  }
  return {
    nextState: { ...state, primaryClosePhase: 'idle', slots },
    effects,
    timers,
    preventNativeClose: false
  }
}

const slot = (e: AuxiliarySlotCloseEntry): SlotIdentity => ({
  slotKey: e.slotKey,
  windowId: e.windowId
})
const surf = (e: AuxiliarySlotCloseEntry): SurfaceIdentity => ({
  slotKey: e.slotKey,
  surfaceKind: e.surfaceKind
})

export const auxiliaryCloseEffects = {
  hold: (e: AuxiliarySlotCloseEntry): AuxiliaryCloseEffect => ({
    kind: 'hold-auxiliary-close',
    ...slot(e)
  }),
  stage: (e: AuxiliarySlotCloseEntry, attemptId: number): AuxiliaryCloseEffect => ({
    kind: 'begin-auxiliary-unload-stage',
    ...slot(e),
    attemptId
  }),
  release: (e: AuxiliarySlotCloseEntry): AuxiliaryCloseEffect => ({
    kind: 'release-auxiliary-close-hold',
    ...slot(e)
  }),
  destroy: (e: AuxiliarySlotCloseEntry, forceDestroy: boolean): AuxiliaryCloseEffect => ({
    kind: 'destroy-auxiliary-preserving-topology',
    ...slot(e),
    forceDestroy
  }),
  redock: (e: AuxiliarySlotCloseEntry, requestId: number): AuxiliaryCloseEffect => ({
    kind: 'begin-redock-adoption',
    ...slot(e),
    surfaceKind: e.surfaceKind,
    requestId
  }),
  fallbackStage: (e: AuxiliarySlotCloseEntry, requestId: number): AuxiliaryCloseEffect => ({
    kind: 'fallback-stage-auxiliary-deck',
    ...slot(e),
    requestId
  }),
  clearSlot: (e: AuxiliarySlotCloseEntry): AuxiliaryCloseEffect => ({
    kind: 'clear-detached-window-slot',
    ...surf(e)
  }),
  tombstone: (slotKey: WindowSlotKey): AuxiliaryCloseEffect => ({
    kind: 'write-empty-deck-tombstone',
    slotKey
  }),
  dock: (e: AuxiliarySlotCloseEntry): AuxiliaryCloseEffect => ({
    kind: 'dock-primary-surface',
    ...surf(e)
  }),
  closeRedocked: (e: AuxiliarySlotCloseEntry, forceDestroy: boolean): AuxiliaryCloseEffect => ({
    kind: 'close-auxiliary-after-redock',
    ...slot(e),
    forceDestroy
  }),
  tray: (e: AuxiliarySlotCloseEntry, hiding: boolean): AuxiliaryCloseEffect => ({
    kind: hiding ? 'hide-auxiliary-for-tray' : 'reveal-auxiliary-from-tray-inactive',
    ...slot(e)
  })
}
