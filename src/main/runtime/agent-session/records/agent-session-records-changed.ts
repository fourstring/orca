import type { AgentSessionStoreRowWrites } from '../../../native-chat/agent-session-journal/journal-writer-store-row-changes'
import type { AgentSessionStoreState } from './agent-session-store-state'
import type { AgentSessionTabTable } from './agent-session-tab-table'

type RecordsChangedListener = (sessionIds: readonly string[], tabsChanged: boolean) => void
type InlineChatRecordWriteListener = (stateDirectory: string) => void

const inlineChatRecordWriteListeners = new Set<InlineChatRecordWriteListener>()

/** Subscribe to committed inline-chat record writes across record stores without import cycles. */
export function onInlineChatRecordWrite(listener: InlineChatRecordWriteListener): () => void {
  inlineChatRecordWriteListeners.add(listener)
  return () => {
    inlineChatRecordWriteListeners.delete(listener)
  }
}

function inlineChatRecordsAffected(
  writes: AgentSessionStoreRowWrites,
  before: AgentSessionStoreState,
  after: AgentSessionStoreState
): boolean {
  return (
    writes.records.remove.some((id) => before.records.get(id)?.purpose === 'inline-chat') ||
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
    if (before && after) {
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
    const changedIds = [...writes.records.upsert.map(([id]) => id), ...writes.records.remove]
    if (changedIds.length === 0 && writes.sessionTabs === null) {
      return
    }
    for (const listener of this.listeners) {
      try {
        listener(changedIds, writes.sessionTabs !== null)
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

export function markTabTableUnreadable(table: AgentSessionTabTable): void {
  if (tabTableHasUnreadableEntries(table)) {
    return
  }
  const baseClone = table.clone
  Object.assign(table, {
    [UNREADABLE_TAB_ENTRIES_PROP]: true,
    clone(): AgentSessionTabTable {
      const copy = baseClone.call(this)
      markTabTableUnreadable(copy)
      return copy
    }
  })
}

export function tabTableHasUnreadableEntries(table: AgentSessionTabTable | null): boolean {
  return (
    table !== null &&
    Object.getOwnPropertyDescriptor(table, UNREADABLE_TAB_ENTRIES_PROP)?.value === true
  )
}

export function markStoreStateSessionTabsUnreadable(state: AgentSessionStoreState): void {
  Object.assign(state, { [UNREADABLE_STATE_TABS_PROP]: true })
}

export function preserveUnreadableSessionTabsState(
  from: AgentSessionStoreState,
  to: AgentSessionStoreState
): void {
  if (!hasUnreadableSessionTabsState(from)) {
    return
  }
  markStoreStateSessionTabsUnreadable(to)
  if (to.sessionTabs) {
    markTabTableUnreadable(to.sessionTabs)
  }
}

export function hasUnreadableSessionTabsState(state: AgentSessionStoreState): boolean {
  return (
    Object.getOwnPropertyDescriptor(state, UNREADABLE_STATE_TABS_PROP)?.value === true ||
    tabTableHasUnreadableEntries(state.sessionTabs)
  )
}
