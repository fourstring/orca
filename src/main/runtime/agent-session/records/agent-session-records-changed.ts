import { agentSessionRefusalError } from '../../../../shared/agent-session/failures/agent-session-wire-refusals'
import { structuredAgentSessionTabId } from '../../../../shared/agent-session/view/structured-agent-session-projection'
import type {
  AgentSessionStoreRowWrites,
  AgentSessionTabProtectionSnapshot
} from '../../../native-chat/agent-session-journal/journal-writer-store-row-changes'
import type { AgentSessionStoreState } from './agent-session-store-state'
import type { AgentSessionTabTable } from './agent-session-tab-table'

type RecordsChangedListener = (sessionIds: readonly string[], tabsChanged: boolean) => void
type InlineChatRecordWriteListener = (stateDirectory: string) => void

export const hasInvalidRecordKeysState = (state: AgentSessionStoreState): boolean =>
  Object.getOwnPropertyDescriptor(state, 'hasInvalidRecordKeys')?.value === true
export const setInvalidRecordKeysState = (
  state: AgentSessionStoreState,
  hasInvalidRecordKeys: boolean
) => Object.assign(state, { hasInvalidRecordKeys })
export const preserveInvalidRecordKeysState = (
  from: AgentSessionStoreState,
  to: AgentSessionStoreState
) => setInvalidRecordKeysState(to, hasInvalidRecordKeysState(from))

const inlineChatRecordWriteListeners = new Set<InlineChatRecordWriteListener>()

/** Subscribe to committed inline-chat record writes across record stores without import cycles. */
export function onInlineChatRecordWrite(listener: InlineChatRecordWriteListener): () => void {
  inlineChatRecordWriteListeners.add(listener)
  return () => inlineChatRecordWriteListeners.delete(listener)
}

function inlineChatRecordsAffected(
  writes: AgentSessionStoreRowWrites,
  before: AgentSessionStoreState,
  after: AgentSessionStoreState
): boolean {
  return (
    writes.records.remove.some((id) => before.records.get(id)?.purpose === 'inline-chat') ||
    (writes.records.unreadableUpsert?.some(
      ([id]) => before.records.get(id)?.purpose === 'inline-chat'
    ) ??
      false) ||
    writes.records.upsert.some(
      ([id]) =>
        before.records.get(id)?.purpose === 'inline-chat' ||
        after.records.get(id)?.purpose === 'inline-chat'
    )
  )
}

/** Tells listeners which records a published commit wrote or removed, and whether it changed which
 *  chats have tabs. */
export class AgentSessionRecordsChanged {
  readonly listeners = new Set<RecordsChangedListener>()

  notify(
    writes: AgentSessionStoreRowWrites,
    before?: AgentSessionStoreState,
    after?: AgentSessionStoreState,
    stateDirectory?: string
  ): void {
    if (before && after && writes.sessionTabs === null) {
      preserveUnreadableSessionTabsState(before, after)
    }
    if (
      stateDirectory &&
      before &&
      after &&
      inlineChatRecordWriteListeners.size > 0 &&
      inlineChatRecordsAffected(writes, before, after)
    ) {
      for (const listener of inlineChatRecordWriteListeners) {
        try {
          listener(stateDirectory)
        } catch (error) {
          console.warn('[agent-session] inline-chat record write listener failed', error)
        }
      }
    }
    const changedIds = [
      ...new Set([
        ...writes.records.upsert.map(([id]) => id),
        ...writes.records.remove,
        ...(writes.records.unreadableRemove ?? []),
        ...(writes.records.unreadableUpsert?.map(([id]) => id) ?? [])
      ])
    ]
    const reconcileTabs =
      writes.sessionTabs !== null || writes.records.invalidRecordKeys !== undefined
    if (changedIds.length === 0 && !reconcileTabs) {
      return
    }
    for (const listener of this.listeners) {
      try {
        listener(changedIds, reconcileTabs)
      } catch (error) {
        // The commit is already published; a throw here would fail a write that succeeded.
        console.warn('[agent-session] records-changed listener failed', error)
      }
    }
  }
}

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export const AMBIGUOUS_AGENT_SESSION_RECORD_SQL = `typeof(session_id) != 'text' OR length(session_id) = 0 OR instr(CAST(session_id AS BLOB), X'00') > 0 OR typeof(record_json) != 'text' OR instr(CAST(record_json AS BLOB), X'00') > 0 OR NOT json_valid(record_json) OR json_type(record_json) != 'object' OR EXISTS (SELECT 1 FROM json_tree(record_json) WHERE typeof(key) = 'text' GROUP BY parent, key HAVING COUNT(*) > 1 OR MAX(instr(CAST(key AS BLOB), X'00')) > 0)`

export const AMBIGUOUS_AGENT_SESSION_OPERATION_JSON_SQL = `typeof(row_json) != 'text' OR instr(CAST(row_json AS BLOB), X'00') > 0 OR NOT json_valid(row_json) OR json_type(row_json) != 'object' OR EXISTS (SELECT 1 FROM json_tree(row_json) WHERE typeof(key) = 'text' GROUP BY parent, key HAVING COUNT(*) > 1 OR MAX(instr(CAST(key AS BLOB), X'00')) > 0)`

/** Node's node:sqlite truncates TEXT at embedded NUL bytes; read CAST(... AS BLOB) as strict UTF-8 without stripping BOM. */
export function decodeSqliteOperationKey(value: unknown): string | null {
  if (!(value instanceof Uint8Array)) {
    return typeof value === 'string' ? value : null
  }
  try {
    return UTF8_DECODER.decode(value)
  } catch {
    return null
  }
}

export function decodeStrictSqliteText(type: unknown, blob: unknown): string | null {
  if (type !== 'text' || !(blob instanceof Uint8Array) || blob.length === 0 || blob.includes(0)) {
    return null
  }
  return decodeSqliteOperationKey(blob)
}

const UNREADABLE_TAB_ENTRIES_PROP = 'hasUnreadableEntries'
const UNREADABLE_STATE_TABS_PROP = 'hasUnreadableSessionTabs'
const PROTECTED_TAB_IDS_PROP = 'protectedTabIds'
const PROTECTED_STATE_TABS_PROP = 'protectedSessionTabIds'
const PROTECTED_SESSION_IDS_PROP = 'protectedSessionIds'

const tableProtectedTabIds = new WeakMap<AgentSessionTabTable, Set<string>>()
const tableProtectedSessionIds = new WeakMap<AgentSessionTabTable, Set<string>>()

function readIdSet(
  target: AgentSessionStoreState | AgentSessionTabTable | null,
  prop: string
): Set<string> | null {
  if (!target) {
    return null
  }
  const value = Object.getOwnPropertyDescriptor(target, prop)?.value
  if (!(value instanceof Set)) {
    return null
  }
  const ids = new Set<string>()
  for (const item of value) {
    if (typeof item === 'string') {
      ids.add(item)
    }
  }
  return ids
}

function mergeIdSets(existing: ReadonlySet<string> | null, added?: Iterable<string>): Set<string> {
  const merged = new Set<string>(existing ?? [])
  if (added) {
    for (const id of added) {
      merged.add(id)
    }
  }
  return merged
}

export function protectedSessionTabIds(state: AgentSessionStoreState): Set<string> {
  const fromTable = state.sessionTabs
    ? (tableProtectedTabIds.get(state.sessionTabs) ??
      readIdSet(state.sessionTabs, PROTECTED_TAB_IDS_PROP))
    : null
  return mergeIdSets(readIdSet(state, PROTECTED_STATE_TABS_PROP), fromTable ?? undefined)
}

export function protectedSessionIds(state: AgentSessionStoreState): Set<string> {
  const fromTable = state.sessionTabs
    ? (tableProtectedSessionIds.get(state.sessionTabs) ??
      readIdSet(state.sessionTabs, PROTECTED_SESSION_IDS_PROP))
    : null
  return mergeIdSets(readIdSet(state, PROTECTED_SESSION_IDS_PROP), fromTable ?? undefined)
}

function clearTabTableProtection(table: AgentSessionTabTable): void {
  tableProtectedTabIds.delete(table)
  tableProtectedSessionIds.delete(table)
  for (const prop of [
    UNREADABLE_TAB_ENTRIES_PROP,
    PROTECTED_TAB_IDS_PROP,
    PROTECTED_SESSION_IDS_PROP,
    'clone',
    'show'
  ]) {
    Reflect.deleteProperty(table, prop)
  }
}

function applyTabTableProtection(
  table: AgentSessionTabTable,
  unreadable: boolean,
  protectedTabs: Set<string>,
  protectedSessionSet: Set<string>
): void {
  clearTabTableProtection(table)
  if (!unreadable && protectedTabs.size === 0 && protectedSessionSet.size === 0) {
    return
  }
  tableProtectedTabIds.set(table, protectedTabs)
  tableProtectedSessionIds.set(table, protectedSessionSet)
  const baseClone = table.clone
  const baseShow = table.show
  Object.assign(table, {
    [UNREADABLE_TAB_ENTRIES_PROP]: unreadable,
    [PROTECTED_TAB_IDS_PROP]: protectedTabs,
    [PROTECTED_SESSION_IDS_PROP]: protectedSessionSet,
    clone(this: AgentSessionTabTable): AgentSessionTabTable {
      const copy = baseClone.call(this)
      applyTabTableProtection(
        copy,
        unreadable,
        new Set(protectedTabs),
        new Set(protectedSessionSet)
      )
      return copy
    },
    show(this: AgentSessionTabTable, sessionId: string, tabId?: string): void {
      if (this.tabIdFor(sessionId) === undefined) {
        const target = tabId ?? structuredAgentSessionTabId(sessionId)
        if (protectedTabs.has(target) || protectedSessionSet.has(sessionId)) {
          throw agentSessionRefusalError('agent_session_conflict', { reason: 'tabIdTaken' })
        }
      }
      baseShow.call(this, sessionId, tabId)
    }
  })
}

export function markTabTableUnreadable(
  table: AgentSessionTabTable,
  protectedTabIds?: Iterable<string>,
  protectedSessions?: Iterable<string>
): void {
  const existingTabs = tableProtectedTabIds.get(table) ?? readIdSet(table, PROTECTED_TAB_IDS_PROP)
  const existingSessions =
    tableProtectedSessionIds.get(table) ?? readIdSet(table, PROTECTED_SESSION_IDS_PROP)
  applyTabTableProtection(
    table,
    true,
    mergeIdSets(existingTabs, protectedTabIds),
    mergeIdSets(existingSessions, protectedSessions)
  )
}

export function replaceSessionTabProtectionState(
  state: AgentSessionStoreState,
  protection: AgentSessionTabProtectionSnapshot
): void {
  const protectedTabs = new Set(protection.protectedTabIds)
  const protectedSessionSet = new Set(protection.protectedSessionIds)
  const active = protection.unreadable || protectedTabs.size > 0 || protectedSessionSet.size > 0
  if (!active) {
    Reflect.deleteProperty(state, UNREADABLE_STATE_TABS_PROP)
    Reflect.deleteProperty(state, PROTECTED_STATE_TABS_PROP)
    Reflect.deleteProperty(state, PROTECTED_SESSION_IDS_PROP)
    if (state.sessionTabs) {
      clearTabTableProtection(state.sessionTabs)
    }
    return
  }
  Object.assign(state, {
    [UNREADABLE_STATE_TABS_PROP]: protection.unreadable,
    [PROTECTED_STATE_TABS_PROP]: protectedTabs,
    [PROTECTED_SESSION_IDS_PROP]: protectedSessionSet
  })
  if (state.sessionTabs) {
    applyTabTableProtection(
      state.sessionTabs,
      protection.unreadable,
      protectedTabs,
      protectedSessionSet
    )
  }
}

export function tabTableHasUnreadableEntries(table: AgentSessionTabTable | null): boolean {
  return (
    table !== null &&
    Object.getOwnPropertyDescriptor(table, UNREADABLE_TAB_ENTRIES_PROP)?.value === true
  )
}

export function markStoreStateSessionTabsUnreadable(
  state: AgentSessionStoreState,
  protectedTabIds?: Iterable<string>,
  protectedSessions?: Iterable<string>
): void {
  Object.assign(state, {
    [UNREADABLE_STATE_TABS_PROP]: true,
    [PROTECTED_STATE_TABS_PROP]: mergeIdSets(
      readIdSet(state, PROTECTED_STATE_TABS_PROP),
      protectedTabIds
    ),
    [PROTECTED_SESSION_IDS_PROP]: mergeIdSets(
      readIdSet(state, PROTECTED_SESSION_IDS_PROP),
      protectedSessions
    )
  })
}

export function preserveUnreadableSessionTabsState(
  from: AgentSessionStoreState,
  to: AgentSessionStoreState
): void {
  const tabs = protectedSessionTabIds(from)
  const sessions = protectedSessionIds(from)
  if (!hasUnreadableSessionTabsState(from) && tabs.size === 0 && sessions.size === 0) {
    return
  }
  markStoreStateSessionTabsUnreadable(to, tabs, sessions)
  if (to.sessionTabs) {
    markTabTableUnreadable(to.sessionTabs, tabs, sessions)
  }
}

export function hasUnreadableSessionTabsState(state: AgentSessionStoreState): boolean {
  return (
    Object.getOwnPropertyDescriptor(state, UNREADABLE_STATE_TABS_PROP)?.value === true ||
    tabTableHasUnreadableEntries(state.sessionTabs)
  )
}
