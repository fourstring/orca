import { useEffect, useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { persistedUIValuesEqual } from '../../../../shared/collections/persisted-ui-equality'
import { normalizeAuxiliaryWindowChromeState } from '../../../../shared/multi-window/auxiliary-window-ui-normalization'
import { partitionAuxiliaryPersistedUIDiff } from '../../../../shared/multi-window/persisted-ui-field-scope'
import type {
  AuxiliaryWindowChromeState,
  AuxiliaryWorkspaceBinding,
  WindowSlotKey
} from '../../../../shared/multi-window/window-descriptor-types'
import type { PersistedUIState } from '../../../../shared/orca-profiles/persisted-ui-state-types'
import { useAppStore } from '../../store/index'
import {
  capturePersistedUIWriteBaseline,
  diffPersistedUIWriteFields,
  diffWorktreeKeyedUIPreferencePatches,
  PERSISTED_UI_WRITE_BASELINE_FIELDS,
  type PersistedUIWriteBaseline
} from '../../store/slices/ui/persisted-ui-write-baseline'
import { noteWorktreeKeyedPatchInFlight } from '../../store/slices/ui/worktree-keyed-ui-write-rebase'

export type UseAuxiliaryPersistedUIWriterOptions = {
  slotKey?: WindowSlotKey
  workspaceBinding?: AuxiliaryWorkspaceBinding
}

type BindingRefs = {
  latest: AuxiliaryWorkspaceBinding | undefined
  baseline: AuxiliaryWorkspaceBinding | undefined
}

function assignField<K extends keyof PersistedUIWriteBaseline>(
  target: Partial<PersistedUIWriteBaseline>,
  field: K,
  value: PersistedUIWriteBaseline[K] | undefined
): void {
  if (value !== undefined) {
    target[field] = value
  }
}

function pendingBindingOf(refs: BindingRefs): AuxiliaryWorkspaceBinding | undefined {
  return refs.latest && refs.baseline && !persistedUIValuesEqual(refs.latest, refs.baseline)
    ? refs.latest
    : undefined
}

function buildWritePlan(bindingRefs: BindingRefs) {
  const state = useAppStore.getState()
  const baseline = state.persistedUIWriteBaseline
  if (!baseline) {
    return null
  }
  const changed = diffPersistedUIWriteFields(capturePersistedUIWriteBaseline(state), baseline)
  const bindingUpdate = pendingBindingOf(bindingRefs)
  const { uiSetPatch, worktreeKeyedFieldsChanged, auxiliaryLocalPatch } =
    partitionAuxiliaryPersistedUIDiff(changed)
  const allowed = new Set<string>([
    ...Object.keys(uiSetPatch),
    ...worktreeKeyedFieldsChanged,
    ...Object.keys(auxiliaryLocalPatch)
  ])
  const fields: (keyof PersistedUIWriteBaseline)[] = []
  const subset: Partial<PersistedUIWriteBaseline> = {}
  for (const field of PERSISTED_UI_WRITE_BASELINE_FIELDS) {
    if (allowed.has(field) && Object.hasOwn(changed, field)) {
      fields.push(field)
      assignField(subset, field, changed[field])
    }
  }
  const chromePatch: Partial<AuxiliaryWindowChromeState> = {
    ...auxiliaryLocalPatch,
    ...(bindingUpdate ? { workspaceBinding: bindingUpdate } : {})
  }
  const worktreePatches = diffWorktreeKeyedUIPreferencePatches(subset, baseline)
  if (
    Object.keys(uiSetPatch).length === 0 &&
    Object.keys(chromePatch).length === 0 &&
    worktreePatches.length === 0
  ) {
    return null
  }
  return {
    state,
    fields,
    subset,
    uiSetPatch,
    chromePatch,
    worktreePatches,
    bindingUpdate
  }
}

function reconcileIncomingAuxiliaryUI(ui: PersistedUIState, slotKey: WindowSlotKey) {
  const s = useAppStore.getState()
  const raw = ui.auxiliaryWindows?.[slotKey]
  const slot = raw ? normalizeAuxiliaryWindowChromeState(raw) : null
  const base = s.persistedUIWriteBaseline
  return {
    reconciledUI: {
      ...ui,
      rightSidebarOpen: slot?.rightSidebarOpen ?? base?.rightSidebarOpen ?? s.rightSidebarOpen,
      rightSidebarTab: slot?.rightSidebarTab ?? base?.rightSidebarTab ?? s.rightSidebarTab,
      rightSidebarExplorerView:
        slot?.rightSidebarExplorerView ??
        base?.rightSidebarExplorerView ??
        s.rightSidebarExplorerView,
      rightSidebarWidth: slot?.rightSidebarWidth ?? base?.rightSidebarWidth ?? s.rightSidebarWidth,
      activityBarPosition:
        slot?.activityBarPosition ?? base?.activityBarPosition ?? s.activityBarPosition
    },
    slotBinding: slot?.workspaceBinding
  }
}

function createAuxiliaryWriteController(slotKey: WindowSlotKey) {
  const bindingRefs: BindingRefs = { latest: undefined, baseline: undefined }
  let disposed = false
  let trailingTimer: number | null = null
  let bindingInFlight = 0

  const releaseBinding = (binding: AuxiliaryWorkspaceBinding | undefined, fold: boolean): void => {
    if (binding) {
      bindingInFlight = Math.max(0, bindingInFlight - 1)
      if (fold) {
        bindingRefs.baseline = binding
      }
    }
  }

  const scheduleTrailing = (): void => {
    if (disposed) {
      return
    }
    if (trailingTimer !== null) {
      window.clearTimeout(trailingTimer)
    }
    trailingTimer = window.setTimeout(() => {
      trailingTimer = null
      const s = useAppStore.getState()
      if (
        !disposed &&
        bindingInFlight === 0 &&
        Object.keys(s.persistedUIWriteInFlightCounts).length === 0
      ) {
        flush()
      }
    }, 150)
  }

  const flush = (): void => {
    if (disposed || slotKey === 'primary') {
      return
    }
    const plan = buildWritePlan(bindingRefs)
    if (!plan) {
      return
    }
    const { state, fields, subset, uiSetPatch, chromePatch, worktreePatches, bindingUpdate } = plan
    const sentAtGeneration = state.persistedUIWriteBaselineGeneration
    if (fields.length > 0) {
      state.notePersistedUIWriteStarted(fields)
    }
    if (bindingUpdate) {
      bindingInFlight += 1
    }
    let request: Promise<void>
    let releaseWorktreeKeys: (() => void) | null = null
    try {
      if (worktreePatches.length > 0) {
        releaseWorktreeKeys = noteWorktreeKeyedPatchInFlight(worktreePatches)
      }
      const writes: Promise<void>[] = [
        ...(Object.keys(uiSetPatch).length > 0
          ? [(window.api.ui.setWithAck ?? window.api.ui.set)(uiSetPatch)]
          : []),
        ...(Object.keys(chromePatch).length > 0
          ? [window.api.windows.patchAuxiliaryUI(slotKey, chromePatch)]
          : []),
        ...worktreePatches.map((patch) => window.api.windows.patchWorktreeKeyedPrefs(patch))
      ]
      request = Promise.all(writes).then(() => undefined)
    } catch {
      releaseWorktreeKeys?.()
      releaseBinding(bindingUpdate, false)
      if (fields.length > 0) {
        useAppStore.getState().notePersistedUIWriteSettled(fields, null)
      }
      return
    }
    request.then(
      () => {
        releaseWorktreeKeys?.()
        releaseBinding(bindingUpdate, true)
        if (fields.length > 0) {
          useAppStore.getState().notePersistedUIWriteSettled(fields, subset, { sentAtGeneration })
        }
        scheduleTrailing()
      },
      () => {
        releaseWorktreeKeys?.()
        releaseBinding(bindingUpdate, false)
        if (fields.length > 0) {
          useAppStore.getState().notePersistedUIWriteSettled(fields, null)
        }
        const current = capturePersistedUIWriteBaseline(useAppStore.getState())
        const latestPlan = buildWritePlan(bindingRefs)
        const changedDuringFlight =
          fields.some((f) => !Object.is(current[f], subset[f])) ||
          (bindingUpdate !== undefined &&
            !persistedUIValuesEqual(bindingRefs.latest, bindingUpdate))
        const hasPendingOutsideFailed =
          latestPlan !== null &&
          (latestPlan.fields.some((f) => !fields.includes(f)) ||
            (latestPlan.bindingUpdate !== undefined && bindingUpdate === undefined))
        if (changedDuringFlight || hasPendingOutsideFailed) {
          scheduleTrailing()
        }
      }
    )
  }

  return {
    activate: () => {
      disposed = false
    },
    flush,
    hasPendingWritePlan: () => buildWritePlan(bindingRefs) !== null,
    isBindingInFlight: () => bindingInFlight > 0,
    seedBaselineBinding: (binding: AuxiliaryWorkspaceBinding | undefined) => {
      if (binding && bindingRefs.baseline === undefined) {
        bindingRefs.baseline = binding
      }
    },
    setBaselineBinding: (binding: AuxiliaryWorkspaceBinding) => {
      bindingRefs.baseline = binding
    },
    setLatestBinding: (binding: AuxiliaryWorkspaceBinding | undefined) => {
      bindingRefs.latest = binding
    },
    dispose: () => {
      disposed = true
      if (trailingTimer !== null) {
        window.clearTimeout(trailingTimer)
        trailingTimer = null
      }
    }
  }
}

export function useAuxiliaryPersistedUIWriter(
  slotKeyOrOptions?: WindowSlotKey | UseAuxiliaryPersistedUIWriterOptions
): void {
  const opts = typeof slotKeyOrOptions === 'object' ? slotKeyOrOptions : undefined
  const slotKey: WindowSlotKey =
    (typeof slotKeyOrOptions === 'string' ? slotKeyOrOptions : opts?.slotKey) ??
    window.api?.windows?.bootstrap?.slotKey ??
    'primary'
  const workspaceBinding = opts?.workspaceBinding

  const controller = useMemo(() => createAuxiliaryWriteController(slotKey), [slotKey])

  const persistedUIReady = useAppStore((s) => s.persistedUIReady)
  const watched = useAppStore(
    useShallow((s) => [
      s.rightSidebarOpen,
      s.rightSidebarTab,
      s.rightSidebarExplorerView,
      s.rightSidebarWidth,
      s.activityBarPosition,
      s.gitGraphFiltersByWorktree,
      s.explorerDisplayRootByWorktree,
      s.showDotfilesByWorktree,
      s.notificationsMutedByWorktree,
      s.activityBarOrder,
      s.activityBarBotOrder,
      s.activityBarHidden,
      s.markdownTocPanelWidth,
      s.combinedDiffFileTreeWidth
    ])
  )

  useEffect(() => {
    controller.activate()
    const offState =
      slotKey !== 'primary' && typeof window.api?.ui?.onStateChanged === 'function'
        ? window.api.ui.onStateChanged((ui) => {
            const { reconciledUI, slotBinding } = reconcileIncomingAuxiliaryUI(ui, slotKey)
            if (slotBinding && !controller.isBindingInFlight()) {
              controller.setBaselineBinding(slotBinding)
            }
            useAppStore.getState().hydratePersistedUI(reconciledUI, 'sync')
          })
        : undefined
    return () => {
      offState?.()
      controller.dispose()
    }
  }, [controller, slotKey])

  useEffect(() => {
    controller.setLatestBinding(workspaceBinding)
    if (!persistedUIReady || slotKey === 'primary') {
      return
    }
    controller.seedBaselineBinding(workspaceBinding)
    if (!controller.hasPendingWritePlan()) {
      return
    }
    const timer = window.setTimeout(() => controller.flush(), 150)
    return () => window.clearTimeout(timer)
  }, [controller, persistedUIReady, slotKey, watched, workspaceBinding])
}
