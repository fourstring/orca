import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { BrowserWindow } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'

const electronMock = vi.hoisted(() => {
  const sendListeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const invokeHandlers = new Map<string, (...args: unknown[]) => unknown>()
  let userDataPath = ''
  return {
    onSend: (channel: string, listener: (...args: unknown[]) => void) => {
      let bucket = sendListeners.get(channel)
      if (!bucket) {
        bucket = new Set()
        sendListeners.set(channel, bucket)
      }
      bucket.add(listener)
    },
    offSend: (channel: string, listener: (...args: unknown[]) => void) => {
      sendListeners.get(channel)?.delete(listener)
    },
    clearSend: (channel?: string) => {
      if (channel === undefined) {
        sendListeners.clear()
      } else {
        sendListeners.delete(channel)
      }
    },
    emitSend: (channel: string, ...args: unknown[]) => {
      for (const listener of Array.from(sendListeners.get(channel) ?? [])) {
        listener(...args)
      }
    },
    invokeHandlers,
    getUserDataPath: () => userDataPath,
    setUserDataPath: (nextPath: string) => {
      userDataPath = nextPath
    }
  }
})

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'userData' ? electronMock.getUserDataPath() : ''),
    getVersion: () => '0.0.0'
  },
  BrowserWindow: {
    fromWebContents: () => null
  },
  Menu: {
    getApplicationMenu: () => null
  },
  Notification: class {
    show(): void {}
  },
  ipcMain: {
    on: (channel: string, listener: (...args: unknown[]) => void) => {
      electronMock.onSend(channel, listener)
    },
    removeListener: (channel: string, listener: (...args: unknown[]) => void) => {
      electronMock.offSend(channel, listener)
    },
    removeAllListeners: (channel?: string) => {
      electronMock.clearSend(channel)
    },
    handle: (channel: string, listener: (...args: unknown[]) => unknown) => {
      electronMock.invokeHandlers.set(channel, listener)
    },
    removeHandler: (channel: string) => {
      electronMock.invokeHandlers.delete(channel)
    }
  },
  webContents: {
    fromId: () => null
  }
}))

import { registerWslDriveUncConversionHandlers } from '../../ipc/wsl/wsl-drive-unc-conversion-handlers'
import {
  listWslDriveUncConversions,
  writeWslDriveUncConversion
} from '../../wsl/filesystem/wsl-drive-unc-conversion-journal'
import { installMainWindowCloseLifecycle } from '../main-window/main-window-close-lifecycle'
import {
  createManagedWindowRegistry,
  windowRegistry,
  type FrameTokenRotatedEvent,
  type WindowGoneEvent
} from './managed-window-registry'
import { createTestManagedWindow, type TestManagedWindow } from './testing/test-managed-window'
import {
  createWindowSenderTrustRegistry,
  readFrameToken,
  WINDOW_CAPABILITIES,
  WindowTrustRejectionError
} from './window-sender-trust-registry'

function createFixture() {
  const rejections: string[] = []
  const registry = createManagedWindowRegistry<TestManagedWindow>()
  const trust = createWindowSenderTrustRegistry(registry, {
    logRejection: (message) => rejections.push(message)
  })

  const primary = createTestManagedWindow({
    browserWindowId: 10,
    webContentsId: 100,
    frameToken: 'frame-primary-1'
  })
  const rightSidebarAux = createTestManagedWindow({
    browserWindowId: 20,
    webContentsId: 200,
    frameToken: 'frame-aux-sidebar-1'
  })
  const tabGroupAux = createTestManagedWindow({
    browserWindowId: 30,
    webContentsId: 300,
    frameToken: 'frame-aux-tabgroup-1'
  })

  registry.registerWindow({
    windowId: 'win_primary',
    role: 'primary',
    slotKey: 'primary',
    surfaceKind: null,
    window: primary
  })
  registry.registerWindow({
    windowId: 'win_aux_right_sidebar',
    role: 'auxiliary-workbench',
    slotKey: 'right-sidebar',
    surfaceKind: 'right-sidebar',
    window: rightSidebarAux
  })
  registry.registerWindow({
    windowId: 'win_aux_tab_group_1',
    role: 'auxiliary-workbench',
    slotKey: 'tab-group:1',
    surfaceKind: 'tab-group',
    window: tabGroupAux
  })

  return { registry, trust, rejections, primary, rightSidebarAux, tabGroupAux }
}

afterEach(() => {
  electronMock.clearSend()
  electronMock.invokeHandlers.clear()
  vi.restoreAllMocks()
})

describe('WindowSenderTrustRegistry security invariants', () => {
  it('grants auxiliary senders workbench-ui and clipboard while refusing primary-owner and browser-host', () => {
    const { trust, rejections, rightSidebarAux } = createFixture()
    const auxEvent = {
      sender: rightSidebarAux.webContents,
      senderFrame: rightSidebarAux.webContents.mainFrame
    }

    expect(trust.hasWindowSenderCapability(auxEvent, 'workbench-ui')).toBe(true)
    expect(trust.hasWindowSenderCapability(auxEvent, 'clipboard')).toBe(true)
    expect(trust.hasWindowSenderCapability(auxEvent, 'browser-host')).toBe(false)
    expect(trust.hasWindowSenderCapability(auxEvent, 'primary-owner')).toBe(false)
    expect(trust.hasWindowSenderCapability(auxEvent, 'dashboard-popout')).toBe(false)

    expect(trust.authorizePrimaryOwnerSender(auxEvent, 'session:set')).toEqual({
      ok: false,
      code: 'PRIMARY_OWNER_REQUIRED'
    })
    expect(() => trust.requirePrimaryOwnerSender(auxEvent, 'runtime:syncWindowGraph')).toThrowError(
      new WindowTrustRejectionError('runtime:syncWindowGraph', 'PRIMARY_OWNER_REQUIRED')
    )
    expect(rejections).toEqual([
      '[multi-window-trust] Rejected session:set: PRIMARY_OWNER_REQUIRED',
      '[multi-window-trust] Rejected runtime:syncWindowGraph: PRIMARY_OWNER_REQUIRED'
    ])
  })

  it('refuses sub-frame senders with MAIN_FRAME_REQUIRED even from the primary WebContents', () => {
    const { trust, rejections, primary } = createFixture()
    const subFrameEvent = {
      sender: primary.webContents,
      senderFrame: { frameToken: 'subframe-token' }
    }

    expect(trust.hasWindowSenderCapability(subFrameEvent, 'primary-owner')).toBe(false)
    expect(trust.hasWindowSenderCapability(subFrameEvent, 'workbench-ui')).toBe(false)
    expect(trust.authorizePrimaryOwnerSender(subFrameEvent, 'session:patch')).toEqual({
      ok: false,
      code: 'MAIN_FRAME_REQUIRED'
    })
    expect(trust.authorizeWorkbenchSender(subFrameEvent, 'windows:bus-post')).toEqual({
      ok: false,
      code: 'MAIN_FRAME_REQUIRED'
    })
    expect(rejections).toEqual([
      '[multi-window-trust] Rejected session:patch: MAIN_FRAME_REQUIRED',
      '[multi-window-trust] Rejected windows:bus-post: MAIN_FRAME_REQUIRED'
    ])
  })

  it('reconciles frameToken across pre-did-navigate commits, error-page did-fail-load, dom-ready, and throwing frames', () => {
    const { registry, trust, rejections, primary } = createFixture()
    const rotations: FrameTokenRotatedEvent[] = []
    const goneEvents: WindowGoneEvent[] = []
    registry.onFrameTokenRotated((event) => rotations.push(event))
    registry.onWindowGone((event) => goneEvents.push(event))

    const crashingFrame = {}
    Object.defineProperty(crashingFrame, 'frameToken', {
      get() {
        throw new Error('Render frame was disposed')
      }
    })
    expect(readFrameToken(crashingFrame)).toBeNull()

    // In-place re-registration of the same live window must not emit a spurious onWindowGone.
    registry.registerWindow({
      windowId: 'win_primary',
      role: 'primary',
      slotKey: 'primary',
      surfaceKind: null,
      window: primary
    })
    expect(goneEvents).toEqual([])

    const preRotationToken = trust.captureSenderFrameToken(primary.webContents)
    expect(preRotationToken).toBe('frame-primary-1')

    // Simulate Chromium navigation commit arriving before did-navigate fires.
    primary.webContents.mainFrame = { frameToken: 'frame-primary-2' }
    const postCommitEvent = {
      sender: primary.webContents,
      senderFrame: primary.webContents.mainFrame
    }
    expect(
      trust.authorizePrimaryOwnerSender(postCommitEvent, 'runtime:syncWindowGraph', {
        capturedFrameToken: preRotationToken
      })
    ).toEqual({
      ok: false,
      code: 'MAIN_FRAME_REQUIRED'
    })
    const liveCapturedBeforeDidNavigate = trust.captureSenderFrameToken(primary.webContents)
    expect(liveCapturedBeforeDidNavigate).toBe('frame-primary-2')
    expect(
      trust.authorizePrimaryOwnerSender(postCommitEvent, 'runtime:syncWindowGraph', {
        capturedFrameToken: liveCapturedBeforeDidNavigate
      })
    ).toEqual({ ok: true })

    // Subsequent did-navigate and dom-ready for the already-reconciled commit must not double-emit.
    primary.webContents.emitContentsEvent('did-navigate')
    primary.webContents.emitContentsEvent('dom-ready')
    expect(rotations).toEqual([
      {
        windowId: 'win_primary',
        slotKey: 'primary',
        webContentsId: 100,
        previousFrameToken: 'frame-primary-1',
        nextFrameToken: 'frame-primary-2'
      }
    ])

    // Sub-frame did-fail-load must not rotate mainFrameToken; main-frame error page commit without did-navigate must rotate.
    primary.webContents.emitContentsEvent('did-fail-load', {}, -3, 'ABORTED', 'https://sub', false)
    expect(rotations).toHaveLength(1)

    primary.webContents.mainFrame = { frameToken: 'frame-error-page-3' }
    primary.webContents.emitContentsEvent(
      'did-fail-load',
      {},
      -105,
      'ERR_NAME_NOT_RESOLVED',
      'https://example.invalid',
      true
    )
    expect(rotations[1]?.nextFrameToken).toBe('frame-error-page-3')
    expect(
      trust.authorizePrimaryOwnerSender(
        { sender: primary.webContents, senderFrame: primary.webContents.mainFrame },
        'runtime:syncWindowGraph',
        { capturedFrameToken: liveCapturedBeforeDidNavigate }
      )
    ).toEqual({
      ok: false,
      code: 'MAIN_FRAME_REQUIRED'
    })

    // render-process-gone invalidates even if the WebFrameMain wrapper still holds the old token.
    primary.webContents.emitContentsEvent('render-process-gone')
    expect(trust.captureSenderFrameToken(primary.webContents)).toBeNull()

    // Closing the window emits onWindowGone once and detaches frame listeners so post-close events produce no rotations.
    primary.emitWindowEvent('closed')
    expect(goneEvents).toEqual([
      {
        windowId: 'win_primary',
        slotKey: 'primary',
        webContentsId: 100,
        role: 'primary'
      }
    ])
    const rotationsAfterClose = rotations.length
    primary.webContents.mainFrame = { frameToken: 'frame-post-close' }
    primary.webContents.emitContentsEvent('did-navigate')
    expect(rotations).toHaveLength(rotationsAfterClose)
    expect(rejections).toEqual([
      '[multi-window-trust] Rejected runtime:syncWindowGraph: MAIN_FRAME_REQUIRED',
      '[multi-window-trust] Rejected runtime:syncWindowGraph: MAIN_FRAME_REQUIRED'
    ])
  })

  it('refuses destroyed, non-window, and unregistered senders across all capabilities', () => {
    const { trust, primary } = createFixture()
    const companionMainFrame = { frameToken: 'frame-popout-1' }
    trust.grantCompanionCapabilities(900, ['dashboard-popout'])

    const typelessPrimaryEvent = {
      sender: {
        id: primary.webContents.id,
        mainFrame: primary.webContents.mainFrame,
        isDestroyed: () => false
      },
      senderFrame: primary.webContents.mainFrame
    }
    const unregisteredEvent = {
      sender: {
        id: 999,
        mainFrame: { frameToken: 'frame-unregistered' },
        isDestroyed: () => false,
        getType: () => 'window'
      },
      senderFrame: null
    }

    primary.webContents.destroyed = true
    const destroyedPrimaryEvent = {
      sender: primary.webContents,
      senderFrame: primary.webContents.mainFrame
    }
    const destroyedCompanionEvent = {
      sender: {
        id: 900,
        mainFrame: companionMainFrame,
        isDestroyed: () => true,
        getType: () => 'window'
      },
      senderFrame: companionMainFrame
    }

    for (const capability of WINDOW_CAPABILITIES) {
      expect(trust.hasWindowSenderCapability(destroyedPrimaryEvent, capability)).toBe(false)
      expect(trust.hasWindowSenderCapability(destroyedCompanionEvent, capability)).toBe(false)
      expect(trust.hasWindowSenderCapability(typelessPrimaryEvent, capability)).toBe(false)
      expect(trust.hasWindowSenderCapability(unregisteredEvent, capability)).toBe(false)
    }

    expect(
      trust.authorizePrimaryOwnerSender(destroyedPrimaryEvent, 'app:stage-before-unload-sync')
    ).toEqual({
      ok: false,
      code: 'PRIMARY_OWNER_REQUIRED'
    })
  })

  it('refuses auxiliary and sub-frame senders in real close-lifecycle and WSL conversion handlers', async () => {
    const tempUserData = await mkdtemp(path.join(os.tmpdir(), 'orca-h1-trust-'))
    electronMock.setUserDataPath(tempUserData)
    const previousGateEnv = process.env.ORCA_INTERNAL_WSL_HOSTS
    delete process.env.ORCA_INTERNAL_WSL_HOSTS

    const stderrMessages: string[] = []
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      stderrMessages.push(args.map(String).join(' '))
    })

    const primary = createTestManagedWindow({
      browserWindowId: 11,
      webContentsId: 101,
      frameToken: 'frame-real-primary-1'
    })
    const rightSidebarAux = createTestManagedWindow({
      browserWindowId: 21,
      webContentsId: 201,
      frameToken: 'frame-real-aux-1'
    })

    const primaryWindowWithControls = Object.assign(primary, {
      close() {
        const closeEvent = {
          defaultPrevented: false,
          preventDefault() {
            this.defaultPrevented = true
          }
        }
        primary.emitWindowEvent('close', closeEvent)
        if (!closeEvent.defaultPrevented) {
          primary.destroyed = true
          primary.webContents.destroyed = true
        }
      },
      destroy() {
        primary.destroyed = true
        primary.webContents.destroyed = true
      },
      hide() {},
      minimize() {},
      maximize() {},
      unmaximize() {},
      isMaximized: () => false
    })
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test double satisfies ManagedBrowserWindowLike fields read by windowRegistry and close lifecycle.
    const primaryBrowserWindow = primaryWindowWithControls as unknown as BrowserWindow
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test double satisfies ManagedBrowserWindowLike fields read by windowRegistry.
    const auxBrowserWindow = rightSidebarAux as unknown as BrowserWindow

    const unregisterPrimary = windowRegistry.registerWindow({
      windowId: 'win_primary',
      role: 'primary',
      slotKey: 'primary',
      surfaceKind: null,
      window: primaryBrowserWindow
    })
    const unregisterAux = windowRegistry.registerWindow({
      windowId: 'win_aux_right_sidebar',
      role: 'auxiliary-workbench',
      slotKey: 'right-sidebar',
      surfaceKind: 'right-sidebar',
      window: auxBrowserWindow
    })

    let closeLifecycle: { dispose: () => void } | null = null
    try {
      const auxEvent = {
        sender: rightSidebarAux.webContents,
        senderFrame: rightSidebarAux.webContents.mainFrame
      }
      const primarySubFrameEvent = {
        sender: primary.webContents,
        senderFrame: { frameToken: 'subframe-primary' }
      }
      const primaryEvent = {
        sender: primary.webContents,
        senderFrame: primary.webContents.mainFrame
      }

      // 1. Real WSL UNC conversion handlers ('wslDriveUnc:recordStoreRewritten' & 'wslDriveUnc:convert').
      writeWslDriveUncConversion(tempUserData, {
        version: 1,
        migrationId: 'mig_h1_test',
        profileId: 'local-default',
        distro: 'Ubuntu',
        repoIds: ['repo_1'],
        folderWorkspaceIds: [],
        rootPaths: ['\\\\wsl.localhost\\Ubuntu\\mnt\\c\\repo'],
        phase: 'profile-rewritten',
        worktreeIds: [],
        rewrittenStores: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z'
      })
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: recordStoreRewritten and rejected convert calls return/throw before touching store.
      const unusedStore = {} as never
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: recordStoreRewritten and rejected convert calls return/throw before touching runtime.
      const unusedRuntime = {} as never
      registerWslDriveUncConversionHandlers(unusedStore, unusedRuntime)

      const recordRewritten = electronMock.invokeHandlers.get('wslDriveUnc:recordStoreRewritten')!
      const convert = electronMock.invokeHandlers.get('wslDriveUnc:convert')!

      expect(() =>
        recordRewritten(auxEvent, { migrationId: 'mig_h1_test', storeId: 'quick-open-history' })
      ).toThrowError(
        new WindowTrustRejectionError('wslDriveUnc:recordStoreRewritten', 'PRIMARY_OWNER_REQUIRED')
      )
      expect(() =>
        recordRewritten(primarySubFrameEvent, {
          migrationId: 'mig_h1_test',
          storeId: 'quick-open-history'
        })
      ).toThrowError(
        new WindowTrustRejectionError('wslDriveUnc:recordStoreRewritten', 'MAIN_FRAME_REQUIRED')
      )
      expect(listWslDriveUncConversions(tempUserData)[0]?.rewrittenStores).toEqual([])

      await expect(
        convert(auxEvent, { distro: 'Ubuntu', repoIds: ['repo_1'] })
      ).rejects.toThrowError(
        new WindowTrustRejectionError('wslDriveUnc:convert', 'PRIMARY_OWNER_REQUIRED')
      )

      expect(
        recordRewritten(primaryEvent, {
          migrationId: 'mig_h1_test',
          storeId: 'quick-open-history'
        })
      ).toEqual({ recorded: true })
      expect(listWslDriveUncConversions(tempUserData)[0]?.rewrittenStores).toEqual([
        'quick-open-history'
      ])

      // 2. Real main-window close lifecycle ('window:confirm-close').
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: close lifecycle reads only isRendererProcessGone on focus.
      const focusPort = { isRendererProcessGone: () => false } as never
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: close lifecycle reads only bounds hooks on state.
      const statePort = { freezeBoundsOnQuit: () => {}, resumeBoundsPersistence: () => {} } as never
      closeLifecycle = installMainWindowCloseLifecycle({
        focus: focusPort,
        mainWindow: primaryBrowserWindow,
        rendererWebContentsId: primary.webContents.id,
        state: statePort,
        nativeSettings: null
      })

      electronMock.emitSend('window:confirm-close', auxEvent)
      electronMock.emitSend('window:confirm-close', primarySubFrameEvent)
      expect(primary.isDestroyed()).toBe(false)

      // Unconfirmed native close remains vetoed after unauthorized confirm attempts.
      primaryWindowWithControls.close()
      expect(primary.isDestroyed()).toBe(false)

      // Primary main-frame confirm-close confirms and closes the primary window.
      electronMock.emitSend('window:confirm-close', primaryEvent)
      expect(primary.isDestroyed()).toBe(true)

      expect(stderrMessages).toEqual([
        '[multi-window-trust] Rejected wslDriveUnc:recordStoreRewritten: PRIMARY_OWNER_REQUIRED',
        '[multi-window-trust] Rejected wslDriveUnc:recordStoreRewritten: MAIN_FRAME_REQUIRED',
        '[multi-window-trust] Rejected wslDriveUnc:convert: PRIMARY_OWNER_REQUIRED',
        '[multi-window-trust] Rejected window:confirm-close: PRIMARY_OWNER_REQUIRED',
        '[multi-window-trust] Rejected window:confirm-close: MAIN_FRAME_REQUIRED'
      ])
    } finally {
      closeLifecycle?.dispose()
      unregisterAux()
      unregisterPrimary()
      if (previousGateEnv === undefined) {
        delete process.env.ORCA_INTERNAL_WSL_HOSTS
      } else {
        process.env.ORCA_INTERNAL_WSL_HOSTS = previousGateEnv
      }
      await rm(tempUserData, { recursive: true, force: true })
    }
  })

  it('enforces exact auxiliary slot ownership in assertAuxiliarySlotSender', () => {
    const { registry, trust, rejections, primary, rightSidebarAux, tabGroupAux } = createFixture()
    const primaryEvent = {
      sender: primary.webContents,
      senderFrame: primary.webContents.mainFrame
    }
    const rightSidebarEvent = {
      sender: rightSidebarAux.webContents,
      senderFrame: rightSidebarAux.webContents.mainFrame
    }
    const tabGroupEvent = {
      sender: tabGroupAux.webContents,
      senderFrame: tabGroupAux.webContents.mainFrame
    }

    expect(registry.slotOf(primary.webContents)).toBe('primary')
    expect(registry.slotOf(rightSidebarAux.webContents)).toBe('right-sidebar')
    expect(registry.slotOf(tabGroupAux.webContents)).toBe('tab-group:1')

    expect(trust.assertAuxiliarySlotSender(primaryEvent, 'primary', 'test:slot')).toEqual({
      ok: false,
      code: 'AUXILIARY_SLOT_OWNERSHIP_REQUIRED'
    })
    expect(
      trust.assertAuxiliarySlotSender(primaryEvent, 'right-sidebar', 'session:patch-auxiliary-deck')
    ).toEqual({
      ok: false,
      code: 'AUXILIARY_SLOT_OWNERSHIP_REQUIRED'
    })
    expect(
      trust.assertAuxiliarySlotSender(
        tabGroupEvent,
        'right-sidebar',
        'session:patch-auxiliary-deck'
      )
    ).toEqual({
      ok: false,
      code: 'AUXILIARY_SLOT_OWNERSHIP_REQUIRED'
    })
    expect(
      trust.assertAuxiliarySlotSender(
        rightSidebarEvent,
        'right-sidebar',
        'session:patch-auxiliary-deck'
      )
    ).toEqual({
      ok: true
    })
    expect(rejections).toEqual([
      '[multi-window-trust] Rejected test:slot: AUXILIARY_SLOT_OWNERSHIP_REQUIRED',
      '[multi-window-trust] Rejected session:patch-auxiliary-deck: AUXILIARY_SLOT_OWNERSHIP_REQUIRED',
      '[multi-window-trust] Rejected session:patch-auxiliary-deck: AUXILIARY_SLOT_OWNERSHIP_REQUIRED'
    ])
  })
})
