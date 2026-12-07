import { describe, expect, it } from 'vitest'
import { parse as devalueParse, stringify as devalueStringify } from 'devalue'
import type { WindowBusEnvelope } from '../../../shared/multi-window/window-bus-protocol'
import type { OrcaWindowId } from '../../../shared/multi-window/window-descriptor-types'
import { createManagedWindowRegistry } from '../registry/managed-window-registry'
import {
  createTestManagedWindow,
  type TestManagedWindow
} from '../registry/testing/test-managed-window'
import {
  bindDirtyBufferLeaseBusHandlers,
  createDirtyBufferLeaseRegistry,
  DIRTY_BUFFER_LEASE_ACQUIRE_TOPIC,
  DIRTY_BUFFER_LEASE_RPC_NAMESPACE,
  DIRTY_BUFFER_LEASES_CHANGED_TOPIC,
  type DirtyBufferLeaseRecord
} from './dirty-buffer-lease-registry'
import { createWindowBusHub } from './window-bus-hub'

function createLeaseHarness() {
  const registry = createManagedWindowRegistry<TestManagedWindow>()
  const primary = createTestManagedWindow({
    browserWindowId: 1,
    webContentsId: 101,
    frameToken: 'frame-primary-1'
  })
  const aux1 = createTestManagedWindow({
    browserWindowId: 2,
    webContentsId: 202,
    frameToken: 'frame-aux-1'
  })
  const companion = createTestManagedWindow({
    browserWindowId: 3,
    webContentsId: 303,
    frameToken: 'frame-companion-1'
  })

  registry.registerWindow({
    windowId: 'win_primary',
    role: 'primary',
    slotKey: 'primary',
    surfaceKind: null,
    window: primary
  })
  registry.registerWindow({
    windowId: 'win_aux_1',
    role: 'auxiliary-workbench',
    slotKey: 'right-sidebar',
    surfaceKind: 'right-sidebar',
    window: aux1
  })
  registry.registerWindow({
    windowId: 'win_companion_1',
    role: 'companion',
    slotKey: 'primary',
    surfaceKind: null,
    window: companion
  })

  let currentTime = 50_000
  const broadcasts: (readonly DirtyBufferLeaseRecord[])[] = []
  const leaseRegistry = createDirtyBufferLeaseRegistry({
    registry,
    now: () => currentTime,
    broadcastDirtyLeases: (leases) => {
      broadcasts.push(leases.map((item) => ({ ...item })))
    }
  })

  return {
    registry,
    leaseRegistry,
    broadcasts,
    primary,
    aux1,
    setNow: (nextTime: number) => {
      currentTime = nextTime
    }
  }
}

describe('createDirtyBufferLeaseRegistry', () => {
  it('purges win_aux_1 dirty buffer leases and broadcasts empty state on frameToken rotation', () => {
    const { leaseRegistry, broadcasts, aux1 } = createLeaseHarness()

    const acquired = leaseRegistry.acquireOrRefreshDirtyLease({
      ownerWindowId: 'win_aux_1',
      environmentId: null,
      hostId: null,
      platform: 'win32',
      worktreeId: 'wt-1',
      fileId: 'file-1',
      filePath: 'C:\\Repo\\Src\\Editor.tsx',
      relativePath: 'Src/Editor.tsx'
    })

    const comparableKey = 'local::c:/repo/src/editor.tsx'
    const expectedLease: DirtyBufferLeaseRecord = {
      comparableKey,
      ownerWindowId: 'win_aux_1',
      ownerSlotKey: 'right-sidebar',
      ownerFrameToken: 'frame-aux-1',
      worktreeId: 'wt-1',
      fileId: 'file-1',
      filePath: 'C:\\Repo\\Src\\Editor.tsx',
      relativePath: 'Src/Editor.tsx',
      updatedAt: 50_000
    }

    expect(acquired).toEqual(expectedLease)
    expect(leaseRegistry.getDirtyLease(comparableKey)).toEqual(expectedLease)
    expect(leaseRegistry.listDirtyLeases()).toEqual([expectedLease])

    aux1.webContents.rotateMainFrame('frame-aux-2')

    expect(leaseRegistry.getDirtyLease(comparableKey)).toBeNull()
    expect(leaseRegistry.listDirtyLeases()).toEqual([])
    expect(broadcasts).toEqual([[expectedLease], []])

    // Render-process crash (frameToken -> null) also purges leases cleanly.
    const reacquired = leaseRegistry.acquireOrRefreshDirtyLease({
      ownerWindowId: 'win_aux_1',
      platform: 'win32',
      worktreeId: 'wt-1',
      fileId: 'file-1',
      filePath: 'C:\\Repo\\Src\\Editor.tsx',
      relativePath: 'Src/Editor.tsx'
    })
    expect(reacquired?.ownerFrameToken).toBe('frame-aux-2')
    aux1.webContents.emitContentsEvent('render-process-gone')
    expect(leaseRegistry.getDirtyLease(comparableKey)).toBeNull()
    expect(leaseRegistry.listDirtyLeases()).toEqual([])
    leaseRegistry.dispose()
  })

  it('preserves co-existing dirty leases across contending windows on the same comparableKey', () => {
    const { leaseRegistry, broadcasts, aux1, setNow } = createLeaseHarness()
    const comparableKey = 'ssh:dev-box::/srv/app/Shared.ts'

    const primaryLease = leaseRegistry.acquireOrRefreshDirtyLease({
      ownerWindowId: 'win_primary',
      hostId: 'ssh:dev-box',
      platform: 'linux',
      worktreeId: 'wt-remote',
      fileId: 'file-primary',
      filePath: '/srv/app/Shared.ts',
      relativePath: 'Shared.ts'
    })
    setNow(50_500)
    const auxLease = leaseRegistry.acquireOrRefreshDirtyLease({
      ownerWindowId: 'win_aux_1',
      hostId: 'ssh:dev-box',
      platform: 'linux',
      worktreeId: 'wt-remote',
      fileId: 'file-aux',
      filePath: '/srv/app/Shared.ts',
      relativePath: 'Shared.ts'
    })

    expect(primaryLease?.ownerWindowId).toBe('win_primary')
    expect(auxLease?.ownerWindowId).toBe('win_aux_1')
    expect(leaseRegistry.getDirtyLeases(comparableKey)).toEqual([primaryLease, auxLease])
    expect(leaseRegistry.listDirtyLeases()).toEqual([primaryLease, auxLease])

    // Releasing win_aux_1 keeps win_primary's dirty lease active on the same comparableKey.
    expect(
      leaseRegistry.releaseDirtyLease({
        ownerWindowId: 'win_aux_1',
        comparableKey
      })
    ).toBe(true)
    expect(leaseRegistry.getDirtyLease(comparableKey)).toEqual(primaryLease)
    expect(leaseRegistry.listDirtyLeases()).toEqual([primaryLease])

    // Re-acquiring on win_aux_1 then rotating frameToken purges ONLY win_aux_1's lease.
    setNow(51_000)
    leaseRegistry.acquireOrRefreshDirtyLease({
      ownerWindowId: 'win_aux_1',
      hostId: 'ssh:dev-box',
      platform: 'linux',
      worktreeId: 'wt-remote',
      fileId: 'file-aux',
      filePath: '/srv/app/Shared.ts',
      relativePath: 'Shared.ts'
    })
    aux1.webContents.rotateMainFrame('frame-aux-2')
    expect(leaseRegistry.getDirtyLease(comparableKey)).toEqual(primaryLease)
    expect(leaseRegistry.listDirtyLeases()).toEqual([primaryLease])

    // Re-acquiring on win_aux_1 then closing win_aux_1 still leaves win_primary's lease intact.
    setNow(51_500)
    leaseRegistry.acquireOrRefreshDirtyLease({
      ownerWindowId: 'win_aux_1',
      hostId: 'ssh:dev-box',
      platform: 'linux',
      worktreeId: 'wt-remote',
      fileId: 'file-aux',
      filePath: '/srv/app/Shared.ts',
      relativePath: 'Shared.ts'
    })
    aux1.destroyed = true
    aux1.webContents.destroyed = true
    aux1.emitWindowEvent('closed')

    expect(leaseRegistry.getDirtyLease(comparableKey)).toEqual(primaryLease)
    expect(leaseRegistry.listDirtyLeases()).toEqual([primaryLease])
    expect(broadcasts.at(-1)).toEqual([primaryLease])
    leaseRegistry.dispose()
  })

  it('stamps dirtyBufferLease RPC and event handlers strictly from authenticated WindowBusHub sender context', async () => {
    const registry = createManagedWindowRegistry<TestManagedWindow>()
    const primary = createTestManagedWindow({
      browserWindowId: 1,
      webContentsId: 101,
      frameToken: 'frame-primary-1'
    })
    const aux1 = createTestManagedWindow({
      browserWindowId: 2,
      webContentsId: 202,
      frameToken: 'frame-aux-1'
    })
    const companion = createTestManagedWindow({
      browserWindowId: 3,
      webContentsId: 303,
      frameToken: 'frame-companion-1'
    })
    registry.registerWindow({
      windowId: 'win_primary',
      role: 'primary',
      slotKey: 'primary',
      surfaceKind: null,
      window: primary
    })
    registry.registerWindow({
      windowId: 'win_aux_1',
      role: 'auxiliary-workbench',
      slotKey: 'right-sidebar',
      surfaceKind: 'right-sidebar',
      window: aux1
    })
    registry.registerWindow({
      windowId: 'win_companion_1',
      role: 'companion',
      slotKey: 'primary',
      surfaceKind: null,
      window: companion
    })

    const delivered = new Map<OrcaWindowId, WindowBusEnvelope[]>()
    const pendingRpcResolvers = new Map<string, (msg: unknown) => void>()
    const hub = createWindowBusHub({
      registry,
      deliverToWindow: (windowId, envelope) => {
        const list = delivered.get(windowId) ?? []
        list.push(envelope)
        delivered.set(windowId, list)
        const decoded: unknown = devalueParse(envelope.serializedPayload)
        if (
          typeof decoded === 'object' &&
          decoded !== null &&
          'kind' in decoded &&
          decoded.kind === 'rpc-response' &&
          'callId' in decoded &&
          typeof decoded.callId === 'string'
        ) {
          const resolve = pendingRpcResolvers.get(decoded.callId)
          if (resolve) {
            pendingRpcResolvers.delete(decoded.callId)
            resolve(decoded)
          }
        }
      }
    })
    const leaseRegistry = createDirtyBufferLeaseRegistry({
      registry,
      now: () => 80_000,
      broadcastDirtyLeases: (leases) =>
        hub.emitFromMain({ kind: 'broadcast' }, DIRTY_BUFFER_LEASES_CHANGED_TOPIC, { leases })
    })
    const unbind = bindDirtyBufferLeaseBusHandlers(hub, leaseRegistry)

    const sendMainRpc = (
      sender: TestManagedWindow,
      callId: string,
      method: string,
      args: unknown[]
    ): Promise<unknown> =>
      new Promise((resolve) => {
        pendingRpcResolvers.set(callId, resolve)
        hub.handleIncomingEnvelope(sender.webContents, {
          messageId: `msg-${callId}`,
          senderWindowId: 'win_primary',
          senderSlotKey: 'primary',
          target: { kind: 'main' },
          serializedPayload: devalueStringify({
            kind: 'rpc-request',
            callId,
            namespace: DIRTY_BUFFER_LEASE_RPC_NAMESPACE,
            method,
            args
          })
        })
      })

    // Direct API still rejects companion windows and stale frame tokens.
    expect(
      leaseRegistry.acquireOrRefreshDirtyLease({
        ownerWindowId: 'win_companion_1',
        platform: 'linux',
        worktreeId: 'wt-1',
        fileId: 'f1',
        filePath: '/repo/a.ts',
        relativePath: 'a.ts'
      })
    ).toBeNull()
    expect(
      leaseRegistry.acquireOrRefreshDirtyLease({
        ownerWindowId: 'win_aux_1',
        ownerFrameToken: 'stale-frame',
        platform: 'linux',
        worktreeId: 'wt-1',
        fileId: 'f1',
        filePath: '/repo/a.ts',
        relativePath: 'a.ts'
      })
    ).toBeNull()

    // RPC acquireOrRefresh from win_aux_1 attempting to spoof win_primary MUST stamp win_aux_1.
    const acquireRes = await sendMainRpc(aux1, 'call-acq-1', 'acquireOrRefresh', [
      {
        ownerWindowId: 'win_primary',
        ownerSlotKey: 'primary',
        ownerFrameToken: 'frame-primary-1',
        platform: 'linux',
        worktreeId: 'wt-1',
        fileId: 'f-rpc',
        filePath: '/repo/rpc.ts',
        relativePath: 'rpc.ts'
      }
    ])
    expect(acquireRes).toEqual({
      kind: 'rpc-response',
      callId: 'call-acq-1',
      ok: true,
      result: {
        comparableKey: 'local::/repo/rpc.ts',
        ownerWindowId: 'win_aux_1',
        ownerSlotKey: 'right-sidebar',
        ownerFrameToken: 'frame-aux-1',
        worktreeId: 'wt-1',
        fileId: 'f-rpc',
        filePath: '/repo/rpc.ts',
        relativePath: 'rpc.ts',
        updatedAt: 80_000
      }
    })

    // RPC release from win_primary attempting to spoof ownerWindowId='win_aux_1' MUST fail.
    const forgedReleaseRes = await sendMainRpc(primary, 'call-rel-forged', 'release', [
      {
        ownerWindowId: 'win_aux_1',
        ownerFrameToken: 'frame-aux-1',
        comparableKey: 'local::/repo/rpc.ts'
      }
    ])
    expect(forgedReleaseRes).toEqual({
      kind: 'rpc-response',
      callId: 'call-rel-forged',
      ok: true,
      result: false
    })
    expect(leaseRegistry.getDirtyLease('local::/repo/rpc.ts')?.ownerWindowId).toBe('win_aux_1')

    // Authenticated event from win_aux_1 attempting to spoof win_primary also stamps win_aux_1.
    delivered.set('win_primary', [])
    hub.handleIncomingEnvelope(aux1.webContents, {
      messageId: 'evt-lease-1',
      senderWindowId: 'win_primary',
      senderSlotKey: 'primary',
      target: { kind: 'main' },
      serializedPayload: devalueStringify({
        kind: 'event',
        topic: DIRTY_BUFFER_LEASE_ACQUIRE_TOPIC,
        payload: {
          ownerWindowId: 'win_primary',
          ownerSlotKey: 'primary',
          platform: 'linux',
          worktreeId: 'wt-1',
          fileId: 'f-bus',
          filePath: '/repo/bus.ts',
          relativePath: 'bus.ts'
        }
      })
    })
    const getRes = await sendMainRpc(primary, 'call-get-1', 'get', ['local::/repo/bus.ts'])
    expect(getRes).toEqual({
      kind: 'rpc-response',
      callId: 'call-get-1',
      ok: true,
      result: {
        comparableKey: 'local::/repo/bus.ts',
        ownerWindowId: 'win_aux_1',
        ownerSlotKey: 'right-sidebar',
        ownerFrameToken: 'frame-aux-1',
        worktreeId: 'wt-1',
        fileId: 'f-bus',
        filePath: '/repo/bus.ts',
        relativePath: 'bus.ts',
        updatedAt: 80_000
      }
    })

    // Legitimate owner releasing its own lease via RPC succeeds.
    const ownReleaseRes = await sendMainRpc(aux1, 'call-rel-own', 'release', [
      { comparableKey: 'local::/repo/rpc.ts' }
    ])
    expect(ownReleaseRes).toEqual({
      kind: 'rpc-response',
      callId: 'call-rel-own',
      ok: true,
      result: true
    })
    expect(leaseRegistry.getDirtyLease('local::/repo/rpc.ts')).toBeNull()

    unbind()
    leaseRegistry.dispose()
    hub.dispose()
  })
})
