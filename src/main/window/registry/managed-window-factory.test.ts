import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { hasHiddenWindowFramePumpArgument } from '../../../shared/app-lifecycle/windows/hidden-window-frame-pump'
import { parseWindowMaterialArgument } from '../../../shared/app-lifecycle/windows/window-material'
import { readBrowserClientHostIdArgument } from '../../../shared/browser/client-hosting/browser-client-host-id-argument'
import { parseWindowBootstrapArguments } from '../../../shared/multi-window/window-descriptor-types'
import { readLayoutOwnerArgument } from '../../../shared/workspace-layout/layout-owner-startup'
import {
  isCoherentDetachedSurfaceSlot,
  normalizeDetachedSurfaceSpec
} from './auxiliary-surface-slot-validation'
import { createReversibleWindowCloseState } from './auxiliary-window-close-state'
import {
  installAuxiliaryRenderProcessGoneRecovery,
  type CrashRecoverableWindowLike
} from './auxiliary-window-crash-recovery'
import { buildAuxiliaryWindowAdditionalArguments } from './managed-window-factory'

function createFakeAuxiliaryWindow(): {
  window: CrashRecoverableWindowLike
  windowEvents: EventEmitter
  contentsEvents: EventEmitter
  getReloadCount: () => number
} {
  const windowEvents = new EventEmitter()
  const contentsEvents = new EventEmitter()
  let reloadCount = 0
  const window: CrashRecoverableWindowLike = {
    isDestroyed: () => false,
    on: (event, listener) => windowEvents.on(event, listener),
    once: (event, listener) => windowEvents.once(event, listener),
    removeListener: (event, listener) => windowEvents.removeListener(event, listener),
    webContents: {
      isDestroyed: () => false,
      reload: () => {
        reloadCount += 1
      },
      on: (event, listener) => contentsEvents.on(event, listener),
      removeListener: (event, listener) => contentsEvents.removeListener(event, listener)
    }
  }
  return { window, windowEvents, contentsEvents, getReloadCount: () => reloadCount }
}

function createPreventableEvent(): { defaultPrevented: boolean; preventDefault: () => void } {
  const event = {
    defaultPrevented: false,
    preventDefault: () => {
      event.defaultPrevented = true
    }
  }
  return event
}

afterEach(() => {
  vi.useRealTimers()
})

describe('buildAuxiliaryWindowAdditionalArguments', () => {
  it('emits Windows hidden frame pump, single window layout owner, and round-trip bootstrap args under background launch', () => {
    const args = buildAuxiliaryWindowAdditionalArguments({
      windowId: 'win_aux_right',
      slotKey: 'right-sidebar',
      surfaceKind: 'right-sidebar',
      browserClientHostId: 'host-client-42',
      managedDevice: true,
      windowMaterial: 'blur',
      platform: 'win32',
      env: { ORCA_BACKGROUND_LAUNCH: '1' },
      buildLayoutOwner: 'main',
      extraArguments: ['--orca-layout-owner=main', '--orca-wsl-hosts-serve-only']
    })

    expect(args).toContain('--orca-hidden-window-frame-pump')
    expect(hasHiddenWindowFramePumpArgument(args)).toBe(true)
    expect(readLayoutOwnerArgument(args)).toEqual({ owner: 'window', problem: null })
    expect(args.filter((arg) => arg.startsWith('--orca-layout-owner='))).toEqual([
      '--orca-layout-owner=window'
    ])
    expect(parseWindowBootstrapArguments(args)).toEqual({
      windowId: 'win_aux_right',
      role: 'auxiliary-workbench',
      slotKey: 'right-sidebar',
      surfaceKind: 'right-sidebar'
    })
    expect(readBrowserClientHostIdArgument(args)).toBe('host-client-42')
    expect(args).toContain('--orca-managed-device')
    expect(parseWindowMaterialArgument(args)).toBe('blur')
    expect(args).toContain('--orca-wsl-hosts-serve-only')
  })

  it('omits hidden frame pump on non-background or non-Windows launches while keeping single window layout owner', () => {
    const winForegroundArgs = buildAuxiliaryWindowAdditionalArguments({
      windowId: 'win_aux_fg',
      slotKey: 'right-sidebar',
      surfaceKind: 'right-sidebar',
      browserClientHostId: 'host-client-99',
      managedDevice: false,
      windowMaterial: 'off',
      platform: 'win32',
      env: {},
      buildLayoutOwner: 'main'
    })

    expect(winForegroundArgs).not.toContain('--orca-hidden-window-frame-pump')
    expect(hasHiddenWindowFramePumpArgument(winForegroundArgs)).toBe(false)
    expect(winForegroundArgs).not.toContain('--orca-managed-device')
    expect(winForegroundArgs.some((arg) => arg.startsWith('--orca-window-material='))).toBe(false)
    expect(readLayoutOwnerArgument(winForegroundArgs)).toEqual({ owner: 'window', problem: null })
    expect(winForegroundArgs.filter((arg) => arg.startsWith('--orca-layout-owner='))).toHaveLength(
      1
    )

    const macBackgroundArgs = buildAuxiliaryWindowAdditionalArguments({
      windowId: 'win_aux_mac',
      slotKey: 'right-sidebar',
      surfaceKind: 'right-sidebar',
      browserClientHostId: 'host-client-mac',
      platform: 'darwin',
      env: { ORCA_BACKGROUND_LAUNCH: '1' },
      buildLayoutOwner: 'main'
    })

    expect(macBackgroundArgs).not.toContain('--orca-hidden-window-frame-pump')
    expect(hasHiddenWindowFramePumpArgument(macBackgroundArgs)).toBe(false)
    expect(readLayoutOwnerArgument(macBackgroundArgs)).toEqual({ owner: 'window', problem: null })
    expect(parseWindowBootstrapArguments(macBackgroundArgs)).toEqual({
      windowId: 'win_aux_mac',
      role: 'auxiliary-workbench',
      slotKey: 'right-sidebar',
      surfaceKind: 'right-sidebar'
    })
  })
})

describe('createReversibleWindowCloseState & auxiliary crash recovery', () => {
  it('rolls back windowClosing when a downstream close listener calls preventDefault and keeps crash recovery active', async () => {
    vi.useFakeTimers()
    const { window, windowEvents, contentsEvents, getReloadCount } = createFakeAuxiliaryWindow()
    let vetoedCount = 0
    const closeState = createReversibleWindowCloseState(window, {
      onCloseVetoed: () => {
        vetoedCount += 1
      }
    })
    const recovery = installAuxiliaryRenderProcessGoneRecovery(window, 'right-sidebar', {
      closeState
    })

    // Downstream close interceptor registered AFTER factory listener (mirrors H6 auxiliary-close-coordinator).
    windowEvents.on('close', (event: { preventDefault: () => void }) => {
      event.preventDefault()
    })

    const preventedClose = createPreventableEvent()
    windowEvents.emit('close', preventedClose)
    expect(preventedClose.defaultPrevented).toBe(true)
    expect(closeState.isClosing()).toBe(false)

    await Promise.resolve()
    expect(vetoedCount).toBe(1)
    expect(closeState.isClosing()).toBe(false)

    // Crash recovery must remain operational after a vetoed close.
    contentsEvents.emit('render-process-gone', {}, { reason: 'crashed' })
    vi.advanceTimersByTime(250)
    expect(getReloadCount()).toBe(1)

    // Suspending teardown pauses recovery; resuming after an aborted quit restores live operation.
    closeState.suspendCloseTeardown()
    expect(closeState.isClosing()).toBe(true)
    contentsEvents.emit('render-process-gone', {}, { reason: 'crashed' })
    vi.advanceTimersByTime(1000)
    expect(getReloadCount()).toBe(1)

    closeState.resumeAfterAbortedClose()
    expect(closeState.isClosing()).toBe(false)
    contentsEvents.emit('render-process-gone', {}, { reason: 'crashed' })
    vi.advanceTimersByTime(500)
    expect(getReloadCount()).toBe(2)

    // Un-overridden renderer beforeunload veto rolls back an unprevented close event.
    windowEvents.removeAllListeners('close')
    const closeBeforeUnload = createReversibleWindowCloseState(window)
    windowEvents.emit('close', createPreventableEvent())
    expect(closeBeforeUnload.isClosing()).toBe(true)
    contentsEvents.emit('will-prevent-unload', createPreventableEvent())
    await Promise.resolve()
    expect(closeBeforeUnload.isClosing()).toBe(false)

    // Once `'closed'` fires, closing state locks permanently and cannot be resumed.
    windowEvents.emit('closed')
    closeState.resumeAfterAbortedClose()
    expect(closeState.isClosing()).toBe(true)
    expect(closeState.isPermanentlyClosed()).toBe(true)

    closeBeforeUnload.dispose()
    recovery.dispose()
  })
})

describe('normalizeDetachedSurfaceSpec slotKey-surfaceKind coherence', () => {
  it('accepts coherent slotKey and surfaceKind pairs and rejects mismatched or primary slots', () => {
    expect(isCoherentDetachedSurfaceSlot('right-sidebar', 'right-sidebar')).toBe(true)
    expect(isCoherentDetachedSurfaceSlot('tab-group:review', 'tab-group')).toBe(true)
    expect(isCoherentDetachedSurfaceSlot('plugin-panel:ext:panel', 'plugin-panel')).toBe(true)
    expect(isCoherentDetachedSurfaceSlot('tab-group:review', 'right-sidebar')).toBe(false)
    expect(isCoherentDetachedSurfaceSlot('right-sidebar', 'tab-group')).toBe(false)
    expect(isCoherentDetachedSurfaceSlot('plugin-panel:ext:panel', 'tab-group')).toBe(false)
    expect(isCoherentDetachedSurfaceSlot('primary', 'right-sidebar')).toBe(false)

    expect(
      normalizeDetachedSurfaceSpec({
        slotKey: 'tab-group:review',
        surfaceKind: 'right-sidebar'
      })
    ).toBeNull()
    expect(
      normalizeDetachedSurfaceSpec({
        slotKey: 'right-sidebar',
        surfaceKind: 'right-sidebar',
        initialWorktreeId: 'wt-1',
        preferredBounds: { x: 100.6, y: 50.2, width: 640.4, height: 720.8 }
      })
    ).toEqual({
      slotKey: 'right-sidebar',
      surfaceKind: 'right-sidebar',
      initialWorktreeId: 'wt-1',
      preferredBounds: { x: 101, y: 50, width: 640, height: 721 }
    })
  })
})
