import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent } from 'electron'
import { LOCAL_EXECUTION_HOST_ID } from '../../../shared/execution-host/execution-host'
import {
  MAIN_WINDOW_KEY,
  WINDOW_OWNERSHIP_PAYLOAD_VERSION,
  workspaceIdentityOf,
  type WindowOwnershipPayload,
  type WindowOwnershipSnapshot,
  type WorkspaceIdentity
} from '../../../shared/window-ownership/window-claims'
import {
  OWNERSHIP_HELD_INPUT_SETTLED_CHANNEL,
  type OtherWindowTabOverview
} from '../../../shared/window-ownership/window-ownership-contracts'
import type { MainHeldPtyInputSegment } from '../../ipc/pty/delivery/pty-window-holder-bridge'
import { registerAppWindow, resetAppWindowRegistryForTests } from '../app-window-registry'
import type { SecondaryAppWindowKind } from '../window-list/window-list-types'

const harness = vi.hoisted(
  (): {
    ipcHandlers: Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>
    ipcListeners: Map<string, Set<(event: IpcMainEvent, ...args: unknown[]) => void>>
    openedWindows: Map<string, { window: FakeWindow; title: string }>
    restoreFilters: Set<(record: { windowKey: string; kind: SecondaryAppWindowKind }) => unknown>
    secondaryOpeners: Map<SecondaryAppWindowKind, (planned: unknown) => BrowserWindow | null>
  } => ({
    ipcHandlers: new Map(),
    ipcListeners: new Map(),
    openedWindows: new Map(),
    restoreFilters: new Set(),
    secondaryOpeners: new Map()
  })
)

class FakeWebContents extends EventEmitter {
  static nextId = 500
  readonly id = FakeWebContents.nextId++
  destroyed = false
  crashed = false
  sent: { channel: string; payload: unknown }[] = []
  isDestroyed = (): boolean => this.destroyed
  isCrashed = (): boolean => this.crashed
  send = (channel: string, payload: unknown): void => {
    this.sent.push({ channel, payload })
  }
  releaseAt(index: number) {
    const releases = this.sent.filter((message) => message.channel === 'ownership:release')
    const payload = releases.at(index)?.payload
    if (
      !payload ||
      typeof payload !== 'object' ||
      !('transferId' in payload) ||
      typeof payload.transferId !== 'string'
    ) {
      throw new Error('Expected a release with a transfer ID')
    }
    return {
      transferId: payload.transferId,
      windowClose: 'windowClose' in payload ? payload.windowClose : undefined
    }
  }
}

class FakeWindow extends EventEmitter {
  static nextId = 10
  readonly id = FakeWindow.nextId++
  readonly webContents = new FakeWebContents()
  destroyed = false
  focused = false
  minimized = false
  isDestroyed = (): boolean => this.destroyed
  isFocused = (): boolean => this.focused
  isMinimized = (): boolean => this.minimized
  restore = (): void => {
    this.minimized = false
  }
  show = (): void => {}
  showInactive = (): void => {}
  focus = (): void => {
    this.focused = true
  }
  getNormalBounds = () => ({ x: 10, y: 20, width: 1000, height: 700 })
  getBounds = () => ({ x: 10, y: 20, width: 1000, height: 700 })
  destroy = (): void => {
    if (this.destroyed) {
      return
    }
    this.destroyed = true
    this.webContents.destroyed = true
    this.emit('closed')
    this.webContents.emit('destroyed')
  }
}

function asBrowserWindow(win: FakeWindow): BrowserWindow {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: tests exercise only the BrowserWindow subset implemented on FakeWindow
  return win as unknown as BrowserWindow
}
function asIpcInvokeEvent(sender: FakeWebContents): IpcMainInvokeEvent {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: IPC handlers only access event.sender on FakeWebContents
  return { sender } as unknown as IpcMainInvokeEvent
}
function asIpcEvent(sender: FakeWebContents): IpcMainEvent {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: IPC listeners only access event.sender on FakeWebContents
  return { sender } as unknown as IpcMainEvent
}

vi.mock('electron', () => ({
  BrowserWindow: { getFocusedWindow: () => null },
  ipcMain: {
    handle: (channel: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
      harness.ipcHandlers.set(channel, fn)
    },
    removeHandler: (channel: string) => {
      harness.ipcHandlers.delete(channel)
    },
    on: (channel: string, fn: (event: IpcMainEvent, ...args: unknown[]) => void) => {
      const set = harness.ipcListeners.get(channel) ?? new Set()
      set.add(fn)
      harness.ipcListeners.set(channel, set)
    },
    removeListener: (channel: string, fn: (event: IpcMainEvent, ...args: unknown[]) => void) => {
      harness.ipcListeners.get(channel)?.delete(fn)
    },
    removeAllListeners: (channel: string) => {
      harness.ipcListeners.delete(channel)
    }
  }
}))
vi.mock('../../i18n/main-i18n', () => ({
  translateMain: (_key: string, fallback: string, vars?: Record<string, string>) =>
    vars ? fallback.replace('{{title}}', vars.title ?? '') : fallback
}))
vi.mock('../app-window-factory', () => ({
  openAppWindow: (opts: {
    kind: SecondaryAppWindowKind
    windowKey: string
    title: () => string
  }) => {
    const win = new FakeWindow()
    registerAppWindow(asBrowserWindow(win), {
      kind: opts.kind,
      restore: 'window-list',
      windowKey: opts.windowKey
    })
    harness.openedWindows.set(opts.windowKey, { window: win, title: opts.title() })
    return asBrowserWindow(win)
  }
}))
vi.mock('../../browser/guest-lifecycle/browser-main-window-readiness', () => ({
  watchBrowserWindowReadiness: vi.fn()
}))
vi.mock('../window-list/app-window-list-coordinator', () => ({
  appWindowList: {
    setWindowPayload: vi.fn(),
    registerRestoreFilter: (
      filter: (record: { windowKey: string; kind: SecondaryAppWindowKind }) => unknown
    ) => {
      harness.restoreFilters.add(filter)
      return () => {
        harness.restoreFilters.delete(filter)
      }
    },
    registerSecondaryWindowOpener: (
      kind: SecondaryAppWindowKind,
      opener: (planned: unknown) => BrowserWindow | null
    ) => {
      harness.secondaryOpeners.set(kind, opener)
      return () => {
        harness.secondaryOpeners.delete(kind)
      }
    },
    ui: { get: () => undefined, seed: vi.fn(), clear: vi.fn(), update: vi.fn() }
  }
}))

import { createDesktopWindowHost } from './desktop-window-host'
import type { DesktopWindowOwnershipCore } from './desktop-window-ownership-core'
import { parseSerializableOwnershipReleaseResponse } from './ownership-release-response-parser'

const HOST = LOCAL_EXECUTION_HOST_ID
const WS_1 = 'repo-a::/work/a1'
const ID_1 = workspaceIdentityOf(HOST, WS_1)
const RESTORED_PAYLOAD: WindowOwnershipPayload = {
  v: WINDOW_OWNERSHIP_PAYLOAD_VERSION,
  claims: [{ kind: 'workspace', hostId: HOST, workspaceKey: WS_1 }],
  view: { activeWorkspace: null, activeRepoId: null }
}

function createFakeCore() {
  const closedKeys: string[] = []
  const unregisteredKeys: string[] = []
  const crashedEvents: { windowKey: string; rendererId: number | null | undefined }[] = []
  const lateHeldInputs: {
    ptyId: string
    segments: readonly MainHeldPtyInputSegment[]
    workspaces: ReadonlySet<WorkspaceIdentity>
  }[] = []
  const snapshot: WindowOwnershipSnapshot = {
    claims: [
      { windowKey: 'win-sec-1', claims: [{ kind: 'workspace', hostId: HOST, workspaceKey: WS_1 }] }
    ],
    ownerByWorkspace: { [ID_1]: 'win-sec-1' },
    splitByWorkspace: {}
  }
  const otherTabs: OtherWindowTabOverview[] = [
    {
      windowKey: 'win-sec-1',
      hostId: HOST,
      workspaceKey: WS_1,
      tabId: 'tab-1',
      entityId: 'pty-1',
      groupId: 'grp-1',
      contentType: 'terminal',
      title: 'Shell',
      createdAt: 100
    }
  ]

  const core: DesktopWindowOwnershipCore = {
    ownerOf: () => MAIN_WINDOW_KEY,
    ownerOfTab: () => MAIN_WINDOW_KEY,
    hasNonMainOwners: () => true,
    isWindowClosing: () => false,
    claimsSnapshot: async () => snapshot,
    listOtherWindowTabs: async () => otherTabs,
    handleWindowClosing: async (windowKey) => {
      closedKeys.push(windowKey)
      return true
    },
    handleWindowUnregistered: (windowKey) => {
      unregisteredKeys.push(windowKey)
    },
    handleWindowRendererGone: (windowKey, rendererId) => {
      crashedEvents.push({ windowKey, rendererId })
    },
    waitForOwnershipSettled: async () => {},
    waitUntilWindowReady: async () => true,
    deliverLateHeldInput: (ptyId, segments, workspaces) => {
      lateHeldInputs.push({ ptyId, segments, workspaces })
      for (const seg of segments) {
        seg.onSettled?.(true)
      }
    },
    restoredWindow: (windowKey) =>
      windowKey === 'win-restored'
        ? { kind: 'workspace', payload: RESTORED_PAYLOAD, title: 'Restored Workspace' }
        : undefined,
    describeClaimsTitle: () => 'Fallback Title'
  }

  return { core, closedKeys, unregisteredKeys, crashedEvents, lateHeldInputs, snapshot, otherTabs }
}

describe('createDesktopWindowHost without OrcaRuntimeService', () => {
  beforeEach(() => {
    resetAppWindowRegistryForTests()
    harness.ipcHandlers.clear()
    harness.ipcListeners.clear()
    harness.openedWindows.clear()
    harness.restoreFilters.clear()
    harness.secondaryOpeners.clear()
  })

  afterEach(() => {
    resetAppWindowRegistryForTests()
  })

  it('opens secondary windows, forwards close/unregister/crash to core, and routes IPC through core', async () => {
    const mainWin = new FakeWindow()
    registerAppWindow(asBrowserWindow(mainWin), {
      kind: 'main',
      restore: 'window-list',
      windowKey: MAIN_WINDOW_KEY
    })

    const {
      core,
      closedKeys,
      unregisteredKeys,
      crashedEvents,
      lateHeldInputs,
      snapshot,
      otherTabs
    } = createFakeCore()
    const host = createDesktopWindowHost({ core, nativeSettings: null, isQuitting: () => false })

    try {
      const opened = host.windows.openWindow(
        {
          kind: 'workspace',
          windowKey: 'win-sec-1',
          primaryClaim: { kind: 'workspace', hostId: HOST, workspaceKey: WS_1 }
        },
        'Override Title'
      )
      expect(opened).toBe(true)
      expect(host.windows.isLive('win-sec-1')).toBe(true)
      expect(host.windows.listRegisteredWindowKeys()).toEqual([MAIN_WINDOW_KEY, 'win-sec-1'])
      expect(harness.openedWindows.get('win-sec-1')?.title).toBe('Override Title — Orca')

      const secWin = harness.openedWindows.get('win-sec-1')!.window
      const fakeEvent = asIpcInvokeEvent(mainWin.webContents)
      expect(await harness.ipcHandlers.get('ownership:get')!(fakeEvent)).toEqual(snapshot)
      expect(await harness.ipcHandlers.get('ownership:listOtherWindowTabs')!(fakeEvent)).toEqual(
        otherTabs
      )

      const [restoreFilter] = [...harness.restoreFilters]
      expect(restoreFilter!({ windowKey: 'win-restored', kind: 'workspace' })).toEqual({
        restorable: true,
        payload: RESTORED_PAYLOAD
      })

      const releasePromise = host.windows.requestRelease(
        'win-sec-1',
        { transferId: 'tx-1', workspaces: [ID_1] },
        5_000
      )
      const [onReleased] = [...(harness.ipcListeners.get('ownership:released') ?? [])]
      const secEvent = asIpcEvent(secWin.webContents)
      onReleased!(secEvent, { transferId: 'tx-1', heldInput: {} })
      expect(await releasePromise).toEqual({ transferId: 'tx-1', heldInput: {} })

      onReleased!(secEvent, {
        transferId: 'tx-1',
        heldInput: { 'pty-1': [{ data: 'ls\n', inputKind: 'driving', ackId: 'ack-1' }] }
      })
      expect(lateHeldInputs).toHaveLength(1)
      expect(lateHeldInputs[0]!.ptyId).toBe('pty-1')
      expect(secWin.webContents.sent).toContainEqual({
        channel: OWNERSHIP_HELD_INPUT_SETTLED_CHANNEL,
        payload: { ackId: 'ack-1', accepted: true }
      })

      secWin.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 })
      expect(crashedEvents).toEqual([{ windowKey: 'win-sec-1', rendererId: secWin.webContents.id }])

      const closeEvent = { defaultPrevented: false, preventDefault: vi.fn() }
      secWin.emit('close', closeEvent)
      expect(closeEvent.preventDefault).toHaveBeenCalledTimes(1)
      await vi.waitFor(() => {
        expect(closedKeys).toEqual(['win-sec-1'])
        expect(secWin.isDestroyed()).toBe(true)
        expect(unregisteredKeys).toEqual(['win-sec-1'])
      })
    } finally {
      host.dispose()
    }

    expect(harness.ipcHandlers.size).toBe(0)
    expect(harness.restoreFilters.size).toBe(0)
  })

  it('parses serializable ownership release responses without Electron WebContents', () => {
    expect(parseSerializableOwnershipReleaseResponse(null)).toBeNull()
    expect(parseSerializableOwnershipReleaseResponse({ transferId: '' })).toBeNull()
    expect(
      parseSerializableOwnershipReleaseResponse({
        transferId: 'tx-9',
        flushIncomplete: true,
        heldInput: {
          'pty-str': 'echo hi\n',
          'pty-arr': [
            { data: 'a', inputKind: 'driving', ackId: 'ack-9' },
            { data: '', inputKind: 'driving' },
            { data: 'b', inputKind: 'bad-kind' },
            { data: 'c', inputKind: 'query-reply' }
          ]
        }
      })
    ).toEqual({
      transferId: 'tx-9',
      flushIncomplete: true,
      heldInput: {
        'pty-str': [{ data: 'echo hi\n', inputKind: 'driving' }],
        'pty-arr': [
          { data: 'a', inputKind: 'driving', ackId: 'ack-9' },
          { data: 'c', inputKind: 'query-reply' }
        ]
      }
    })
  })

  it('guards unclaimed closeWindow destruction when renderer close guard vetoes due to isolated drafts', async () => {
    const mainWin = new FakeWindow()
    registerAppWindow(asBrowserWindow(mainWin), {
      kind: 'main',
      restore: 'window-list',
      windowKey: MAIN_WINDOW_KEY
    })
    const host = createDesktopWindowHost({
      core: {
        ownerOf: () => MAIN_WINDOW_KEY,
        ownerOfTab: () => MAIN_WINDOW_KEY,
        hasNonMainOwners: () => true,
        isWindowClosing: () => false,
        claimsSnapshot: async () => ({ claims: [], ownerByWorkspace: {} }),
        listOtherWindowTabs: () => [],
        handleWindowClosing: async () => true,
        handleWindowUnregistered: () => {},
        handleWindowRendererGone: () => {},
        waitForOwnershipSettled: async () => {},
        waitUntilWindowReady: async () => true,
        deliverLateHeldInput: () => {},
        restoredWindow: () => undefined
      },
      nativeSettings: null,
      isQuitting: () => false
    })
    try {
      expect(
        host.windows.openWindow({
          kind: 'tab',
          windowKey: 'win-iso',
          primaryClaim: {
            kind: 'group',
            hostId: LOCAL_EXECUTION_HOST_ID,
            workspaceKey: 'ws-1',
            groupId: 'g-1'
          }
        })
      ).toBe(true)
      const secWin = harness.openedWindows.get('win-iso')!.window
      const guardListener = [...(harness.ipcListeners.get('ownership:closeGuardReady') ?? [])][0]!
      guardListener(asIpcEvent(secWin.webContents))

      // First closeWindow is vetoed by renderer (isolated draft present).
      host.windows.closeWindow('win-iso')
      const req1 = secWin.webContents.releaseAt(0)
      expect(req1.windowClose).toBe('check-unclaimed')
      const onReleased = [...(harness.ipcListeners.get('ownership:released') ?? [])][0]!
      onReleased(asIpcEvent(secWin.webContents), {
        transferId: req1.transferId,
        heldInput: {},
        flushIncomplete: true
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(secWin.isDestroyed()).toBe(false)

      // Second closeWindow succeeds once isolated drafts are cleared.
      host.windows.closeWindow('win-iso')
      const req2 = secWin.webContents.releaseAt(-1)
      expect(req2.transferId).not.toBe(req1.transferId)
      onReleased(asIpcEvent(secWin.webContents), {
        transferId: req2.transferId,
        heldInput: {},
        flushIncomplete: false
      })
      await vi.waitFor(() => {
        expect(secWin.isDestroyed()).toBe(true)
      })
    } finally {
      host.dispose()
    }
  })

  it('does not destroy a window that regained claims before check-unclaimed replies, and returns explicit adoption/query IPC receipts', async () => {
    const mainWin = new FakeWindow()
    registerAppWindow(asBrowserWindow(mainWin), {
      kind: 'main',
      restore: 'window-list',
      windowKey: MAIN_WINDOW_KEY
    })
    let hasClaims = false
    const host = createDesktopWindowHost({
      core: {
        ownerOf: () => MAIN_WINDOW_KEY,
        ownerOfTab: () => MAIN_WINDOW_KEY,
        hasNonMainOwners: () => true,
        hasWindowClaims: (k) => k === 'win-regain' && hasClaims,
        isWindowClosing: () => false,
        claimsSnapshot: async () => ({ claims: [], ownerByWorkspace: {} }),
        listOtherWindowTabs: () => [],
        handleWindowClosing: async () => true,
        handleWindowUnregistered: () => {},
        handleWindowRendererGone: () => {},
        waitForOwnershipSettled: async () => {},
        waitUntilWindowReady: async () => true,
        deliverLateHeldInput: () => {},
        restoredWindow: () => undefined,
        confirmDraftAdoption: async () => ({ ok: true, confirmedTokens: ['tok-1'] }),
        queryOrCancelRelease: async (_w, transferId) => ({
          status: transferId === 'tx-active' ? 'in-progress' : 'aborted'
        })
      },
      nativeSettings: null,
      isQuitting: () => false
    })
    try {
      expect(
        host.windows.openWindow({
          kind: 'tab',
          windowKey: 'win-regain',
          primaryClaim: {
            kind: 'group',
            hostId: LOCAL_EXECUTION_HOST_ID,
            workspaceKey: 'ws-1',
            groupId: 'g-1'
          }
        })
      ).toBe(true)
      const secWin = harness.openedWindows.get('win-regain')!.window
      const guardListener = [...(harness.ipcListeners.get('ownership:closeGuardReady') ?? [])][0]!
      guardListener(asIpcEvent(secWin.webContents))

      host.windows.closeWindow('win-regain')
      const req = secWin.webContents.releaseAt(0)
      // Window regains a claim while check-unclaimed is still in flight.
      hasClaims = true
      const onReleased = [...(harness.ipcListeners.get('ownership:released') ?? [])][0]!
      onReleased(asIpcEvent(secWin.webContents), {
        transferId: req.transferId,
        heldInput: {},
        flushIncomplete: false
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(secWin.isDestroyed()).toBe(false)

      const invokeEvt = asIpcInvokeEvent(secWin.webContents)
      expect(
        await harness.ipcHandlers.get('ownership:confirmDraftAdoption')!(invokeEvt, [
          {
            token: 'tok-1',
            worktreeId: 'ws-1',
            filePath: '/a.ts',
            environmentId: null,
            executionHostId: LOCAL_EXECUTION_HOST_ID,
            mode: 'edit',
            disposition: 'adopted'
          }
        ])
      ).toEqual({ ok: true, confirmedTokens: ['tok-1'] })
      expect(
        await harness.ipcHandlers.get('ownership:queryOrCancelRelease')!(invokeEvt, {
          transferId: 'tx-active'
        })
      ).toEqual({ status: 'in-progress' })
    } finally {
      host.dispose()
    }
  })
})
