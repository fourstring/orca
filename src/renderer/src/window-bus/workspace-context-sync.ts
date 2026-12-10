import { create } from 'zustand'
import { persistedUIValuesEqual } from '../../../shared/collections/persisted-ui-equality'
import * as execHost from '../../../shared/execution-host/execution-host'
import { normalizeAuxiliaryWorkspaceBinding } from '../../../shared/multi-window/auxiliary-window-ui-normalization'
import type { WorkspaceContextChangedPayload } from '../../../shared/multi-window/window-bus-protocol'
import type * as winTypes from '../../../shared/multi-window/window-descriptor-types'
import * as bindingMachine from '../../../shared/multi-window/workspace-context-binding'
import { selectWorktreeCreationSurfaceShown } from '@/lib/workspace/creation/worktree-creation-surface'
import { useAppStore } from '@/store/index'
import type { AppState } from '@/store/types'
import {
  collectValidAuxiliaryCatalogIds,
  hasAuxiliaryCatalogChanged
} from './auxiliary-workspace-catalog-validity'
import { getDefaultWindowBusClient, type WindowBusClient } from './window-bus-client'
import * as topologyStore from './window-topology-store'

export const WORKSPACE_CONTEXT_RPC_NAMESPACE = 'workspaceContext'
export const WORKSPACE_CONTEXT_ACTIVE_CHANGED_TOPIC = 'workspaceContext.activeChanged'

export type AuxiliaryWorkspaceSyncStoreState = {
  context: bindingMachine.AuxiliaryWorkspaceContextState
  primaryReadyWorktreeId: string | null
  primaryReadyExecutionHostId: string | null
  receivedLivePrimaryContext: boolean
  seededFromStartup: boolean
}

export const useAuxiliaryWorkspaceContextStore = create<AuxiliaryWorkspaceSyncStoreState>(() => ({
  context: {
    binding: { mode: 'follow' },
    effectiveWorktreeId: null,
    effectiveExecutionHostId: null
  },
  primaryReadyWorktreeId: null,
  primaryReadyExecutionHostId: null,
  receivedLivePrimaryContext: false,
  seededFromStartup: false
}))

export const isWorkspaceContextChangedPayload = (v: unknown): v is WorkspaceContextChangedPayload =>
  typeof v === 'object' &&
  v !== null &&
  'activeWorktreeId' in v &&
  (typeof v.activeWorktreeId === 'string' || v.activeWorktreeId === null) &&
  'executionHostId' in v &&
  (typeof v.executionHostId === 'string' || v.executionHostId === null) &&
  'creationSurfaceShown' in v &&
  typeof v.creationSurfaceShown === 'boolean'

export const readPrimaryWorkspaceContextSnapshot = (
  s: AppState
): WorkspaceContextChangedPayload => ({
  activeWorktreeId: s.activeWorktreeId,
  executionHostId: s.activeWorkspaceExecutionHostId,
  creationSurfaceShown: selectWorktreeCreationSurfaceShown(s)
})

/** Primary-window effect broadcasting workspace context changes and answering snapshot queries. */
export function startPrimaryWorkspaceContextPublisher(
  options: { client?: WindowBusClient } = {}
): () => void {
  const client = options.client ?? getDefaultWindowBusClient()
  const stopRpc = client.registerWindowRpcHandlers(WORKSPACE_CONTEXT_RPC_NAMESPACE, {
    getActiveSnapshot: () => readPrimaryWorkspaceContextSnapshot(useAppStore.getState())
  })
  let last = readPrimaryWorkspaceContextSnapshot(useAppStore.getState())
  const emit = (target: Parameters<WindowBusClient['emitWindowEvent']>[0], p = last): void =>
    client.emitWindowEvent(target, WORKSPACE_CONTEXT_ACTIVE_CHANGED_TOPIC, p)
  emit({ kind: 'broadcast', excludeSelf: true })

  const stopStore = useAppStore.subscribe((state) => {
    const next = readPrimaryWorkspaceContextSnapshot(state)
    if (!persistedUIValuesEqual(next, last)) {
      last = next
      emit({ kind: 'broadcast', excludeSelf: true }, next)
    }
  })

  let greeted = new Set<winTypes.OrcaWindowId>(
    Object.values(topologyStore.useWindowTopologyStore.getState().windowsById).flatMap((e) =>
      e?.role === 'auxiliary-workbench' ? [e.windowId] : []
    )
  )
  const stopTopology = topologyStore.useWindowTopologyStore.subscribe((topology) => {
    const live = new Set<winTypes.OrcaWindowId>(
      Object.values(topology.windowsById).flatMap((e) =>
        e?.role === 'auxiliary-workbench' ? [e.windowId] : []
      )
    )
    live.forEach((id) => {
      if (!greeted.has(id)) {
        emit(
          { kind: 'unicast', windowId: id },
          readPrimaryWorkspaceContextSnapshot(useAppStore.getState())
        )
      }
    })
    greeted = live
  })
  return () => [stopTopology, stopStore, stopRpc].forEach((stop) => stop())
}

export function commitAuxiliaryWorkspaceTransition(
  slotKey: winTypes.WindowSlotKey,
  prev: bindingMachine.AuxiliaryWorkspaceContextState,
  next: bindingMachine.AuxiliaryWorkspaceContextState,
  persistBinding: boolean,
  forceViewSync = false
): void {
  const targetChanged =
    next.effectiveWorktreeId !== prev.effectiveWorktreeId ||
    next.effectiveExecutionHostId !== prev.effectiveExecutionHostId
  const bindingChanged = !persistedUIValuesEqual(prev.binding, next.binding)
  if (targetChanged || bindingChanged) {
    useAuxiliaryWorkspaceContextStore.setState({ context: next })
  }
  if (targetChanged || forceViewSync) {
    const hostId = next.effectiveExecutionHostId
      ? execHost.parseExecutionHostId(next.effectiveExecutionHostId)?.id
      : undefined
    useAppStore
      .getState()
      .setActiveWorktree(next.effectiveWorktreeId, hostId, { auxiliaryViewOnly: true })
  }
  if (persistBinding && bindingChanged && slotKey !== 'primary') {
    void Promise.resolve(
      window.api?.windows?.patchAuxiliaryUI?.(slotKey, { workspaceBinding: next.binding })
    ).catch(() => undefined)
  }
}

export function seedAuxiliaryWorkspaceContextAtStartup(
  slotKey: winTypes.WindowSlotKey,
  binding: winTypes.AuxiliaryWorkspaceBinding | undefined,
  fallbackWorktreeId: string | null,
  fallbackHostId: string | null
): bindingMachine.AuxiliaryWorkspaceContextState {
  const cur = useAuxiliaryWorkspaceContextStore.getState()
  const pw = cur.receivedLivePrimaryContext ? cur.primaryReadyWorktreeId : fallbackWorktreeId
  const ph = cur.receivedLivePrimaryContext ? cur.primaryReadyExecutionHostId : fallbackHostId
  const next = bindingMachine.createAuxiliaryWorkspaceContextState(
    normalizeAuxiliaryWorkspaceBinding(binding),
    pw,
    ph
  )
  useAuxiliaryWorkspaceContextStore.setState({
    context: next,
    primaryReadyWorktreeId: pw,
    primaryReadyExecutionHostId: ph,
    seededFromStartup: true
  })
  commitAuxiliaryWorkspaceTransition(slotKey, cur.context, next, false, true)
  return next
}

const dispatchBinding = (
  slotKey: winTypes.WindowSlotKey,
  event: bindingMachine.AuxiliaryWorkspaceBindingEvent,
  persistBinding = true
): void => {
  const cur = useAuxiliaryWorkspaceContextStore.getState().context
  commitAuxiliaryWorkspaceTransition(
    slotKey,
    cur,
    bindingMachine.reconcileAuxiliaryWorkspaceBinding(cur, event),
    persistBinding
  )
}

export function pinAuxiliaryWorkspaceToWorktree(
  slotKey: winTypes.WindowSlotKey,
  worktreeId: string,
  executionHostId: string | null
): void {
  if (!useAuxiliaryWorkspaceContextStore.getState().seededFromStartup) {
    return
  }
  dispatchBinding(slotKey, { type: 'pin-worktree', worktreeId, executionHostId })
}

export function toggleAuxiliaryWorkspacePin(slotKey: winTypes.WindowSlotKey): void {
  const { context, primaryReadyWorktreeId, primaryReadyExecutionHostId, seededFromStartup } =
    useAuxiliaryWorkspaceContextStore.getState()
  if (!seededFromStartup) {
    return
  }
  if (context.binding.mode === 'pin') {
    dispatchBinding(slotKey, {
      type: 'unpin-to-follow',
      primaryActiveWorktreeId: primaryReadyWorktreeId,
      primaryExecutionHostId: primaryReadyExecutionHostId
    })
    return
  }
  const app = useAppStore.getState()
  const worktreeId = context.effectiveWorktreeId ?? app.activeWorktreeId
  const executionHostId =
    context.effectiveWorktreeId !== null
      ? context.effectiveExecutionHostId
      : app.activeWorkspaceExecutionHostId
  dispatchBinding(
    slotKey,
    worktreeId ? { type: 'pin-worktree', worktreeId, executionHostId } : { type: 'pin-current' }
  )
}

export function startAuxiliaryWorkspaceContextSync(
  slotKey: winTypes.WindowSlotKey,
  options: { client?: WindowBusClient } = {}
): () => void {
  const client = options.client ?? getDefaultWindowBusClient()
  let active = true
  let queriedId: winTypes.OrcaWindowId | null = null

  const applyPrimary = (p: WorkspaceContextChangedPayload): void => {
    if (!active) {
      return
    }
    const prev = useAuxiliaryWorkspaceContextStore.getState()
    const nextReady =
      p.creationSurfaceShown && prev.primaryReadyWorktreeId !== null
        ? {}
        : {
            primaryReadyWorktreeId: p.activeWorktreeId,
            primaryReadyExecutionHostId: p.executionHostId
          }
    useAuxiliaryWorkspaceContextStore.setState({ receivedLivePrimaryContext: true, ...nextReady })
    if (!prev.seededFromStartup) {
      return
    }
    dispatchBinding(slotKey, { type: 'primary-active-changed', ...p }, false)
  }

  const stopEvent = client.subscribeWindowEvent(WORKSPACE_CONTEXT_ACTIVE_CHANGED_TOPIC, (p) => {
    if (isWorkspaceContextChangedPayload(p)) {
      applyPrimary(p)
    }
  })
  const stopTopology = topologyStore.subscribeWindowTopologyUpdates(client)
  const queryPrimary = (t: topologyStore.WindowTopologyState): void => {
    const id = Object.values(t.windowsById).find((e) => e?.role === 'primary')?.windowId ?? null
    const live = useAuxiliaryWorkspaceContextStore.getState().receivedLivePrimaryContext
    if (!active || live || !id || id === queriedId) {
      return
    }
    queriedId = id
    void client
      .callWindowRpc(
        { kind: 'unicast', windowId: id },
        WORKSPACE_CONTEXT_RPC_NAMESPACE,
        'getActiveSnapshot',
        []
      )
      .then(
        (r) =>
          !useAuxiliaryWorkspaceContextStore.getState().receivedLivePrimaryContext &&
          isWorkspaceContextChangedPayload(r) &&
          applyPrimary(r)
      )
      .catch(() => {
        if (queriedId === id) {
          queriedId = null
        }
      })
  }
  queryPrimary(topologyStore.useWindowTopologyStore.getState())
  const stopTopologyWatch = topologyStore.useWindowTopologyStore.subscribe(queryPrimary)

  const reconcileCatalog = (state: AppState): void => {
    const syncState = useAuxiliaryWorkspaceContextStore.getState()
    if (
      !active ||
      !syncState.seededFromStartup ||
      !state.workspaceSessionReady ||
      !state.startupWorktreeRefreshCompleted
    ) {
      return
    }
    const { context, primaryReadyWorktreeId, primaryReadyExecutionHostId } = syncState
    const pinnedHost = context.binding.mode === 'pin' ? context.binding.executionHostId : null
    dispatchBinding(slotKey, {
      type: 'catalog-reconciled',
      ...collectValidAuxiliaryCatalogIds(state, context.binding, [
        pinnedHost,
        context.effectiveExecutionHostId
      ]),
      primaryActiveWorktreeId: primaryReadyWorktreeId,
      primaryExecutionHostId: primaryReadyExecutionHostId
    })
  }
  reconcileCatalog(useAppStore.getState())
  const stopCatalog = useAppStore.subscribe(
    (s, p) => hasAuxiliaryCatalogChanged(s, p) && reconcileCatalog(s)
  )
  return () => {
    active = false
    ;[stopCatalog, stopTopologyWatch, stopTopology, stopEvent].forEach((stop) => stop())
  }
}
