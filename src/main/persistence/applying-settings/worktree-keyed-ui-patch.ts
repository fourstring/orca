import { persistedUIValuesEqual } from '../../../shared/collections/persisted-ui-equality'
import { normalizeExplorerDisplayRootByWorktree } from '../../../shared/file-listing/file-explorer-display-root'
import { normalizeGitGraphFilters } from '../../../shared/git/history/git-graph-filters'
import type { GitHistoryRefs } from '../../../shared/git/history/git-history-types'
import { WORKTREE_KEYED_UI_PREFERENCE_FIELDS } from '../../../shared/multi-window/persisted-ui-field-scope'
import {
  computeWorktreeKeyedUIPreferencePatch,
  isSafeWorktreePreferenceKey,
  isWorktreeKeyedUIPreferenceField
} from '../../../shared/multi-window/worktree-keyed-ui-preference-diff'
import type {
  WorktreeKeyedUIPreferenceField,
  WorktreeKeyedUIPreferencePatch
} from '../../../shared/multi-window/window-bus-protocol'
import type { PersistedUIState } from '../../../shared/orca-profiles/persisted-ui-state-types'
import {
  normalizeNotificationsMutedByWorktree,
  normalizeShowDotfilesByWorktree
} from './ui-selection-normalization'

export { computeWorktreeKeyedUIPreferencePatch, isWorktreeKeyedUIPreferenceField }

export type WorktreeKeyedUIPreferenceStoreLike = {
  getUI: () => PersistedUIState
  updateUI: (updates: Partial<PersistedUIState>) => void
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function sanitizeSafeRecordKeys(value: unknown): Record<string, unknown> {
  if (!isPlainRecord(value)) {
    return {}
  }
  const safe: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (isSafeWorktreePreferenceKey(key)) {
      safe[key] = entry
    }
  }
  return safe
}

function normalizeSafeGitGraphFilters(value: unknown): Record<string, GitHistoryRefs> {
  return normalizeGitGraphFilters(sanitizeSafeRecordKeys(value))
}

function applyNormalizedMapPatch<TValue>(
  base: Record<string, TValue>,
  additions: Record<string, TValue>,
  deletions: readonly string[] | undefined
): Record<string, TValue> {
  const nextMap: Record<string, TValue> = { ...base }
  for (const [key, value] of Object.entries(additions)) {
    if (isSafeWorktreePreferenceKey(key)) {
      nextMap[key] = value
    }
  }
  if (Array.isArray(deletions)) {
    for (const key of deletions) {
      if (typeof key === 'string' && isSafeWorktreePreferenceKey(key)) {
        delete nextMap[key]
      }
    }
  }
  return nextMap
}

function assignWorktreeKeyedField(
  target: Partial<PersistedUIState>,
  field: WorktreeKeyedUIPreferenceField,
  source: PersistedUIState
): void {
  switch (field) {
    case 'gitGraphFiltersByWorktree':
      target.gitGraphFiltersByWorktree = source.gitGraphFiltersByWorktree
      break
    case 'explorerDisplayRootByWorktree':
      target.explorerDisplayRootByWorktree = source.explorerDisplayRootByWorktree
      break
    case 'showDotfilesByWorktree':
      target.showDotfilesByWorktree = source.showDotfilesByWorktree
      break
    case 'notificationsMutedByWorktree':
      target.notificationsMutedByWorktree = source.notificationsMutedByWorktree
      break
  }
}

export function applyWorktreeKeyedUIPatch(
  currentUI: PersistedUIState,
  patch: WorktreeKeyedUIPreferencePatch
): PersistedUIState {
  if (!patch || typeof patch !== 'object' || !isWorktreeKeyedUIPreferenceField(patch.field)) {
    return currentUI
  }
  switch (patch.field) {
    case 'gitGraphFiltersByWorktree':
      return {
        ...currentUI,
        gitGraphFiltersByWorktree: applyNormalizedMapPatch(
          normalizeSafeGitGraphFilters(currentUI.gitGraphFiltersByWorktree),
          normalizeSafeGitGraphFilters(patch.set),
          patch.delete
        )
      }
    case 'explorerDisplayRootByWorktree':
      return {
        ...currentUI,
        explorerDisplayRootByWorktree: applyNormalizedMapPatch(
          normalizeExplorerDisplayRootByWorktree(currentUI.explorerDisplayRootByWorktree),
          normalizeExplorerDisplayRootByWorktree(patch.set),
          patch.delete
        )
      }
    case 'showDotfilesByWorktree':
      return {
        ...currentUI,
        showDotfilesByWorktree: applyNormalizedMapPatch(
          normalizeShowDotfilesByWorktree(currentUI.showDotfilesByWorktree),
          normalizeShowDotfilesByWorktree(patch.set),
          patch.delete
        )
      }
    case 'notificationsMutedByWorktree':
      return {
        ...currentUI,
        notificationsMutedByWorktree: applyNormalizedMapPatch(
          normalizeNotificationsMutedByWorktree(currentUI.notificationsMutedByWorktree),
          normalizeNotificationsMutedByWorktree(patch.set),
          patch.delete
        )
      }
  }
}

export function resolveBatchedUIUpdateWithWorktreeKeyedPatches(
  currentUI: PersistedUIState,
  updates: Partial<PersistedUIState>
): Partial<PersistedUIState> {
  let nextUI = currentUI
  const batched: Partial<PersistedUIState> = { ...updates }
  for (const field of WORKTREE_KEYED_UI_PREFERENCE_FIELDS) {
    const incomingMap = updates[field]
    if (incomingMap === undefined) {
      continue
    }
    const patch = computeWorktreeKeyedUIPreferencePatch(field, nextUI[field], incomingMap)
    if (!patch) {
      delete batched[field]
      continue
    }
    nextUI = applyWorktreeKeyedUIPatch(nextUI, patch)
    assignWorktreeKeyedField(batched, field, nextUI)
  }
  return batched
}

export function patchStoreWorktreeKeyedUIPreference(
  store: WorktreeKeyedUIPreferenceStoreLike,
  patch: WorktreeKeyedUIPreferencePatch
): PersistedUIState {
  if (!patch || typeof patch !== 'object' || !isWorktreeKeyedUIPreferenceField(patch.field)) {
    return store.getUI()
  }
  const currentUI = store.getUI()
  const nextUI = applyWorktreeKeyedUIPatch(currentUI, patch)
  if (persistedUIValuesEqual(currentUI[patch.field], nextUI[patch.field])) {
    return currentUI
  }
  const update: Partial<PersistedUIState> = {}
  assignWorktreeKeyedField(update, patch.field, nextUI)
  store.updateUI(update)
  return store.getUI()
}
