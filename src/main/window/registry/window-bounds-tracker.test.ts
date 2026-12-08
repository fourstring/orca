import { EventEmitter } from 'node:events'
import type { BrowserWindow } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PersistedUIState } from '../../../shared/orca-profiles/persisted-ui-state-types'
import type { WindowBoundsRect } from '../../../shared/multi-window/window-descriptor-types'
import type { NativeSettingsProjection } from '../../core-desktop/native-settings-projection'

const electronState = vi.hoisted(() => {
  const createChannelRegistry = () => {
    const map = new Map<string, Set<(...args: unknown[]) => void>>()
    return {
      on: (event: string, listener: (...args: unknown[]) => void) => {
        let bucket = map.get(event)
        if (!bucket) {
          bucket = new Set()
          map.set(event, bucket)
        }
        bucket.add(listener)
      },
      removeListener: (event: string, listener: (...args: unknown[]) => void) => {
        map.get(event)?.delete(listener)
      },
      emit: (event: string, ...args: unknown[]) => {
        for (const listener of Array.from(map.get(event) ?? [])) {
          listener(...args)
        }
      }
    }
  }
  const screenEmitter = createChannelRegistry()
  const appEmitter = createChannelRegistry()
  let displays = [
    { workArea: { x: 0, y: 0, width: 1280, height: 720 } },
    { workArea: { x: 1280, y: 0, width: 2560, height: 1440 } }
  ]
  return {
    screenEmitter,
    appEmitter,
    getDisplays: () => displays,
    setDisplays: (next: typeof displays) => {
      displays = next
    },
    reset: () => {
      displays = [
        { workArea: { x: 0, y: 0, width: 1280, height: 720 } },
        { workArea: { x: 1280, y: 0, width: 2560, height: 1440 } }
      ]
    }
  }
})

vi.mock('electron', () => ({
  app: {
    on: (event: string, listener: (...args: unknown[]) => void) =>
      electronState.appEmitter.on(event, listener),
    removeListener: (event: string, listener: (...args: unknown[]) => void) =>
      electronState.appEmitter.removeListener(event, listener)
  },
  screen: {
    getAllDisplays: () => electronState.getDisplays(),
    getPrimaryDisplay: () => electronState.getDisplays()[0],
    getDisplayMatching: (bounds: WindowBoundsRect) => {
      const list = electronState.getDisplays()
      return (
        list.find(
          (display) =>
            bounds.x >= display.workArea.x &&
            bounds.x < display.workArea.x + display.workArea.width &&
            bounds.y >= display.workArea.y &&
            bounds.y < display.workArea.y + display.workArea.height
        ) ?? list[0]
      )
    },
    on: (event: string, listener: (...args: unknown[]) => void) =>
      electronState.screenEmitter.on(event, listener),
    removeListener: (event: string, listener: (...args: unknown[]) => void) =>
      electronState.screenEmitter.removeListener(event, listener)
  }
}))

import { resolveFreshRightSidebarWindowBounds } from './auxiliary-fresh-detach-bounds'
import {
  requestAuxiliaryContentWidth,
  resolveAuxiliaryWindowBounds,
  trackAuxiliaryWindowBounds
} from './window-bounds-tracker'

type FakeBoundsWindow = {
  bounds: WindowBoundsRect
  minimized: boolean
  maximized: boolean
  fullScreen: boolean
  destroyed: boolean
  emitter: EventEmitter
  browserWindow: BrowserWindow
}

function createFakeBoundsWindow(initialBounds: WindowBoundsRect): FakeBoundsWindow {
  const emitter = new EventEmitter()
  const state: FakeBoundsWindow = {
    bounds: { ...initialBounds },
    minimized: false,
    maximized: false,
    fullScreen: false,
    destroyed: false,
    emitter,
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test double implements every BrowserWindow bounds/event member read by window-bounds-tracker.
    browserWindow: {} as BrowserWindow
  }
  const win = {
    isDestroyed: () => state.destroyed,
    isMinimized: () => state.minimized,
    isMaximized: () => state.maximized,
    isFullScreen: () => state.fullScreen,
    getBounds: () => ({ ...state.bounds }),
    setBounds: (next: WindowBoundsRect) => {
      state.bounds = { ...next }
    },
    setSize: (width: number, height: number) => {
      state.bounds = { ...state.bounds, width, height }
    },
    on: (event: string, listener: (...args: unknown[]) => void) => emitter.on(event, listener),
    removeListener: (event: string, listener: (...args: unknown[]) => void) =>
      emitter.removeListener(event, listener)
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test double satisfies the BrowserWindow subset used by window-bounds-tracker.
  state.browserWindow = win as unknown as BrowserWindow
  return state
}

function createProjection(initialUI: Partial<PersistedUIState>): {
  projection: NativeSettingsProjection
  getUI: () => Partial<PersistedUIState>
} {
  let ui: Partial<PersistedUIState> = { ...initialUI }
  const projection: NativeSettingsProjection = {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: bounds tracker only reads/writes UI state through NativeSettingsProjection.
    getSettings: () => ({}) as never,
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: bounds tracker reads only auxiliaryWindows on PersistedUIState.
    getUI: () => ui as PersistedUIState,
    onSettingsChanged: () => () => {},
    onUIChanged: () => () => {},
    requestCoreWrite: async (request) => {
      if (request.kind === 'ui') {
        ui = { ...ui, ...request.updates }
      }
    }
  }
  return { projection, getUI: () => ui }
}

afterEach(() => {
  electronState.reset()
  vi.useRealTimers()
})

describe('WindowBoundsTracker cross-platform geometry invariants', () => {
  it('preserves maximized state and ignores Win32 iconic minimized bounds during persistence and width expansion', () => {
    vi.useFakeTimers()
    const savedBounds = { x: 120, y: 80, width: 900, height: 640 }
    const { projection, getUI } = createProjection({
      auxiliaryWindows: {
        'right-sidebar': {
          rightSidebarTab: 'source-control',
          windowBounds: savedBounds,
          windowMaximized: true
        }
      }
    })
    const fakeWin = createFakeBoundsWindow(savedBounds)
    const tracker = trackAuxiliaryWindowBounds({
      slotKey: 'right-sidebar',
      window: fakeWin.browserWindow,
      nativeSettings: projection,
      env: {}
    })

    // Simulate Win32 minimizing a maximized window: iconic bounds (-32000, -32000, 160, 28), IsZoomed=false.
    fakeWin.minimized = true
    fakeWin.maximized = false
    fakeWin.bounds = { x: -32000, y: -32000, width: 160, height: 28 }
    fakeWin.emitter.emit('unmaximize')
    fakeWin.emitter.emit('move')
    fakeWin.emitter.emit('resize')
    vi.advanceTimersByTime(600)

    expect(getUI().auxiliaryWindows?.['right-sidebar']).toEqual({
      rightSidebarTab: 'source-control',
      windowBounds: { x: 120, y: 80, width: 900, height: 640 },
      windowMaximized: true
    })

    requestAuxiliaryContentWidth(fakeWin.browserWindow, 1240, {})
    expect(fakeWin.bounds).toEqual({ x: -32000, y: -32000, width: 160, height: 28 })

    tracker.dispose()
  })

  it('rounds float saved bounds and clamps preferredBounds against the matching secondary display', () => {
    const { projection } = createProjection({
      auxiliaryWindows: {
        'right-sidebar': {
          windowBounds: { x: 100.4, y: 200.6, width: 640.4, height: 680.8 },
          windowMaximized: false
        }
      }
    })

    expect(
      resolveAuxiliaryWindowBounds({
        slotKey: 'right-sidebar',
        nativeSettings: projection,
        env: {}
      })
    ).toEqual({
      x: 100,
      y: 201,
      width: 640,
      height: 681,
      maximized: false
    })

    // Secondary monitor (2560x1440) is larger than primary (1280x720); preferredBounds must clamp to secondary.
    expect(
      resolveAuxiliaryWindowBounds({
        slotKey: 'tab-group:secondary',
        nativeSettings: projection,
        preferredBounds: { x: 1400, y: 120, width: 1800, height: 1200 },
        env: {}
      })
    ).toEqual({
      x: 1400,
      y: 120,
      width: 1800,
      height: 1200,
      maximized: false
    })

    // Off-screen preferredBounds drops off-screen coordinates and falls back to primary workArea.
    expect(
      resolveAuxiliaryWindowBounds({
        slotKey: 'tab-group:offscreen',
        nativeSettings: projection,
        preferredBounds: { x: 9000, y: 9000, width: 1800, height: 1200 },
        env: {}
      })
    ).toEqual({
      width: 1280,
      height: 720,
      maximized: false
    })
  })

  it('handles Wayland (0,0) size-only bounds and uses per-entry env on display removal', () => {
    const previousWayland = process.env.WAYLAND_DISPLAY
    process.env.WAYLAND_DISPLAY = 'wayland-0'
    try {
      const { projection } = createProjection({
        auxiliaryWindows: {
          'right-sidebar': {
            windowBounds: { x: 0, y: 0, width: 520, height: 660 },
            windowMaximized: false
          }
        }
      })

      expect(
        resolveAuxiliaryWindowBounds({
          slotKey: 'right-sidebar',
          nativeSettings: projection,
          env: { WAYLAND_DISPLAY: 'wayland-0' }
        })
      ).toEqual({
        width: 520,
        height: 660,
        maximized: false
      })

      const waylandWin = createFakeBoundsWindow({ x: 0, y: 0, width: 400, height: 600 })
      requestAuxiliaryContentWidth(waylandWin.browserWindow, 1400, { WAYLAND_DISPLAY: 'wayland-0' })
      expect(waylandWin.bounds).toEqual({ x: 0, y: 0, width: 1280, height: 600 })

      // Non-Wayland tracked entry (env: {}) still relocates on display-removed despite global WAYLAND_DISPLAY.
      const x11Win = createFakeBoundsWindow({ x: 1800, y: 100, width: 500, height: 600 })
      const tracker = trackAuxiliaryWindowBounds({
        slotKey: 'right-sidebar',
        window: x11Win.browserWindow,
        nativeSettings: projection,
        env: {}
      })
      electronState.setDisplays([{ workArea: { x: 0, y: 0, width: 1280, height: 720 } }])
      electronState.screenEmitter.emit('display-removed')
      expect(x11Win.bounds).toEqual({ x: 780, y: 100, width: 500, height: 600 })
      tracker.dispose()
    } finally {
      if (previousWayland === undefined) {
        delete process.env.WAYLAND_DISPLAY
      } else {
        process.env.WAYLAND_DISPLAY = previousWayland
      }
    }
  })

  it('scales fresh right-sidebar detach bounds to the primary window display and handles iconic/Wayland fallbacks', () => {
    const primaryOn1280 = createFakeBoundsWindow({ x: 40, y: 20, width: 1100, height: 680 })
    expect(
      resolveFreshRightSidebarWindowBounds({ primaryWindow: primaryOn1280.browserWindow, env: {} })
    ).toEqual({
      x: 800,
      y: 20,
      width: 340,
      height: 680,
      maximized: false
    })

    // Primary window on secondary 2560x1440 monitor gets clamped max compact width (520) on that monitor.
    const primaryOn2560 = createFakeBoundsWindow({ x: 1400, y: 60, width: 1600, height: 1000 })
    expect(
      resolveFreshRightSidebarWindowBounds({ primaryWindow: primaryOn2560.browserWindow, env: {} })
    ).toEqual({
      x: 2480,
      y: 60,
      width: 520,
      height: 1000,
      maximized: false
    })

    // 1920px display yields proportional 24% width (461).
    electronState.setDisplays([{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }])
    const primaryOn1920 = createFakeBoundsWindow({ x: 0, y: 0, width: 1920, height: 1040 })
    expect(
      resolveFreshRightSidebarWindowBounds({ primaryWindow: primaryOn1920.browserWindow, env: {} })
    ).toEqual({
      x: 1459,
      y: 0,
      width: 461,
      height: 1040,
      maximized: false
    })

    // Win32 minimized iconic primary window falls back to display work area without negative coordinates.
    primaryOn1920.minimized = true
    primaryOn1920.bounds = { x: -32000, y: -32000, width: 160, height: 28 }
    expect(
      resolveFreshRightSidebarWindowBounds({ primaryWindow: primaryOn1920.browserWindow, env: {} })
    ).toEqual({
      x: 1459,
      y: 0,
      width: 461,
      height: 800,
      maximized: false
    })

    // Wayland omits global x/y coordinates while keeping display-scaled compact size.
    primaryOn1920.minimized = false
    primaryOn1920.bounds = { x: 0, y: 0, width: 1920, height: 960 }
    expect(
      resolveFreshRightSidebarWindowBounds({
        primaryWindow: primaryOn1920.browserWindow,
        env: { WAYLAND_DISPLAY: 'wayland-0' }
      })
    ).toEqual({
      width: 461,
      height: 960,
      maximized: false
    })
  })
})
