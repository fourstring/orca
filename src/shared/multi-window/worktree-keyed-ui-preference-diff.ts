import { persistedUIValuesEqual } from '../collections/persisted-ui-equality'
import { WORKTREE_KEYED_UI_PREFERENCE_FIELDS } from './persisted-ui-field-scope'
import type {
  WorktreeKeyedUIPreferenceField,
  WorktreeKeyedUIPreferencePatch
} from './window-bus-protocol'

const WORKTREE_KEYED_FIELD_SET: ReadonlySet<string> = new Set<WorktreeKeyedUIPreferenceField>(
  WORKTREE_KEYED_UI_PREFERENCE_FIELDS
)

export function isWorktreeKeyedUIPreferenceField(
  value: unknown
): value is WorktreeKeyedUIPreferenceField {
  return typeof value === 'string' && WORKTREE_KEYED_FIELD_SET.has(value)
}

export function isSafeWorktreePreferenceKey(key: string): boolean {
  return key.length > 0 && key !== '__proto__' && key !== 'constructor' && key !== 'prototype'
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function computeWorktreeKeyedUIPreferencePatch<K extends WorktreeKeyedUIPreferenceField>(
  field: K,
  prevMap: Record<string, unknown> | undefined,
  nextMap: Record<string, unknown> | undefined
): WorktreeKeyedUIPreferencePatch<K> | null {
  const prev = isPlainRecord(prevMap) ? prevMap : {}
  const next = isPlainRecord(nextMap) ? nextMap : {}
  const setEntries: Record<string, unknown> = {}
  const deletedKeys: string[] = []

  for (const [key, value] of Object.entries(next)) {
    if (
      isSafeWorktreePreferenceKey(key) &&
      value !== undefined &&
      (!Object.hasOwn(prev, key) || !persistedUIValuesEqual(prev[key], value))
    ) {
      setEntries[key] = value
    }
  }
  for (const key of Object.keys(prev)) {
    if (
      isSafeWorktreePreferenceKey(key) &&
      (!Object.hasOwn(next, key) || next[key] === undefined)
    ) {
      deletedKeys.push(key)
    }
  }

  const hasSet = Object.keys(setEntries).length > 0
  if (!hasSet && deletedKeys.length === 0) {
    return null
  }
  return {
    field,
    ...(hasSet ? { set: setEntries } : {}),
    ...(deletedKeys.length > 0 ? { delete: deletedKeys } : {})
  }
}
