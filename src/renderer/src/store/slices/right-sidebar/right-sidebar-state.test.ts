import { afterEach, describe, expect, it } from 'vitest'
import type { RightSidebarRouteIntent } from '../../../../../shared/multi-window/window-bus-protocol'
import { installLoopbackWindowBusForTests } from '@/window-bus/window-bus-client'
import { RIGHT_SIDEBAR_PRIMARY_DELEGATION_HANDLERS } from '@/window-bus/right-sidebar-cross-window-delegation'
import { RIGHT_SIDEBAR_DELEGATION_NAMESPACE } from '@/window-bus/right-sidebar-delegation-types'
import {
  subscribeWindowTopologyUpdates,
  useWindowTopologyStore
} from '@/window-bus/window-topology-store'
import { createTestStore as createTestAppStore } from '../../testing/app-store-test-fixture'
import { makePersistedUI } from '../ui/ui-slice-test-harness'
import {
  RIGHT_SIDEBAR_APPLY_INTENT_TOPIC,
  isRightSidebarRouteIntent,
  subscribeAuxiliaryRightSidebarRouteIntents
} from './right-sidebar-route-intent'

const cleanupCallbacks: (() => void)[] = []

afterEach(() => {
  for (const cleanup of cleanupCallbacks.splice(0).toReversed()) {
    cleanup()
  }
  useWindowTopologyStore.getState().resetTopology()
})

describe('Right sidebar dock mode and single-seam cross-window routing', () => {
  it('keeps primary rightSidebarOpen false when detached and forwards every route intent over Loopback WindowBus', async () => {
    const loopback = installLoopbackWindowBusForTests()
    cleanupCallbacks.push(loopback.restore)

    const auxClient = loopback.cluster.addPeer({
      windowId: 'win_aux_right',
      role: 'auxiliary-workbench',
      slotKey: 'right-sidebar',
      surfaceKind: 'right-sidebar'
    })

    const received: RightSidebarRouteIntent[] = []
    cleanupCallbacks.push(
      auxClient.subscribeWindowEvent(RIGHT_SIDEBAR_APPLY_INTENT_TOPIC, (payload) => {
        if (isRightSidebarRouteIntent(payload)) {
          received.push(payload)
        }
      })
    )

    const store = createTestAppStore()
    store.getState().setRightSidebarOpen(true)
    store.getState().setRightSidebarEffectiveTab('explorer')
    expect(store.getState().rightSidebarOpen).toBe(true)

    store.getState().markRightSidebarDetached({
      windowId: 'win_aux_right',
      slotKey: 'right-sidebar'
    })
    expect(store.getState().rightSidebarDockMode).toEqual({
      kind: 'detached',
      windowId: 'win_aux_right',
      slotKey: 'right-sidebar'
    })
    expect(store.getState().rightSidebarOpen).toBe(false)
    expect(store.getState().rightSidebarEffectiveTab).toBeNull()

    store.getState().toggleRightSidebar()
    store.getState().setRightSidebarOpen(true)
    store.getState().setRightSidebarOpen(false)
    store.getState().setRightSidebarTab('source-control')
    store.getState().setRightSidebarTab('vault', { focusVaultSearch: true })
    store.getState().setRightSidebarExplorerView('files')
    store.getState().showRightSidebarFiles()
    store.getState().showRightSidebarSearch()
    store.getState().showRightSidebarSearch({ query: 'useAppStore' })
    store.getState().showRightSidebarSearch({ includePattern: 'src/**' })
    store.getState().showAiVaultSearch()
    store.getState().revealInExplorer('wt-1', '/repo/src/index.ts')

    await Promise.resolve()

    expect(store.getState().rightSidebarOpen).toBe(false)
    expect(store.getState().rightSidebarEffectiveTab).toBeNull()
    expect(store.getState().pendingExplorerReveal).toBeNull()
    expect(received).toEqual([
      { kind: 'open' },
      { kind: 'open' },
      { kind: 'set-tab', tab: 'source-control' },
      { kind: 'focus-ai-vault-search' },
      { kind: 'set-explorer-view', view: 'files' },
      { kind: 'set-explorer-view', view: 'files' },
      { kind: 'focus-search' },
      { kind: 'focus-search', query: 'useAppStore' },
      { kind: 'focus-search', includePattern: 'src/**' },
      { kind: 'focus-ai-vault-search' },
      { kind: 'reveal-file', filePath: '/repo/src/index.ts', worktreeId: 'wt-1' }
    ])
  })

  it('applies forwarded route intents onto the detached auxiliary store over Loopback WindowBus', async () => {
    const loopback = installLoopbackWindowBusForTests()
    cleanupCallbacks.push(loopback.restore)

    const auxClient = loopback.cluster.addPeer({
      windowId: 'win_aux_right',
      role: 'auxiliary-workbench',
      slotKey: 'right-sidebar',
      surfaceKind: 'right-sidebar'
    })

    const primaryStore = createTestAppStore()
    const auxStore = createTestAppStore()
    auxStore.setState({ activeWorktreeId: 'wt-1', rightSidebarOpen: false })

    cleanupCallbacks.push(
      subscribeAuxiliaryRightSidebarRouteIntents({
        getTarget: () => auxStore.getState(),
        client: auxClient
      })
    )

    primaryStore.getState().markRightSidebarDetached({
      windowId: 'win_aux_right',
      slotKey: 'right-sidebar'
    })

    primaryStore.getState().toggleRightSidebar()
    await Promise.resolve()
    expect(primaryStore.getState().rightSidebarOpen).toBe(false)
    expect(auxStore.getState().rightSidebarOpen).toBe(true)

    primaryStore.getState().showRightSidebarSearch({ query: 'needle', includePattern: 'src/**' })
    await Promise.resolve()
    expect(primaryStore.getState().rightSidebarOpen).toBe(false)
    expect(auxStore.getState().rightSidebarTab).toBe('explorer')
    expect(auxStore.getState().fileSearchStateByWorktree['wt-1']).toMatchObject({
      query: 'needle',
      includePattern: 'src/**',
      seedKind: 'query'
    })

    primaryStore.getState().setRightSidebarTab('checks')
    await Promise.resolve()
    expect(auxStore.getState().rightSidebarTab).toBe('checks')

    primaryStore.getState().showAiVaultSearch()
    await Promise.resolve()
    expect(auxStore.getState().rightSidebarTab).toBe('vault')
    expect(auxStore.getState().aiVaultSearchFocusRequested).toBe(true)

    primaryStore.getState().revealInExplorer('wt-1', '/repo/src/main.ts')
    await Promise.resolve()
    expect(primaryStore.getState().pendingExplorerReveal).toBeNull()
    expect(auxStore.getState().rightSidebarTab).toBe('explorer')
    expect(auxStore.getState().pendingExplorerReveal).toMatchObject({
      worktreeId: 'wt-1',
      filePath: '/repo/src/main.ts'
    })
  })

  it('reconciles persisted detachedWindows on cold-start hydration and restores inline docking on markRightSidebarDocked', async () => {
    const loopback = installLoopbackWindowBusForTests()
    cleanupCallbacks.push(loopback.restore)

    const auxClient = loopback.cluster.addPeer({
      windowId: 'win_restored_right',
      role: 'auxiliary-workbench',
      slotKey: 'right-sidebar',
      surfaceKind: 'right-sidebar'
    })

    const receivedAfterRedock: RightSidebarRouteIntent[] = []
    cleanupCallbacks.push(
      auxClient.subscribeWindowEvent(RIGHT_SIDEBAR_APPLY_INTENT_TOPIC, (payload) => {
        if (isRightSidebarRouteIntent(payload)) {
          receivedAfterRedock.push(payload)
        }
      })
    )

    const persistedDetachedUI = makePersistedUI({
      rightSidebarOpen: true,
      detachedWindows: {
        'right-sidebar': {
          slotKey: 'right-sidebar',
          surfaceKind: 'right-sidebar'
        }
      }
    })

    const store = createTestAppStore()
    store.getState().hydratePersistedUI(persistedDetachedUI, 'startup')

    expect(store.getState().rightSidebarOpen).toBe(false)
    expect(store.getState().rightSidebarDockMode).toEqual({
      kind: 'detached',
      windowId: 'win_detached_right_sidebar',
      slotKey: 'right-sidebar'
    })

    useWindowTopologyStore.getState().applyTopologySnapshot({
      windows: [
        { windowId: 'win_primary', role: 'primary', slotKey: 'primary', surfaceKind: null },
        {
          windowId: 'win_restored_right',
          role: 'auxiliary-workbench',
          slotKey: 'right-sidebar',
          surfaceKind: 'right-sidebar'
        }
      ]
    })
    store.getState().reconcileRightSidebarDockModeWithPersistedUI(persistedDetachedUI)

    expect(store.getState().rightSidebarOpen).toBe(false)
    expect(store.getState().rightSidebarDockMode).toEqual({
      kind: 'detached',
      windowId: 'win_restored_right',
      slotKey: 'right-sidebar'
    })

    store.getState().markRightSidebarDocked()
    expect(store.getState().rightSidebarDockMode).toEqual({ kind: 'docked' })
    expect(store.getState().rightSidebarOpen).toBe(true)

    store.getState().toggleRightSidebar()
    await Promise.resolve()
    expect(store.getState().rightSidebarOpen).toBe(false)
    expect(receivedAfterRedock).toEqual([])
  })

  it('restores docked mode immediately when the live right-sidebar auxiliary window closes even with stale persisted detachedWindows', async () => {
    const loopback = installLoopbackWindowBusForTests()
    cleanupCallbacks.push(loopback.restore)

    const persistedDetachedUI = makePersistedUI({
      rightSidebarOpen: true,
      detachedWindows: {
        'right-sidebar': {
          slotKey: 'right-sidebar',
          surfaceKind: 'right-sidebar'
        }
      }
    })

    const store = createTestAppStore()
    store.getState().hydratePersistedUI(persistedDetachedUI, 'startup')

    useWindowTopologyStore.getState().applyTopologySnapshot({
      windows: [
        { windowId: 'win_primary', role: 'primary', slotKey: 'primary', surfaceKind: null },
        {
          windowId: 'win_live_right',
          role: 'auxiliary-workbench',
          slotKey: 'right-sidebar',
          surfaceKind: 'right-sidebar'
        }
      ]
    })
    store.getState().reconcileRightSidebarDockModeWithTopology()
    expect(store.getState().rightSidebarDockMode).toEqual({
      kind: 'detached',
      windowId: 'win_live_right',
      slotKey: 'right-sidebar'
    })
    expect(store.getState().rightSidebarOpen).toBe(false)

    useWindowTopologyStore.getState().applyTopologySnapshot({
      windows: [{ windowId: 'win_primary', role: 'primary', slotKey: 'primary', surfaceKind: null }]
    })
    store.getState().reconcileRightSidebarDockModeWithTopology()

    expect(store.getState().rightSidebarDockMode).toEqual({ kind: 'docked' })
    expect(store.getState().rightSidebarOpen).toBe(false)

    store.getState().reconcileRightSidebarDockModeWithPersistedUI(persistedDetachedUI)
    store.getState().hydratePersistedUI(persistedDetachedUI, 'sync')
    expect(store.getState().rightSidebarDockMode).toEqual({ kind: 'docked' })

    store.getState().toggleRightSidebar()
    await Promise.resolve()
    expect(store.getState().rightSidebarOpen).toBe(true)
  })

  it('ignores persisted detachedWindows when multi-window detaching is disabled (canDetachWindows === false)', () => {
    const hadWindow = 'window' in globalThis
    const previousWindow = Reflect.get(globalThis, 'window')
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        api: {
          ui: {
            set: () => Promise.resolve()
          },
          windows: {
            bootstrap: {
              windowId: 'win_primary',
              role: 'primary',
              slotKey: 'primary',
              surfaceKind: null
            },
            canDetachWindows: false
          }
        }
      }
    })
    cleanupCallbacks.push(() => {
      if (hadWindow) {
        Object.defineProperty(globalThis, 'window', {
          configurable: true,
          writable: true,
          value: previousWindow
        })
      } else {
        Reflect.deleteProperty(globalThis, 'window')
      }
    })

    const persistedDetachedUI = makePersistedUI({
      rightSidebarOpen: true,
      detachedWindows: {
        'right-sidebar': {
          slotKey: 'right-sidebar',
          surfaceKind: 'right-sidebar'
        }
      }
    })

    const store = createTestAppStore()
    store.getState().hydratePersistedUI(persistedDetachedUI, 'startup')

    expect(store.getState().rightSidebarDockMode).toEqual({ kind: 'docked' })
    expect(store.getState().rightSidebarOpen).toBe(true)
  })

  it('preserves pending cold-start detach before settle and docks back deterministically if getSnapshot fails with no live auxiliary window', async () => {
    const loopback = installLoopbackWindowBusForTests()
    cleanupCallbacks.push(loopback.restore)

    cleanupCallbacks.push(
      loopback.cluster.registerMainHandler('windowTopology', {
        getSnapshot: () => {
          throw new Error('simulated main topology failure')
        }
      })
    )

    const persistedDetachedUI = makePersistedUI({
      rightSidebarOpen: true,
      detachedWindows: {
        'right-sidebar': {
          slotKey: 'right-sidebar',
          surfaceKind: 'right-sidebar'
        }
      }
    })

    const store = createTestAppStore()
    store.getState().hydratePersistedUI(persistedDetachedUI, 'startup')
    cleanupCallbacks.push(subscribeWindowTopologyUpdates(loopback.primaryClient))
    await Promise.resolve()
    await Promise.resolve()

    expect(useWindowTopologyStore.getState().hasSnapshot).toBe(true)
    expect(useWindowTopologyStore.getState().coldStartRestoreSettled).toBe(false)

    // Re-hydrating before the cold-start restore window settles must not prematurely dock.
    store.getState().reconcileRightSidebarDockModeWithPersistedUI(persistedDetachedUI)
    expect(store.getState().rightSidebarDockMode).toEqual({
      kind: 'detached',
      windowId: 'win_detached_right_sidebar',
      slotKey: 'right-sidebar'
    })

    // Once cold-start settle completes with no restored auxiliary window, primary docks back cleanly.
    useWindowTopologyStore.getState().markColdStartRestoreSettled()
    store.getState().reconcileRightSidebarDockModeWithTopology()
    expect(store.getState().rightSidebarDockMode).toEqual({ kind: 'docked' })
    expect(store.getState().rightSidebarOpen).toBe(false)
  })

  it('rejects malformed payloads and unknown primary workspaces in primary delegation RPC handlers', async () => {
    const loopback = installLoopbackWindowBusForTests()
    cleanupCallbacks.push(loopback.restore)

    const auxClient = loopback.cluster.addPeer({
      windowId: 'win_aux_right',
      role: 'auxiliary-workbench',
      slotKey: 'right-sidebar',
      surfaceKind: 'right-sidebar'
    })

    cleanupCallbacks.push(
      loopback.primaryClient.registerWindowRpcHandlers(
        RIGHT_SIDEBAR_DELEGATION_NAMESPACE,
        RIGHT_SIDEBAR_PRIMARY_DELEGATION_HANDLERS
      )
    )

    const unsafeUrlResult = await auxClient.callWindowRpc(
      { kind: 'unicast', windowId: 'win_primary' },
      RIGHT_SIDEBAR_DELEGATION_NAMESPACE,
      'openWorkspaceUrlInBrowser',
      [{ workspaceId: 'wt-1', url: 'javascript:alert(1)' }]
    )
    expect(unsafeUrlResult).toMatchObject({ ok: false })

    const unknownWorkspaceTerminalResult = await auxClient.callWindowRpc(
      { kind: 'unicast', windowId: 'win_primary' },
      RIGHT_SIDEBAR_DELEGATION_NAMESPACE,
      'openTerminalAtPath',
      [{ worktreeId: 'wt-missing', startupCwd: '/tmp' }]
    )
    expect(unknownWorkspaceTerminalResult).toMatchObject({ ok: false })

    const malformedPromptResult = await auxClient.callWindowRpc(
      { kind: 'unicast', windowId: 'win_primary' },
      RIGHT_SIDEBAR_DELEGATION_NAMESPACE,
      'launchAgentPrompt',
      [{ agent: 'not-a-real-agent', worktreeId: 'wt-1', prompt: '' }]
    )
    expect(malformedPromptResult).toMatchObject({ ok: false })
  })
})
