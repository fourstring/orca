import type { BrowserWindow, WebContents } from 'electron'
import { afterEach, describe, expect, it } from 'vitest'
import { windowRegistry } from '../../window/registry/managed-window-registry'
import {
  createTestManagedWindow,
  registerTestPrimaryWindow,
  type TestManagedWindow
} from '../../window/registry/testing/test-managed-window'
import {
  createPluginViewWindowRouter,
  filterPluginFrameGuestsForHost
} from './plugin-view-desktop-binding'

function asBrowserWindow(window: TestManagedWindow): BrowserWindow {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: TestManagedWindow satisfies the BrowserWindow surface read by ManagedWindowRegistry and plugin view routing.
  return window as unknown as BrowserWindow
}

function asWebContents(contents: TestManagedWindow['webContents']): WebContents {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: TestManagedWebContents satisfies the WebContents identity/isDestroyed surface read by plugin view routing.
  return contents as unknown as WebContents
}

function makeFakeGuest(options: {
  id: number
  hostWebContents?: WebContents | null
  destroyed?: boolean
}): WebContents {
  const guest = {
    id: options.id,
    hostWebContents: options.hostWebContents ?? null,
    isDestroyed: () => options.destroyed === true
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: filterPluginFrameGuestsForHost only inspects isDestroyed() and hostWebContents.
  return guest as unknown as WebContents
}

describe('createPluginViewWindowRouter', () => {
  const cleanups: (() => void)[] = []

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) {
      cleanup()
    }
  })

  function setupPrimaryAndAuxiliary(): {
    primary: TestManagedWindow
    auxiliary: TestManagedWindow
    router: ReturnType<typeof createPluginViewWindowRouter>
  } {
    const primaryReg = registerTestPrimaryWindow({ browserWindowId: 101, webContentsId: 201 })
    cleanups.push(primaryReg.unregister)
    const auxiliary = createTestManagedWindow({
      browserWindowId: 102,
      webContentsId: 202,
      frameToken: 'frame-aux-right-sidebar'
    })
    const unregisterAux = windowRegistry.registerWindow({
      windowId: 'win_aux_right_sidebar',
      role: 'auxiliary-workbench',
      slotKey: 'right-sidebar',
      surfaceKind: 'right-sidebar',
      window: asBrowserWindow(auxiliary)
    })
    cleanups.push(unregisterAux)
    const router = createPluginViewWindowRouter(() => asBrowserWindow(primaryReg.window))
    return { primary: primaryReg.window, auxiliary, router }
  }

  it('returns null for end-capture when the captured auxiliary window closed without falling back to primary', () => {
    const { primary, auxiliary, router } = setupPrimaryAndAuxiliary()

    expect(
      router.resolveTargetWindow({
        kind: 'open-panel',
        pluginKey: 'acme.demo',
        panelId: 'main',
        capture: { captureId: 'cap-aux-scoped', guestRevision: null, timeoutMs: 5_000 }
      })
    ).toBe(auxiliary)

    // Close the captured auxiliary window and start a separate capture on primary.
    auxiliary.destroyed = true
    auxiliary.webContents.destroyed = true
    auxiliary.emitWindowEvent('closed')

    expect(
      router.resolveTargetWindow({
        kind: 'capture-chrome',
        region: 'status-bar',
        captureId: 'cap-primary-live'
      })
    ).toBe(primary)

    // Stale scoped end-capture for the closed auxiliary window must drop as null, not hit primary.
    expect(
      router.resolveTargetWindow({ kind: 'end-capture', captureId: 'cap-aux-scoped' })
    ).toBeNull()

    // Explicit originatingSender that is now destroyed must also return null, not hit primary.
    expect(
      router.resolveTargetWindow(
        { kind: 'end-capture', captureId: 'cap-explicit-dead' },
        asWebContents(auxiliary.webContents)
      )
    ).toBeNull()

    // Primary's own live capture still resolves back to primary.
    expect(router.resolveTargetWindow({ kind: 'end-capture', captureId: 'cap-primary-live' })).toBe(
      primary
    )
  })

  it('tracks unscoped open-panel and capture-chrome owners for end-capture and drops if closed', () => {
    const { primary, auxiliary, router } = setupPrimaryAndAuxiliary()

    // Unscoped open-panel capture on detached right-sidebar routes unscoped end-capture to auxiliary.
    expect(
      router.resolveTargetWindow({
        kind: 'open-panel',
        pluginKey: 'acme.demo',
        panelId: 'main',
        capture: { guestRevision: null, timeoutMs: 5_000 }
      })
    ).toBe(auxiliary)
    expect(router.resolveTargetWindow({ kind: 'end-capture' })).toBe(auxiliary)

    // With no active tracked owner remaining, end-capture falls back to primary.
    expect(router.resolveTargetWindow({ kind: 'end-capture' })).toBe(primary)

    // Unscoped open-panel capture whose auxiliary window closes returns null on end-capture.
    expect(
      router.resolveTargetWindow({
        kind: 'open-panel',
        pluginKey: 'acme.demo',
        panelId: 'main',
        capture: { guestRevision: null, timeoutMs: 5_000 }
      })
    ).toBe(auxiliary)
    auxiliary.destroyed = true
    auxiliary.webContents.destroyed = true
    auxiliary.emitWindowEvent('closed')
    expect(router.resolveTargetWindow({ kind: 'end-capture' })).toBeNull()

    // Unscoped capture-chrome updates the unscoped owner to primary, then drops if primary closes.
    expect(router.resolveTargetWindow({ kind: 'capture-chrome', region: 'status-bar' })).toBe(
      primary
    )
    primary.destroyed = true
    primary.webContents.destroyed = true
    primary.emitWindowEvent('closed')
    expect(router.resolveTargetWindow({ kind: 'end-capture' })).toBeNull()
  })

  it('filters plugin frame guests to the target host window webContents', () => {
    const { primary, auxiliary } = setupPrimaryAndAuxiliary()
    const primaryContents = asWebContents(primary.webContents)
    const auxContents = asWebContents(auxiliary.webContents)

    const primaryGuest = makeFakeGuest({ id: 1, hostWebContents: primaryContents })
    const auxGuest = makeFakeGuest({ id: 2, hostWebContents: auxContents })
    const destroyedAuxGuest = makeFakeGuest({
      id: 3,
      hostWebContents: auxContents,
      destroyed: true
    })

    expect(
      filterPluginFrameGuestsForHost([primaryGuest, auxGuest, destroyedAuxGuest], auxContents)
    ).toEqual([auxGuest])
    expect(
      filterPluginFrameGuestsForHost([primaryGuest, auxGuest, destroyedAuxGuest], primaryContents)
    ).toEqual([primaryGuest])
    expect(filterPluginFrameGuestsForHost([primaryGuest, auxGuest], null)).toEqual([])
  })
})
