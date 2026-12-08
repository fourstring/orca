import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createAuxiliaryCloseCoordinator,
  createAuxiliaryCloseStateMachine,
  type AuxiliaryCloseEffect
} from './auxiliary-close-coordinator'

describe('auxiliary close & two-phase re-dock state machine', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  const setupRegisteredMachine = () => {
    const effects: AuxiliaryCloseEffect[] = []
    const machine = createAuxiliaryCloseStateMachine({
      onEffects: (batch) => effects.push(...batch)
    })
    machine.dispatch({
      type: 'register-auxiliary-window',
      slotKey: 'right-sidebar',
      windowId: 'win_aux_1',
      surfaceKind: 'right-sidebar'
    })
    return { effects, machine }
  }

  it('holds auxiliary close with concurrent 2.5s staging on global quit and releases hold with zero destroy effects on quit-aborted', () => {
    const { effects, machine } = setupRegisteredMachine()

    machine.dispatch({ type: 'global-quit-started' })
    const nativeCloseDuringHold = machine.dispatch({
      type: 'auxiliary-native-close',
      slotKey: 'right-sidebar',
      isAppQuitting: true
    })
    expect(nativeCloseDuringHold.preventNativeClose).toBe(true)
    expect(effects).toEqual([
      {
        kind: 'hold-auxiliary-close',
        slotKey: 'right-sidebar',
        windowId: 'win_aux_1'
      },
      {
        kind: 'begin-auxiliary-unload-stage',
        slotKey: 'right-sidebar',
        windowId: 'win_aux_1',
        attemptId: 1
      }
    ])

    // Even if the 2,500ms auxiliary stage timer expires while primary confirmation is still open,
    // zero destroy effects may fire before primary resolves.
    vi.advanceTimersByTime(2_500)
    expect(effects).toHaveLength(2)

    machine.dispatch({ type: 'quit-aborted' })
    expect(effects).toEqual([
      {
        kind: 'hold-auxiliary-close',
        slotKey: 'right-sidebar',
        windowId: 'win_aux_1'
      },
      {
        kind: 'begin-auxiliary-unload-stage',
        slotKey: 'right-sidebar',
        windowId: 'win_aux_1',
        attemptId: 1
      },
      {
        kind: 'release-auxiliary-close-hold',
        slotKey: 'right-sidebar',
        windowId: 'win_aux_1'
      }
    ])
    expect(machine.getState().primaryClosePhase).toBe('idle')
    expect(machine.getState().slots['right-sidebar']?.mode).toEqual({ kind: 'live' })
    machine.dispose()
  })

  it('immediately transitions held auxiliary windows to topology-preserving destroy on primary-bypass-gone without deadlocking or wiping topology', () => {
    const { effects, machine } = setupRegisteredMachine()
    machine.dispatch({ type: 'primary-close-requested', isQuitting: false })
    effects.length = 0

    machine.dispatch({ type: 'primary-bypass-gone' })
    expect(effects).toEqual([
      {
        kind: 'destroy-auxiliary-preserving-topology',
        slotKey: 'right-sidebar',
        windowId: 'win_aux_1',
        forceDestroy: true
      }
    ])

    const postBypassNativeClose = machine.dispatch({
      type: 'auxiliary-native-close',
      slotKey: 'right-sidebar',
      isAppQuitting: false
    })
    expect(postBypassNativeClose.preventNativeClose).toBe(false)

    // Cancelled 2,500ms stage timer must emit zero late effects.
    vi.advanceTimersByTime(2_500)
    expect(effects).toEqual([
      {
        kind: 'destroy-auxiliary-preserving-topology',
        slotKey: 'right-sidebar',
        windowId: 'win_aux_1',
        forceDestroy: true
      }
    ])
    machine.dispose()
  })

  it('falls back after 3,000ms standalone re-dock timeout by preserving staged deck, clearing detachedWindows[slot], and emitting zero {} tombstone writes', () => {
    const { effects, machine } = setupRegisteredMachine()

    const initialClose = machine.dispatch({
      type: 'auxiliary-native-close',
      slotKey: 'right-sidebar',
      isAppQuitting: false
    })
    expect(initialClose.preventNativeClose).toBe(true)
    expect(effects).toEqual([
      {
        kind: 'hold-auxiliary-close',
        slotKey: 'right-sidebar',
        windowId: 'win_aux_1'
      },
      {
        kind: 'begin-redock-adoption',
        slotKey: 'right-sidebar',
        windowId: 'win_aux_1',
        surfaceKind: 'right-sidebar',
        requestId: 1
      }
    ])

    vi.advanceTimersByTime(2_999)
    expect(effects).toHaveLength(2)

    vi.advanceTimersByTime(1)
    expect(effects).toEqual([
      {
        kind: 'hold-auxiliary-close',
        slotKey: 'right-sidebar',
        windowId: 'win_aux_1'
      },
      {
        kind: 'begin-redock-adoption',
        slotKey: 'right-sidebar',
        windowId: 'win_aux_1',
        surfaceKind: 'right-sidebar',
        requestId: 1
      },
      {
        kind: 'fallback-stage-auxiliary-deck',
        slotKey: 'right-sidebar',
        windowId: 'win_aux_1',
        requestId: 1
      },
      {
        kind: 'clear-detached-window-slot',
        slotKey: 'right-sidebar',
        surfaceKind: 'right-sidebar'
      },
      {
        kind: 'dock-primary-surface',
        slotKey: 'right-sidebar',
        surfaceKind: 'right-sidebar'
      },
      {
        kind: 'close-auxiliary-after-redock',
        slotKey: 'right-sidebar',
        windowId: 'win_aux_1',
        forceDestroy: false
      }
    ])
    expect(effects.some((effect) => effect.kind === 'write-empty-deck-tombstone')).toBe(false)
    machine.dispose()
  })

  it('writes {} tombstone, clears detachedWindows[slot], docks primary surface, and permits auxiliary window close when standalone re-dock succeeds', () => {
    const { effects, machine } = setupRegisteredMachine()

    machine.dispatch({
      type: 'redock-requested',
      slotKey: 'right-sidebar',
      isAppQuitting: false
    })
    effects.length = 0

    machine.dispatch({
      type: 'redock-adopt-succeeded',
      slotKey: 'right-sidebar',
      requestId: 1
    })
    expect(effects).toEqual([
      {
        kind: 'write-empty-deck-tombstone',
        slotKey: 'right-sidebar'
      },
      {
        kind: 'clear-detached-window-slot',
        slotKey: 'right-sidebar',
        surfaceKind: 'right-sidebar'
      },
      {
        kind: 'dock-primary-surface',
        slotKey: 'right-sidebar',
        surfaceKind: 'right-sidebar'
      },
      {
        kind: 'close-auxiliary-after-redock',
        slotKey: 'right-sidebar',
        windowId: 'win_aux_1',
        forceDestroy: false
      }
    ])

    const phaseTwoNativeClose = machine.dispatch({
      type: 'auxiliary-native-close',
      slotKey: 'right-sidebar',
      isAppQuitting: false
    })
    expect(phaseTwoNativeClose.preventNativeClose).toBe(false)

    // Cancelled 3,000ms redock timer must emit zero fallback effects after success.
    vi.advanceTimersByTime(3_000)
    expect(effects).toHaveLength(4)
    machine.dispose()
  })

  it('finalizes durable redock when preempted by global-quit-started and preserves veto hold on non-durable preempted redock', async () => {
    const { effects: durableEffects, machine: durableMachine } = setupRegisteredMachine()
    durableMachine.dispatch({ type: 'redock-requested', slotKey: 'right-sidebar' })
    durableMachine.dispatch({ type: 'global-quit-started' })
    durableMachine.dispatch({
      type: 'auxiliary-stage-confirmed',
      slotKey: 'right-sidebar',
      attemptId: 1
    })
    durableEffects.length = 0

    durableMachine.dispatch({
      type: 'redock-adopt-succeeded',
      slotKey: 'right-sidebar',
      requestId: 1
    })
    expect(durableEffects).toEqual([
      { kind: 'write-empty-deck-tombstone', slotKey: 'right-sidebar' },
      {
        kind: 'clear-detached-window-slot',
        slotKey: 'right-sidebar',
        surfaceKind: 'right-sidebar'
      },
      { kind: 'dock-primary-surface', slotKey: 'right-sidebar', surfaceKind: 'right-sidebar' },
      {
        kind: 'close-auxiliary-after-redock',
        slotKey: 'right-sidebar',
        windowId: 'win_aux_1',
        forceDestroy: false
      }
    ])
    expect(durableMachine.getState().slots['right-sidebar']?.mode).toEqual({
      kind: 'closing-after-redock',
      durable: true
    })
    durableMachine.dispatch({ type: 'primary-close-confirmed' })
    expect(durableEffects).toHaveLength(4)
    durableMachine.dispose()

    const { effects: failedEffects, machine: failedMachine } = setupRegisteredMachine()
    failedMachine.dispatch({ type: 'redock-requested', slotKey: 'right-sidebar' })
    failedMachine.dispatch({ type: 'global-quit-started' })
    failedEffects.length = 0

    failedMachine.dispatch({ type: 'redock-adopt-failed', slotKey: 'right-sidebar', requestId: 1 })
    expect(failedEffects).toEqual([])
    expect(failedMachine.getState().slots['right-sidebar']?.mode).toEqual({
      kind: 'held-for-primary-veto',
      attemptId: 1,
      stageState: 'staging'
    })

    failedMachine.dispatch({ type: 'quit-aborted' })
    expect(failedEffects).toEqual([
      { kind: 'release-auxiliary-close-hold', slotKey: 'right-sidebar', windowId: 'win_aux_1' }
    ])
    expect(failedMachine.getState().slots['right-sidebar']?.mode).toEqual({ kind: 'live' })
    failedMachine.dispose()

    const noop = () => {}
    const coordinator = createAuxiliaryCloseCoordinator({ emitToWindow: noop })
    const untrack = coordinator.trackAuxiliaryWindow({
      windowId: 'win_aux_1',
      slotKey: 'right-sidebar',
      surfaceKind: 'right-sidebar',
      window: {
        isDestroyed: () => false,
        close: noop,
        destroy: noop,
        hide: noop,
        showInactive: noop,
        on: () => undefined,
        once: () => undefined,
        webContents: { isDestroyed: () => false }
      },
      freezeBounds: noop,
      suspendCloseTeardown: noop,
      resumeAfterAbortedClose: noop
    })
    const waiter = coordinator.requestRedock('right-sidebar')
    coordinator.dispatch({ type: 'global-quit-started' })
    expect(coordinator.completeRedockAdoption('right-sidebar', 1, false)).toEqual({
      accepted: false
    })
    await expect(waiter).resolves.toEqual({ ok: false, reason: 'redock_preempted' })
    coordinator.dispatch({ type: 'quit-aborted' })
    const crashWaiter = coordinator.requestRedock('right-sidebar')
    untrack()
    await expect(crashWaiter).resolves.toEqual({ ok: false, reason: 'window_closed_before_redock' })
    coordinator.dispose()
  })
})
