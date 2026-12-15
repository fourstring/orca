import { agentSessionRefusalError } from '../../../../shared/agent-session/failures/agent-session-wire-refusals'
import { isAgentSessionId } from '../../../../shared/agent-session/lifecycle/agent-session-record'
import type { AgentSessionStoreRowWrites } from '../../../native-chat/agent-session-journal/journal-writer-store-row-changes'
import type Database from '../../../sqlite/sync-database'
import {
  BACKGROUND_BACKFILLED_META,
  BACKGROUND_SESSIONS_META,
  BACKGROUND_SESSIONS_OVERLAY_META,
  hasExactAgentSessionStoreMetaKey,
  hasMalformedAgentSessionStoreMetaKey,
  readSqliteTableSnapshotStamp,
  readStrictAgentSessionBackgroundMeta,
  readStrictBackgroundArrayKey,
  sameSqliteDbSnapshotStamp,
  writeAgentSessionBackgroundMeta,
  type SqliteDbSnapshotStamp
} from './agent-session-background-meta'
import {
  decodeSqliteOperationKey,
  decodeStrictSqliteText,
  markTabTableUnreadable
} from './agent-session-records-changed'
import { isReadableAgentSessionStoreTab } from './agent-session-store-row-rules'
import { agentSessionTabTableFromStored } from './agent-session-tab-table'

/** Never-recorded differs from recorded-empty; legacy fallback cannot infer this from row count (#17439). */
export const AGENT_SESSION_TABS_RECORDED = 'session_tabs_recorded'

const TAB_RAW_COLUMNS = `typeof(tab_id) AS tab_id_type, CAST(tab_id AS BLOB) AS tab_id_blob,
  typeof(session_id) AS session_id_type, CAST(session_id AS BLOB) AS session_id_blob,
  CASE WHEN typeof(position) IN ('integer', 'real') AND position BETWEEN -9007199254740991 AND 9007199254740991
  THEN position ELSE NULL END AS safe_position`

const tabScanSnapshots = new WeakMap<
  Database.Database,
  { stamp: SqliteDbSnapshotStamp; hasUnreadable: boolean }
>()

function seedTabScanSnapshot(db: Database.Database, hasUnreadable: boolean): void {
  tabScanSnapshots.set(db, { stamp: readSqliteTableSnapshotStamp(db, 'tabs'), hasUnreadable })
}

export function advanceNonTabSnapshotTotalChanges(
  db: Database.Database,
  priorStamp: SqliteDbSnapshotStamp
): void {
  const cached = tabScanSnapshots.get(db)
  if (!cached || !sameSqliteDbSnapshotStamp(cached.stamp, priorStamp)) {
    return
  }
  const next = readSqliteTableSnapshotStamp(db, 'tabs')
  if (next.dataVersion === cached.stamp.dataVersion && next.tracked === cached.stamp.tracked) {
    cached.stamp = next
  }
}

export const areBothBackgroundListsUnreadable = (db: Database.Database): boolean =>
  readStrictBackgroundArrayKey(db, BACKGROUND_SESSIONS_META).unreadable &&
  readStrictBackgroundArrayKey(db, BACKGROUND_SESSIONS_OVERLAY_META).unreadable

function writeStoreMeta(db: Database.Database, key: string, value: string | null): void {
  const sql =
    value !== null
      ? 'INSERT OR REPLACE INTO agent_session_store_meta (key, value) VALUES (?, ?)'
      : 'DELETE FROM agent_session_store_meta WHERE key = ?'
  db.prepare(sql).run(...(value !== null ? [key, value] : [key]))
}

function scanAgentSessionStoreTabs(db: Database.Database, ordered: boolean) {
  const rows = db
    .prepare(
      `SELECT ${TAB_RAW_COLUMNS} FROM agent_session_tabs${ordered ? ' ORDER BY position' : ''}`
    )
    .all()
  const tabCounts = new Map<string, number>()
  const sessionCounts = new Map<string, number>()
  const bump = (map: Map<string, number>, key: string | null) => {
    if (key !== null) {
      map.set(key, (map.get(key) ?? 0) + 1)
    }
  }
  const parsed = rows.map((row) => {
    const rawTabId = decodeSqliteOperationKey(row.tab_id_blob)
    const rawSessionId = decodeSqliteOperationKey(row.session_id_blob)
    bump(tabCounts, rawTabId)
    bump(sessionCounts, rawSessionId)
    const position =
      typeof row.safe_position === 'number' && Number.isSafeInteger(row.safe_position)
        ? row.safe_position || 0
        : null
    return {
      rawTabId,
      tabIdHex:
        row.tab_id_blob instanceof Uint8Array ? Buffer.from(row.tab_id_blob).toString('hex') : null,
      rawSessionId,
      tabId: decodeStrictSqliteText(row.tab_id_type, row.tab_id_blob),
      sessionId: decodeStrictSqliteText(row.session_id_type, row.session_id_blob),
      position
    }
  })
  const readable: { tabId: string; sessionId: string; position: number }[] = []
  const protectedTabIds = new Set<string>()
  const protectedTabIdHexes = new Set<string>()
  const protectedSessionIds = new Set<string>()
  let tail = -1
  let hasUnreadableEntries = false
  const protect = (set: Set<string>, value: string | null) => {
    if (value !== null) {
      set.add(value)
    }
  }
  for (const entry of parsed) {
    if (
      entry.tabId !== null &&
      entry.sessionId !== null &&
      entry.position !== null &&
      isReadableAgentSessionStoreTab({ tabId: entry.tabId, sessionId: entry.sessionId }) &&
      tabCounts.get(entry.tabId) === 1 &&
      sessionCounts.get(entry.sessionId) === 1
    ) {
      readable.push({ tabId: entry.tabId, sessionId: entry.sessionId, position: entry.position })
      tail = Math.max(tail, entry.position)
    } else {
      hasUnreadableEntries = true
      protect(protectedTabIds, entry.rawTabId)
      protect(protectedTabIdHexes, entry.tabIdHex)
      protect(protectedSessionIds, entry.rawSessionId)
    }
  }
  return {
    readable,
    tail,
    hasUnreadableEntries,
    protectedTabIds,
    protectedTabIdHexes,
    protectedSessionIds
  }
}

function hasUnreadableTabRowsCached(db: Database.Database): boolean {
  const stamp = readSqliteTableSnapshotStamp(db, 'tabs')
  const cached = tabScanSnapshots.get(db)
  if (cached && sameSqliteDbSnapshotStamp(cached.stamp, stamp)) {
    return cached.hasUnreadable
  }
  const hasUnreadable = scanAgentSessionStoreTabs(db, false).hasUnreadableEntries
  tabScanSnapshots.set(db, { stamp, hasUnreadable })
  return hasUnreadable
}

export function loadAgentSessionStoreTabsWithStatus(db: Database.Database) {
  const recorded = hasExactAgentSessionStoreMetaKey(db, AGENT_SESSION_TABS_RECORDED)
  const metaMalformed =
    hasMalformedAgentSessionStoreMetaKey(db, AGENT_SESSION_TABS_RECORDED) ||
    hasMalformedAgentSessionStoreMetaKey(db, BACKGROUND_BACKFILLED_META)
  const background = readStrictAgentSessionBackgroundMeta(db)
  const scan = scanAgentSessionStoreTabs(db, true)
  seedTabScanSnapshot(db, scan.hasUnreadableEntries)
  const table = agentSessionTabTableFromStored([], background)
  scan.readable.forEach((entry) => table.show(entry.sessionId, entry.tabId))
  const hasUnreadableEntries =
    metaMalformed || background.hasUnreadableEntries || scan.hasUnreadableEntries
  if (hasUnreadableEntries) {
    markTabTableUnreadable(table, scan.protectedTabIds, scan.protectedSessionIds)
  }
  return {
    sessionTabs: recorded ? table : null,
    hasUnreadableEntries,
    protectedTabIds: scan.protectedTabIds,
    protectedSessionIds: scan.protectedSessionIds
  }
}

export const loadAgentSessionStoreTabs = (db: Database.Database) =>
  loadAgentSessionStoreTabsWithStatus(db).sessionTabs

export function validateAgentSessionStoreTabsWrite(
  db: Database.Database,
  index: NonNullable<AgentSessionStoreRowWrites['sessionTabs']>
) {
  const scan = scanAgentSessionStoreTabs(db, true)
  const seenTabs = new Set<string>()
  const seenSessions = new Set<string>()
  for (const { tabId, sessionId } of index.tabs) {
    const tabBytes = Buffer.from(tabId, 'utf8')
    if (
      !isReadableAgentSessionStoreTab({ tabId, sessionId }) ||
      tabBytes.toString('utf8') !== tabId ||
      seenTabs.has(tabId) ||
      seenSessions.has(sessionId)
    ) {
      throw agentSessionRefusalError('agent_session_operation_invalid', {
        reason: 'requestMalformed'
      })
    }
    seenTabs.add(tabId)
    seenSessions.add(sessionId)
    if (
      scan.protectedTabIds.has(tabId) ||
      scan.protectedTabIdHexes.has(tabBytes.toString('hex')) ||
      scan.protectedSessionIds.has(sessionId)
    ) {
      throw agentSessionRefusalError('agent_session_conflict', { reason: 'tabIdTaken' })
    }
  }
  if (index.background !== null && !index.background.every((id) => isAgentSessionId(id))) {
    throw agentSessionRefusalError('agent_session_operation_invalid', {
      reason: 'requestMalformed'
    })
  }
  const hasExactRecorded = hasExactAgentSessionStoreMetaKey(db, AGENT_SESSION_TABS_RECORDED)
  const malformedRecorded = hasMalformedAgentSessionStoreMetaKey(db, AGENT_SESSION_TABS_RECORDED)
  const malformedBackfilled = hasMalformedAgentSessionStoreMetaKey(db, BACKGROUND_BACKFILLED_META)
  const primaryBg = readStrictBackgroundArrayKey(db, BACKGROUND_SESSIONS_META)
  const overlayBg = readStrictBackgroundArrayKey(db, BACKGROUND_SESSIONS_OVERLAY_META)
  if (
    (malformedRecorded && (!index.recorded || !hasExactRecorded)) ||
    (index.backgroundBackfilled && malformedBackfilled) ||
    (index.background !== null && primaryBg.unreadable && overlayBg.unreadable)
  ) {
    throw agentSessionRefusalError('agent_session_journal_unreadable', { reason: 'journalCorrupt' })
  }
  return { scan, primaryBg, overlayBg, hasExactRecorded }
}

export function writeAgentSessionStoreTabs(
  db: Database.Database,
  index: NonNullable<AgentSessionStoreRowWrites['sessionTabs']>
): void {
  const validated = validateAgentSessionStoreTabsWrite(db, index)
  const { scan, primaryBg, overlayBg, hasExactRecorded } = validated
  const saved = new Map(scan.readable.map((row) => [row.tabId, row]))
  const nextIds = new Set(index.tabs.map((tab) => tab.tabId))
  const deleteTab = db.prepare(
    "DELETE FROM agent_session_tabs WHERE tab_id = ?1 AND typeof(tab_id) = 'text' AND CAST(tab_id AS BLOB) = CAST(?1 AS BLOB)"
  )
  for (const tabId of saved.keys()) {
    if (!nextIds.has(tabId)) {
      deleteTab.run(tabId)
    }
  }
  const upsert = db.prepare(`INSERT INTO agent_session_tabs (tab_id,session_id,position)
    VALUES (?,?,?) ON CONFLICT(tab_id) DO UPDATE
    SET session_id=excluded.session_id,position=excluded.position`)
  if (index.tabs.length > 0 && scan.tail > Number.MAX_SAFE_INTEGER - index.tabs.length) {
    for (let i = 0; i < index.tabs.length; i++) {
      upsert.run(index.tabs[i].tabId, index.tabs[i].sessionId, i)
    }
  } else {
    let tail = scan.tail
    let previous = -1
    for (const { tabId, sessionId } of index.tabs) {
      const row = saved.get(tabId)
      if (row?.sessionId === sessionId && row.position > previous) {
        previous = row.position
      } else {
        previous = ++tail
        upsert.run(tabId, sessionId, previous)
      }
    }
  }
  if (!(index.recorded && hasExactRecorded)) {
    writeStoreMeta(db, AGENT_SESSION_TABS_RECORDED, index.recorded ? '1' : null)
  }
  if (index.background !== null && primaryBg.unreadable) {
    // Preserve corrupt `background_sessions` untouched; persist live updates in the durable overlay.
    const nextOverlay = index.background.length > 0 ? JSON.stringify(index.background) : null
    writeStoreMeta(db, BACKGROUND_SESSIONS_OVERLAY_META, nextOverlay)
    writeAgentSessionBackgroundMeta(db, {
      background: null,
      backgroundBackfilled: index.backgroundBackfilled
    })
  } else {
    writeAgentSessionBackgroundMeta(db, index)
    if (index.background !== null && !overlayBg.unreadable && overlayBg.present) {
      writeStoreMeta(db, BACKGROUND_SESSIONS_OVERLAY_META, null)
    }
  }
  seedTabScanSnapshot(db, scan.hasUnreadableEntries)
}

const SESSION_TAB_PRESENT_SQL =
  "SELECT 1 AS present FROM agent_session_tabs WHERE session_id = ?1 AND typeof(session_id) = 'text' AND CAST(session_id AS BLOB) = CAST(?1 AS BLOB) LIMIT 1"

/** Whether the saved tab index may hold this chat: unrecorded, its tab, background, or any malformed row. */
export function agentSessionTabIndexMayHold(db: Database.Database, sessionId: string): boolean {
  if (
    !hasExactAgentSessionStoreMetaKey(db, AGENT_SESSION_TABS_RECORDED) ||
    hasMalformedAgentSessionStoreMetaKey(db, AGENT_SESSION_TABS_RECORDED) ||
    hasMalformedAgentSessionStoreMetaKey(db, BACKGROUND_BACKFILLED_META) ||
    db.prepare(SESSION_TAB_PRESENT_SQL).get(sessionId) !== undefined
  ) {
    return true
  }
  const background = readStrictAgentSessionBackgroundMeta(db)
  return (
    background.hasUnreadableEntries ||
    background.ids.includes(sessionId) ||
    hasUnreadableTabRowsCached(db)
  )
}
