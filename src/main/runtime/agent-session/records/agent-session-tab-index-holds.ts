import type { AgentSessionStoreRowWrites } from '../../../native-chat/agent-session-journal/journal-writer-store-row-changes'
import type Database from '../../../sqlite/sync-database'
import { writeAgentSessionBackgroundMeta } from './agent-session-background-meta'
import {
  decodeSqliteOperationKey,
  decodeStrictSqliteText,
  markTabTableUnreadable,
  tabTableHasUnreadableEntries
} from './agent-session-records-changed'
import { isReadableAgentSessionStoreTab } from './agent-session-store-row-rules'
import type { AgentSessionStoreState } from './agent-session-store-state'
import {
  agentSessionTabTableFromStored,
  type StoredAgentSessionBackground
} from './agent-session-tab-table'

/** Never-recorded differs from recorded-empty; legacy fallback cannot infer this from row count (#17439). */
export const AGENT_SESSION_TABS_RECORDED = 'session_tabs_recorded'

const BACKGROUND_SESSIONS_META = 'background_sessions'
const BACKGROUND_BACKFILLED_META = 'background_sessions_backfilled'
const MALFORMED_BACKGROUND_META_SQL = `typeof(key) != 'text'
  OR typeof(value) != 'text'
  OR instr(CAST(value AS BLOB), X'00') > 0
  OR NOT json_valid(value)
  OR json_type(value) != 'array'
  OR EXISTS (SELECT 1 FROM json_tree(value) WHERE typeof(key) = 'text' GROUP BY parent, key HAVING COUNT(*) > 1 OR MAX(instr(CAST(key AS BLOB), X'00')) > 0)
  OR EXISTS (SELECT 1 FROM json_each(value) WHERE type != 'text' OR instr(CAST(value AS BLOB), X'00') > 0)`

const TAB_RAW_COLUMNS =
  'typeof(tab_id) AS tab_id_type, CAST(tab_id AS BLOB) AS tab_id_blob, typeof(session_id) AS session_id_type, CAST(session_id AS BLOB) AS session_id_blob'

function hasExactAgentSessionStoreMetaKey(db: Database.Database, key: string): boolean {
  return (
    db
      .prepare(
        "SELECT 1 AS present FROM agent_session_store_meta WHERE key = ?1 AND typeof(key) = 'text' AND CAST(key AS BLOB) = CAST(?1 AS BLOB)"
      )
      .get(key) !== undefined
  )
}

function hasMalformedAgentSessionStoreMetaKey(db: Database.Database, key: string): boolean {
  return (
    db
      .prepare(
        "SELECT 1 AS present FROM agent_session_store_meta WHERE (key = ?1 OR CAST(key AS BLOB) = CAST(?1 AS BLOB)) AND NOT (typeof(key) = 'text' AND CAST(key AS BLOB) = CAST(?1 AS BLOB)) LIMIT 1"
      )
      .get(key) !== undefined
  )
}

function readStrictAgentSessionBackgroundMeta(
  db: Database.Database
): StoredAgentSessionBackground & { hasUnreadableEntries: boolean } {
  const backfilled = hasExactAgentSessionStoreMetaKey(db, BACKGROUND_BACKFILLED_META)
  const rows = db
    .prepare(
      `SELECT CAST(value AS BLOB) AS value_blob,
              CASE WHEN (${MALFORMED_BACKGROUND_META_SQL}) THEN 1 ELSE 0 END AS malformed
       FROM agent_session_store_meta
       WHERE key = ? OR CAST(key AS BLOB) = CAST(? AS BLOB)`
    )
    .all(BACKGROUND_SESSIONS_META, BACKGROUND_SESSIONS_META)
  if (rows.length === 0) {
    return { ids: [], backfilled, hasUnreadableEntries: false }
  }
  if (rows.length > 1 || Number(rows[0].malformed) === 1) {
    return { ids: [], backfilled, hasUnreadableEntries: true }
  }
  const raw = decodeSqliteOperationKey(rows[0].value_blob)
  if (raw === null) {
    return { ids: [], backfilled, hasUnreadableEntries: true }
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) {
      return { ids: [], backfilled, hasUnreadableEntries: true }
    }
    const ids: string[] = []
    for (const id of parsed) {
      if (typeof id !== 'string' || id.length === 0 || id.includes('\0')) {
        return { ids: [], backfilled, hasUnreadableEntries: true }
      }
      ids.push(id)
    }
    return { ids, backfilled, hasUnreadableEntries: false }
  } catch {
    return { ids: [], backfilled, hasUnreadableEntries: true }
  }
}

export function loadAgentSessionStoreTabsWithStatus(db: Database.Database): {
  sessionTabs: AgentSessionStoreState['sessionTabs']
  hasUnreadableEntries: boolean
} {
  const recorded = hasExactAgentSessionStoreMetaKey(db, AGENT_SESSION_TABS_RECORDED)
  const metaMalformed =
    hasMalformedAgentSessionStoreMetaKey(db, AGENT_SESSION_TABS_RECORDED) ||
    hasMalformedAgentSessionStoreMetaKey(db, BACKGROUND_BACKFILLED_META)
  const background = readStrictAgentSessionBackgroundMeta(db)
  const table = agentSessionTabTableFromStored([], background)
  if (metaMalformed || background.hasUnreadableEntries) {
    markTabTableUnreadable(table)
  }
  const tabsSql = `SELECT ${TAB_RAW_COLUMNS} FROM agent_session_tabs ORDER BY position`
  for (const row of db.prepare(tabsSql).all()) {
    const tabId = decodeStrictSqliteText(row.tab_id_type, row.tab_id_blob)
    const sessionId = decodeStrictSqliteText(row.session_id_type, row.session_id_blob)
    const entry = tabId !== null && sessionId !== null ? { tabId, sessionId } : null
    if (
      entry &&
      isReadableAgentSessionStoreTab(entry) &&
      table.sessionIdFor(entry.tabId) === undefined &&
      table.tabIdFor(entry.sessionId) === undefined
    ) {
      table.show(entry.sessionId, entry.tabId)
    } else {
      markTabTableUnreadable(table)
    }
  }
  return {
    sessionTabs: recorded ? table : null,
    hasUnreadableEntries: tabTableHasUnreadableEntries(table)
  }
}

export function loadAgentSessionStoreTabs(
  db: Database.Database
): AgentSessionStoreState['sessionTabs'] {
  return loadAgentSessionStoreTabsWithStatus(db).sessionTabs
}

export function writeAgentSessionStoreTabs(
  db: Database.Database,
  index: NonNullable<AgentSessionStoreRowWrites['sessionTabs']>
): void {
  const saved = new Map<string, { sessionId: string; position: number }>()
  const seenSessions = new Set<string>()
  let tail = -1
  for (const row of db
    .prepare(`SELECT ${TAB_RAW_COLUMNS}, position FROM agent_session_tabs ORDER BY position`)
    .all()) {
    const position = Number(row.position)
    if (Number.isFinite(position)) {
      tail = Math.max(tail, position)
    }
    const tabId = decodeStrictSqliteText(row.tab_id_type, row.tab_id_blob)
    const sessionId = decodeStrictSqliteText(row.session_id_type, row.session_id_blob)
    if (
      tabId !== null &&
      sessionId !== null &&
      isReadableAgentSessionStoreTab({ tabId, sessionId }) &&
      !saved.has(tabId) &&
      !seenSessions.has(sessionId)
    ) {
      saved.set(tabId, { sessionId, position })
      seenSessions.add(sessionId)
    }
  }
  const nextIds = new Set(index.tabs.map((tab) => tab.tabId))
  const deleteTab = db.prepare(
    "DELETE FROM agent_session_tabs WHERE tab_id = ?1 AND typeof(tab_id) = 'text' AND CAST(tab_id AS BLOB) = CAST(?1 AS BLOB)"
  )
  for (const tabId of saved.keys()) {
    if (!nextIds.has(tabId)) {
      deleteTab.run(tabId)
    }
  }
  let previous = -1
  const upsert = db.prepare(`INSERT INTO agent_session_tabs (tab_id,session_id,position)
    VALUES (?,?,?) ON CONFLICT(tab_id) DO UPDATE
    SET session_id=excluded.session_id,position=excluded.position`)
  for (const { tabId, sessionId } of index.tabs) {
    const row = saved.get(tabId)
    if (row?.sessionId === sessionId && row.position > previous) {
      previous = row.position
    } else {
      previous = ++tail
      upsert.run(tabId, sessionId, previous)
    }
  }
  const metaSql = index.recorded
    ? 'INSERT OR REPLACE INTO agent_session_store_meta (key, value) VALUES (?, ?)'
    : 'DELETE FROM agent_session_store_meta WHERE key = ?'
  db.prepare(metaSql).run(
    ...(index.recorded ? [AGENT_SESSION_TABS_RECORDED, '1'] : [AGENT_SESSION_TABS_RECORDED])
  )
  const preserveBackground = readStrictAgentSessionBackgroundMeta(db).hasUnreadableEntries
  writeAgentSessionBackgroundMeta(db, preserveBackground ? { ...index, background: null } : index)
}

/** Whether the saved tab index may hold this chat: unrecorded, its tab, background, or any malformed row. */
export function agentSessionTabIndexMayHold(db: Database.Database, sessionId: string): boolean {
  if (
    !hasExactAgentSessionStoreMetaKey(db, AGENT_SESSION_TABS_RECORDED) ||
    hasMalformedAgentSessionStoreMetaKey(db, AGENT_SESSION_TABS_RECORDED)
  ) {
    return true
  }
  if (
    db
      .prepare(
        "SELECT 1 AS present FROM agent_session_tabs WHERE session_id = ?1 AND typeof(session_id) = 'text' AND CAST(session_id AS BLOB) = CAST(?1 AS BLOB) LIMIT 1"
      )
      .get(sessionId) !== undefined
  ) {
    return true
  }
  const background = readStrictAgentSessionBackgroundMeta(db)
  if (background.hasUnreadableEntries || background.ids.includes(sessionId)) {
    return true
  }
  const seenTabs = new Set<string>()
  const seenSessions = new Set<string>()
  for (const row of db.prepare(`SELECT ${TAB_RAW_COLUMNS} FROM agent_session_tabs`).all()) {
    const tabId = decodeStrictSqliteText(row.tab_id_type, row.tab_id_blob)
    const rowSessionId = decodeStrictSqliteText(row.session_id_type, row.session_id_blob)
    if (
      tabId === null ||
      rowSessionId === null ||
      !isReadableAgentSessionStoreTab({ tabId, sessionId: rowSessionId }) ||
      seenTabs.has(tabId) ||
      seenSessions.has(rowSessionId)
    ) {
      return true
    }
    seenTabs.add(tabId)
    seenSessions.add(rowSessionId)
  }
  return false
}
