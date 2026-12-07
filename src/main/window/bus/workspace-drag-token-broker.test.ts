import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceDragTokenRecord } from '../../../shared/multi-window/window-bus-protocol'
import { createManagedWindowRegistry } from '../registry/managed-window-registry'
import {
  createTestManagedWindow,
  type TestManagedWindow
} from '../registry/testing/test-managed-window'
import {
  createWorkspaceDragTokenBroker,
  WORKSPACE_DRAG_TOKEN_TTL_MS
} from './workspace-drag-token-broker'

function createBrokerHarness() {
  const registry = createManagedWindowRegistry<TestManagedWindow>()
  const primary = createTestManagedWindow({
    browserWindowId: 1,
    webContentsId: 101,
    frameToken: 'frame-primary-1'
  })
  const aux = createTestManagedWindow({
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
    window: aux
  })
  registry.registerWindow({
    windowId: 'win_companion_1',
    role: 'companion',
    slotKey: 'primary',
    surfaceKind: null,
    window: companion
  })

  const syncedSnapshots: (readonly WorkspaceDragTokenRecord[])[] = []
  let tokenSeq = 0
  const broker = createWorkspaceDragTokenBroker({
    fromSender: (sender) => registry.fromSender(sender),
    broadcastDragTokens: (tokens) => {
      syncedSnapshots.push(tokens.map((item) => ({ ...item })))
    },
    onWindowGone: (listener) => registry.onWindowGone(listener),
    onFrameTokenRotated: (listener) => registry.onFrameTokenRotated(listener),
    createToken: () => `drag-token-${++tokenSeq}`
  })

  return {
    registry,
    broker,
    syncedSnapshots,
    primary,
    aux,
    companion,
    primaryEvent: { sender: primary.webContents, senderFrame: primary.webContents.mainFrame },
    auxEvent: { sender: aux.webContents, senderFrame: aux.webContents.mainFrame },
    companionEvent: { sender: companion.webContents, senderFrame: companion.webContents.mainFrame }
  }
}

describe('createWorkspaceDragTokenBroker', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(100_000)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('keeps an issued token present in the synced active snapshot before 30s', () => {
    const { broker, syncedSnapshots, auxEvent } = createBrokerHarness()

    const issued = broker.issueDragToken(auxEvent)
    expect(issued).toEqual({
      token: 'drag-token-1',
      issuedByWindowId: 'win_aux_1',
      expiresAt: 130_000
    })

    vi.advanceTimersByTime(WORKSPACE_DRAG_TOKEN_TTL_MS - 1)

    expect(syncedSnapshots).toEqual([
      [
        {
          token: 'drag-token-1',
          issuedByWindowId: 'win_aux_1',
          expiresAt: 130_000
        }
      ]
    ])
    expect(broker.listActiveDragTokens()).toEqual([
      {
        token: 'drag-token-1',
        issuedByWindowId: 'win_aux_1',
        expiresAt: 130_000
      }
    ])
    broker.dispose()
  })

  it('automatically expires and removes the token from synced snapshots at 30,000 ms', () => {
    const { broker, syncedSnapshots, auxEvent } = createBrokerHarness()

    broker.issueDragToken(auxEvent)
    vi.advanceTimersByTime(WORKSPACE_DRAG_TOKEN_TTL_MS)

    expect(syncedSnapshots).toEqual([
      [
        {
          token: 'drag-token-1',
          issuedByWindowId: 'win_aux_1',
          expiresAt: 130_000
        }
      ],
      []
    ])
    expect(broker.listActiveDragTokens()).toEqual([])
    broker.dispose()
  })

  it('immediately removes a token globally across synced snapshots on revokeDragToken', () => {
    const { broker, syncedSnapshots, auxEvent, primaryEvent } = createBrokerHarness()

    const issued = broker.issueDragToken(auxEvent)
    expect(issued?.token).toBe('drag-token-1')

    // Target window revoking on drop (or source window on dragend) clears the token immediately.
    broker.revokeDragToken(primaryEvent, 'drag-token-1')

    expect(syncedSnapshots).toEqual([
      [
        {
          token: 'drag-token-1',
          issuedByWindowId: 'win_aux_1',
          expiresAt: 130_000
        }
      ],
      []
    ])
    expect(broker.listActiveDragTokens()).toEqual([])

    // Advancing past the original TTL must not broadcast a duplicate expiry snapshot.
    vi.advanceTimersByTime(WORKSPACE_DRAG_TOKEN_TTL_MS + 1_000)
    expect(syncedSnapshots).toHaveLength(2)
    broker.dispose()
  })

  it('refuses non-workbench, unregistered, subframe, and webview senders without broadcasting', () => {
    const { broker, syncedSnapshots, primary, auxEvent, companionEvent } = createBrokerHarness()

    const unregisteredEvent = {
      sender: {
        id: 999,
        mainFrame: { frameToken: 'frame-unregistered' },
        isDestroyed: () => false,
        getType: () => 'window'
      },
      senderFrame: { frameToken: 'frame-unregistered' }
    }
    const webviewEvent = {
      sender: {
        id: primary.webContents.id,
        mainFrame: primary.webContents.mainFrame,
        isDestroyed: () => false,
        getType: () => 'webview'
      },
      senderFrame: primary.webContents.mainFrame
    }
    const subframeEvent = {
      sender: primary.webContents,
      senderFrame: { frameToken: 'frame-iframe-sub' }
    }
    const deadMainFrameEvent = {
      sender: {
        id: primary.webContents.id,
        mainFrame: null,
        isDestroyed: () => false,
        getType: () => 'window'
      },
      senderFrame: null
    }
    const missingGetTypeEvent = {
      sender: {
        id: primary.webContents.id,
        mainFrame: primary.webContents.mainFrame,
        isDestroyed: () => false
      },
      senderFrame: primary.webContents.mainFrame
    }
    const missingIsDestroyedEvent = {
      sender: {
        id: primary.webContents.id,
        mainFrame: primary.webContents.mainFrame,
        getType: () => 'window'
      },
      senderFrame: primary.webContents.mainFrame
    }
    const missingSenderFrameEvent = {
      sender: primary.webContents
    }

    expect(broker.issueDragToken(companionEvent)).toBeNull()
    expect(broker.issueDragToken(unregisteredEvent)).toBeNull()
    expect(broker.issueDragToken(webviewEvent)).toBeNull()
    expect(broker.issueDragToken(subframeEvent)).toBeNull()
    expect(broker.issueDragToken(deadMainFrameEvent)).toBeNull()
    expect(broker.issueDragToken(missingGetTypeEvent)).toBeNull()
    expect(broker.issueDragToken(missingIsDestroyedEvent)).toBeNull()
    expect(broker.issueDragToken(missingSenderFrameEvent)).toBeNull()
    expect(syncedSnapshots).toEqual([])

    // Untrusted senders also cannot revoke an active workbench drag token.
    broker.issueDragToken(auxEvent)
    broker.revokeDragToken(companionEvent, 'drag-token-1')
    broker.revokeDragToken(subframeEvent, 'drag-token-1')
    expect(broker.listActiveDragTokens()).toEqual([
      {
        token: 'drag-token-1',
        issuedByWindowId: 'win_aux_1',
        expiresAt: 130_000
      }
    ])
    broker.dispose()
  })

  it('revokes tokens issued by a window when that window closes', () => {
    const { broker, syncedSnapshots, primaryEvent, auxEvent, aux } = createBrokerHarness()

    broker.issueDragToken(primaryEvent)
    broker.issueDragToken(auxEvent)

    aux.destroyed = true
    aux.webContents.destroyed = true
    aux.emitWindowEvent('closed')

    expect(broker.listActiveDragTokens()).toEqual([
      {
        token: 'drag-token-1',
        issuedByWindowId: 'win_primary',
        expiresAt: 130_000
      }
    ])
    expect(syncedSnapshots.at(-1)).toEqual([
      {
        token: 'drag-token-1',
        issuedByWindowId: 'win_primary',
        expiresAt: 130_000
      }
    ])
    broker.dispose()
  })
})
