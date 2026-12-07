import { create } from 'zustand'
import {
  isDetachedSurfaceKind,
  isOrcaWindowId,
  isWindowRole,
  isWindowSlotKey,
  type DetachedSurfaceKind,
  type OrcaWindowId,
  type WindowRole,
  type WindowSlotKey
} from '../../../shared/multi-window/window-descriptor-types'
import { callWindowRpc, subscribeWindowEvent, type WindowBusClient } from './window-bus-client'

export const WINDOW_TOPOLOGY_CHANGED_TOPIC = 'windowTopology.changed'

export type WindowTopologyEntry = {
  readonly windowId: OrcaWindowId
  readonly role: WindowRole
  readonly slotKey: WindowSlotKey
  readonly surfaceKind: DetachedSurfaceKind | null
}

export type WindowTopologySnapshot = {
  readonly windows: readonly WindowTopologyEntry[]
}

export type WindowTopologyState = {
  windowsById: Partial<Record<OrcaWindowId, WindowTopologyEntry>>
  detachedWindowBySurfaceKind: Partial<Record<DetachedSurfaceKind, WindowTopologyEntry>>
  isSurfaceDetached: (surfaceKind: DetachedSurfaceKind) => boolean
  applyTopologySnapshot: (snapshot: WindowTopologySnapshot) => void
  resetTopology: () => void
}

function isWindowTopologyEntry(value: unknown): value is WindowTopologyEntry {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  return (
    'windowId' in value &&
    isOrcaWindowId(value.windowId) &&
    'role' in value &&
    isWindowRole(value.role) &&
    'slotKey' in value &&
    isWindowSlotKey(value.slotKey) &&
    'surfaceKind' in value &&
    (value.surfaceKind === null || isDetachedSurfaceKind(value.surfaceKind))
  )
}

export function isWindowTopologySnapshot(value: unknown): value is WindowTopologySnapshot {
  return (
    typeof value === 'object' &&
    value !== null &&
    'windows' in value &&
    Array.isArray(value.windows) &&
    value.windows.every(isWindowTopologyEntry)
  )
}

function indexTopologySnapshot(snapshot: WindowTopologySnapshot): {
  windowsById: Partial<Record<OrcaWindowId, WindowTopologyEntry>>
  detachedWindowBySurfaceKind: Partial<Record<DetachedSurfaceKind, WindowTopologyEntry>>
} {
  const windowsById: Partial<Record<OrcaWindowId, WindowTopologyEntry>> = {}
  const detachedWindowBySurfaceKind: Partial<Record<DetachedSurfaceKind, WindowTopologyEntry>> = {}
  for (const entry of snapshot.windows) {
    windowsById[entry.windowId] = entry
    if (entry.role === 'auxiliary-workbench' && entry.surfaceKind !== null) {
      detachedWindowBySurfaceKind[entry.surfaceKind] = entry
    }
  }
  return { windowsById, detachedWindowBySurfaceKind }
}

export const useWindowTopologyStore = create<WindowTopologyState>((set, get) => ({
  windowsById: {},
  detachedWindowBySurfaceKind: {},
  isSurfaceDetached: (surfaceKind) => get().detachedWindowBySurfaceKind[surfaceKind] !== undefined,
  applyTopologySnapshot: (snapshot) => {
    set(indexTopologySnapshot(snapshot))
  },
  resetTopology: () => {
    set({ windowsById: {}, detachedWindowBySurfaceKind: {} })
  }
}))

export function subscribeWindowTopologyUpdates(client?: WindowBusClient): () => void {
  let active = true
  let receivedLiveUpdate = false
  const applyIfValid = (payload: unknown): void => {
    if (active && isWindowTopologySnapshot(payload)) {
      useWindowTopologyStore.getState().applyTopologySnapshot(payload)
    }
  }
  const onLiveUpdate = (payload: unknown): void => {
    if (active && isWindowTopologySnapshot(payload)) {
      receivedLiveUpdate = true
      useWindowTopologyStore.getState().applyTopologySnapshot(payload)
    }
  }
  const unsubscribe = client
    ? client.subscribeWindowEvent(WINDOW_TOPOLOGY_CHANGED_TOPIC, onLiveUpdate)
    : subscribeWindowEvent(WINDOW_TOPOLOGY_CHANGED_TOPIC, onLiveUpdate)

  const snapshotPromise = client
    ? client.callWindowRpc({ kind: 'main' }, 'windowTopology', 'getSnapshot', [])
    : callWindowRpc({ kind: 'main' }, 'windowTopology', 'getSnapshot', [])

  void snapshotPromise
    .then((snapshot) => {
      // Do not overwrite fresher topology broadcasts that arrived while initial fetch was in flight.
      if (!receivedLiveUpdate) {
        applyIfValid(snapshot)
      }
    })
    .catch(() => undefined)

  return () => {
    active = false
    unsubscribe()
  }
}
