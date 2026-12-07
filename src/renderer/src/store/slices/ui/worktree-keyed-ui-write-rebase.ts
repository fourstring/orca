// Per-worktree UI preference maps are patched per key across windows: hydration overlays only this
// window's own per-key edits and in-flight keys onto incoming host state instead of whole local maps.
import { persistedUIValuesEqual } from '../../../../../shared/collections/persisted-ui-equality'
import type { GitHistoryRefs } from '../../../../../shared/git/history/git-history-types'
import { WORKTREE_KEYED_UI_PREFERENCE_FIELDS } from '../../../../../shared/multi-window/persisted-ui-field-scope'
import type {
  WorktreeKeyedUIPreferenceField,
  WorktreeKeyedUIPreferencePatch
} from '../../../../../shared/multi-window/window-bus-protocol'
import type { PersistedUIWriteBaseline } from './persisted-ui-write-baseline'

export type WorktreeKeyedPrefsSnapshot = Pick<
  PersistedUIWriteBaseline,
  WorktreeKeyedUIPreferenceField
>

export type RebasedWorktreeKeyedPrefs = {
  gitGraphFiltersByWorktree: Record<string, GitHistoryRefs>
  explorerDisplayRootByWorktree: Record<string, string>
  showDotfilesByWorktree: Record<string, boolean>
  notificationsMutedByWorktree: Record<string, boolean>
}

const inFlightKeys = new Map<string, number>()

const inFlightId = (field: WorktreeKeyedUIPreferenceField, key: string): string =>
  `${field}\u0000${key}`

export function noteWorktreeKeyedPatchInFlight(
  patches: readonly WorktreeKeyedUIPreferencePatch[]
): () => void {
  const ids: string[] = []
  for (const patch of patches) {
    for (const key of Object.keys(patch.set ?? {})) {
      ids.push(inFlightId(patch.field, key))
    }
    for (const key of patch.delete ?? []) {
      ids.push(inFlightId(patch.field, key))
    }
  }
  for (const id of ids) {
    inFlightKeys.set(id, (inFlightKeys.get(id) ?? 0) + 1)
  }
  let released = false
  return () => {
    if (released) {
      return
    }
    released = true
    for (const id of ids) {
      const count = inFlightKeys.get(id) ?? 0
      if (count <= 1) {
        inFlightKeys.delete(id)
      } else {
        inFlightKeys.set(id, count - 1)
      }
    }
  }
}

export function rebaseWorktreeKeyedRecord<TValue>(
  base: Readonly<Record<string, TValue>> | undefined,
  local: Readonly<Record<string, TValue>> | undefined,
  incoming: Record<string, TValue>,
  held: Iterable<string> = []
): Record<string, TValue> {
  const baseRec = base ?? {}
  const localRec = local ?? {}
  let next: Record<string, TValue> | null = null
  const keep = (key: string): void => {
    const hasLocal = Object.hasOwn(localRec, key)
    const hasIncoming = Object.hasOwn(incoming, key)
    if (!hasLocal) {
      if (!hasIncoming) {
        return
      }
      next ??= { ...incoming }
      delete next[key]
      return
    }
    const localValue = localRec[key]
    if (hasIncoming && persistedUIValuesEqual(incoming[key], localValue)) {
      return
    }
    next ??= { ...incoming }
    next[key] = localValue
  }
  if (baseRec !== localRec) {
    for (const key of Object.keys(localRec)) {
      if (!Object.hasOwn(baseRec, key) || !persistedUIValuesEqual(localRec[key], baseRec[key])) {
        keep(key)
      }
    }
    for (const key of Object.keys(baseRec)) {
      if (!Object.hasOwn(localRec, key)) {
        keep(key)
      }
    }
  }
  for (const key of held) {
    keep(key)
  }
  return next ?? incoming
}

export function rebaseWindowWorktreeKeyedPrefs(
  local: WorktreeKeyedPrefsSnapshot,
  base: WorktreeKeyedPrefsSnapshot,
  incoming: WorktreeKeyedPrefsSnapshot
): RebasedWorktreeKeyedPrefs {
  const held = new Map<WorktreeKeyedUIPreferenceField, string[]>()
  for (const id of inFlightKeys.keys()) {
    const split = id.indexOf('\u0000')
    const field = WORKTREE_KEYED_UI_PREFERENCE_FIELDS.find(
      (candidate) => candidate === id.slice(0, split)
    )
    if (field) {
      const keys = held.get(field) ?? []
      keys.push(id.slice(split + 1))
      held.set(field, keys)
    }
  }
  return {
    gitGraphFiltersByWorktree: rebaseWorktreeKeyedRecord(
      base.gitGraphFiltersByWorktree,
      local.gitGraphFiltersByWorktree,
      incoming.gitGraphFiltersByWorktree ?? {},
      held.get('gitGraphFiltersByWorktree')
    ),
    explorerDisplayRootByWorktree: rebaseWorktreeKeyedRecord(
      base.explorerDisplayRootByWorktree,
      local.explorerDisplayRootByWorktree,
      incoming.explorerDisplayRootByWorktree,
      held.get('explorerDisplayRootByWorktree')
    ),
    showDotfilesByWorktree: rebaseWorktreeKeyedRecord(
      base.showDotfilesByWorktree,
      local.showDotfilesByWorktree,
      incoming.showDotfilesByWorktree,
      held.get('showDotfilesByWorktree')
    ),
    notificationsMutedByWorktree: rebaseWorktreeKeyedRecord(
      base.notificationsMutedByWorktree,
      local.notificationsMutedByWorktree,
      incoming.notificationsMutedByWorktree,
      held.get('notificationsMutedByWorktree')
    )
  }
}
