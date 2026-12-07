import { EventEmitter } from 'node:events'
import type { BrowserWindow } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { windowRegistry } from '../../window/registry/managed-window-registry'
import { createTestManagedWindow } from '../../window/registry/testing/test-managed-window'
import { createElectronSshDesktopHost } from './ssh-electron-desktop-host'

vi.mock('electron', async () => {
  const { EventEmitter: Emitter } = await import('node:events')
  return { powerMonitor: new Emitter() }
})

const unregisters: (() => void)[] = []

afterEach(() => {
  for (const unregister of unregisters.splice(0)) {
    unregister()
  }
})

describe('createElectronSshDesktopHost multi-window routing', () => {
  it('fans out SSH state/port/target/repo changes across workbench windows while unicasting credentials and PTY bridge relays to primary only', () => {
    const primaryEvents: [string, unknown[]][] = []
    const auxEvents: [string, unknown[]][] = []
    const companionEvents: [string, unknown[]][] = []

    const primary = createTestManagedWindow({
      browserWindowId: 1,
      webContentsId: 11,
      frameToken: 'frame-primary'
    })
    primary.webContents.send = function (channel: string, ...args: unknown[]): void {
      primaryEvents.push([channel, args])
    }
    const auxiliary = createTestManagedWindow({
      browserWindowId: 2,
      webContentsId: 22,
      frameToken: 'frame-aux'
    })
    auxiliary.webContents.send = function (channel: string, ...args: unknown[]): void {
      auxEvents.push([channel, args])
    }
    const companion = createTestManagedWindow({
      browserWindowId: 3,
      webContentsId: 33,
      frameToken: 'frame-companion'
    })
    companion.webContents.send = function (channel: string, ...args: unknown[]): void {
      companionEvents.push([channel, args])
    }

    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: TestManagedWindow implements ManagedBrowserWindowLike.
    const primaryBrowserWindow = primary as unknown as BrowserWindow
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: TestManagedWindow implements ManagedBrowserWindowLike.
    const auxBrowserWindow = auxiliary as unknown as BrowserWindow
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: TestManagedWindow implements ManagedBrowserWindowLike.
    const companionBrowserWindow = companion as unknown as BrowserWindow

    unregisters.push(
      windowRegistry.registerWindow({
        windowId: 'win_primary',
        role: 'primary',
        slotKey: 'primary',
        surfaceKind: null,
        window: primaryBrowserWindow
      }),
      windowRegistry.registerWindow({
        windowId: 'win_aux',
        role: 'auxiliary-workbench',
        slotKey: 'right-sidebar',
        surfaceKind: 'right-sidebar',
        window: auxBrowserWindow
      }),
      windowRegistry.registerWindow({
        windowId: 'win_companion',
        role: 'companion',
        slotKey: 'primary',
        surfaceKind: null,
        window: companionBrowserWindow
      })
    )

    const host = createElectronSshDesktopHost(() => primaryBrowserWindow)

    expect(host.hasDocument()).toBe(true)
    expect(host.publish('ssh:state-changed', { targetId: 't1', status: 'connected' })).toBe(true)
    expect(host.publish('ssh:port-forwards-changed', { targetId: 't1', forwards: [] })).toBe(true)
    expect(host.publish('ssh:detected-ports-changed', { targetId: 't1', ports: [] })).toBe(true)
    expect(host.publish('ssh:target-removed', { targetId: 't1' })).toBe(true)
    expect(
      host.publish('ssh:credential-request', {
        requestId: 'req-1',
        targetId: 't1',
        kind: 'passphrase',
        detail: 'Enter passphrase'
      })
    ).toBe(true)
    expect(host.publish('ssh:credential-resolved', { requestId: 'req-1' })).toBe(true)
    expect(host.publish('legacyRelayBridge:data', { ptyId: 'p1', data: 'ls\n' })).toBe(true)
    host.reposChanged()

    expect(primaryEvents).toEqual([
      ['ssh:state-changed', [{ targetId: 't1', status: 'connected' }]],
      ['ssh:port-forwards-changed', [{ targetId: 't1', forwards: [] }]],
      ['ssh:detected-ports-changed', [{ targetId: 't1', ports: [] }]],
      ['ssh:target-removed', [{ targetId: 't1' }]],
      [
        'ssh:credential-request',
        [
          {
            requestId: 'req-1',
            targetId: 't1',
            kind: 'passphrase',
            detail: 'Enter passphrase'
          }
        ]
      ],
      ['ssh:credential-resolved', [{ requestId: 'req-1' }]],
      ['legacyRelayBridge:data', [{ ptyId: 'p1', data: 'ls\n' }]],
      ['repos:changed', []]
    ])
    expect(auxEvents).toEqual([
      ['ssh:state-changed', [{ targetId: 't1', status: 'connected' }]],
      ['ssh:port-forwards-changed', [{ targetId: 't1', forwards: [] }]],
      ['ssh:detected-ports-changed', [{ targetId: 't1', ports: [] }]],
      ['ssh:target-removed', [{ targetId: 't1' }]],
      ['repos:changed', []]
    ])
    expect(companionEvents).toEqual([])
  })

  it('falls back to bound mainWindow when no windows are registered in windowRegistry', () => {
    const boundEvents: [string, unknown[]][] = []
    const boundWindow = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      webContents: {
        send: (channel: string, ...args: unknown[]) => {
          boundEvents.push([channel, args])
        }
      }
    })
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: exercises standalone test fake window without id or webContents.isDestroyed.
    const host = createElectronSshDesktopHost(() => boundWindow as unknown as BrowserWindow)

    expect(host.hasDocument()).toBe(true)
    expect(host.publish('ssh:state-changed', { targetId: 't2' })).toBe(true)
    expect(host.publish('ssh:credential-request', { requestId: 'req-2' })).toBe(true)
    expect(boundEvents).toEqual([
      ['ssh:state-changed', [{ targetId: 't2' }]],
      ['ssh:credential-request', [{ requestId: 'req-2' }]]
    ])
  })
})
