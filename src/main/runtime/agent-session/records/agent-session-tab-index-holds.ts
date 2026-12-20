import type Database from '../../../sqlite/sync-database'
import * as bgMeta from './agent-session-background-meta'
import {
  decodeSqliteOperationKey,
  decodeStrictSqliteText,
  markTabTableUnreadable
} from './agent-session-records-changed'
import { isReadableAgentSessionStoreTab } from './agent-session-store-row-rules'
import { agentSessionTabTableFromStored } from './agent-session-tab-table'

export {
  validateAgentSessionStoreTabsWrite,
  writeAgentSessionStoreTabs
} from './agent-session-tab-index-writes'

/** Never-recorded differs from recorded-empty; legacy fallback cannot infer this from row count (#17439). */
export const AGENT_SESSION_TABS_RECORDED = 'session_tabs_recorded'

const TAB_RAW_COLUMNS = `typeof(tab_id) AS tab_id_type, CAST(tab_id AS BLOB) AS tab_id_blob,
  typeof(session_id) AS session_id_type, CAST(session_id AS BLOB) AS session_id_blob,
  CASE WHEN typeof(position) IN ('integer', 'real') AND position BETWEEN -9007199254740991 AND 9007199254740991
  THEN position ELSE NULL END AS safe_position`

type TabScan = ReturnType<typeof scanAgentSessionStoreTabs>
type Snapshot = {
  stamp: bgMeta.SqliteDbSnapshotStamp
  hasUnreadable: boolean
  hasUnreadableBackground?: boolean
  overlayBackgroundIds?: ReadonlySet<string>
  legacyDiverged?: boolean
  legacyAuthoritativeIds?: ReadonlySet<string>
  scan?: TabScan
}
const tabScanSnapshots = new WeakMap<Database, Snapshot>()
bgMeta.registerSqliteRollbackCacheClearer((db) => tabScanSnapshots.delete(db))

export const cacheAgentSessionTabScan = (
  db: Database,
  hasUnreadable: boolean,
  hasUnreadableBackground?: boolean
) =>
  tabScanSnapshots.set(db, {
    stamp: bgMeta.readSqliteTableSnapshotStamp(db, 'tabs'),
    hasUnreadable,
    hasUnreadableBackground
  })

export function advanceNonTabSnapshotTotalChanges(
  db: Database,
  prior: bgMeta.SqliteDbSnapshotStamp
): void {
  const cached = tabScanSnapshots.get(db)
  if (!cached || !bgMeta.sameSqliteDbSnapshotStamp(cached.stamp, prior)) {
    return
  }
  const next = bgMeta.readSqliteTableSnapshotStamp(db, 'tabs')
  if (bgMeta.sameSqliteDbSnapshotStamp({ ...next, rev: prior.rev }, prior)) {
    cached.stamp = next
  }
}

export function scanAgentSessionStoreTabs(db: Database, ordered: boolean) {
  const order = ordered ? 'position' : 'rowid'
  const rows = db
    .prepare(`SELECT ${TAB_RAW_COLUMNS} FROM agent_session_tabs ORDER BY ${order}`)
    .all()
  const tabCounts = new Map<string, number>()
  const sessionCounts = new Map<string, number>()
  const bump = (map: Map<string, number>, key: string | null) =>
    key !== null && map.set(key, (map.get(key) ?? 0) + 1)
  const add = (set: Set<string>, value: string | null) => value !== null && set.add(value)
  const parsed = rows.map((row) => {
    const rawTabId = decodeSqliteOperationKey(row.tab_id_blob)
    const rawSessionId = decodeSqliteOperationKey(row.session_id_blob)
    bump(tabCounts, rawTabId)
    bump(sessionCounts, rawSessionId)
    return {
      rawTabId,
      rawSessionId,
      pos:
        typeof row.safe_position === 'number' && Number.isSafeInteger(row.safe_position)
          ? row.safe_position || 0
          : null,
      tabIdHex:
        row.tab_id_blob instanceof Uint8Array ? Buffer.from(row.tab_id_blob).toString('hex') : null,
      tabId: decodeStrictSqliteText(row.tab_id_type, row.tab_id_blob),
      sessionId: decodeStrictSqliteText(row.session_id_type, row.session_id_blob)
    }
  })
  const readable: { tabId: string; sessionId: string; position: number }[] = []
  const protectedTabIds = new Set<string>()
  const protectedTabIdHexes = new Set<string>()
  const protectedSessionIds = new Set<string>()
  let tail = -1
  let hasUnreadableEntries = false
  for (const e of parsed) {
    if (
      e.tabId !== null &&
      e.sessionId !== null &&
      e.pos !== null &&
      isReadableAgentSessionStoreTab({ tabId: e.tabId, sessionId: e.sessionId }) &&
      tabCounts.get(e.tabId) === 1 &&
      sessionCounts.get(e.sessionId) === 1
    ) {
      readable.push({ tabId: e.tabId, sessionId: e.sessionId, position: e.pos })
      tail = Math.max(tail, e.pos)
    } else {
      hasUnreadableEntries = true
      add(protectedTabIds, e.rawTabId)
      add(protectedTabIdHexes, e.tabIdHex)
      add(protectedSessionIds, e.rawSessionId)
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

function getTabSnapshotCached(db: Database): Snapshot {
  const stamp = bgMeta.readSqliteTableSnapshotStamp(db, 'tabs')
  const cached = tabScanSnapshots.get(db)
  if (cached && bgMeta.sameSqliteDbSnapshotStamp(cached.stamp, stamp)) {
    return cached
  }
  const scan = scanAgentSessionStoreTabs(db, false)
  const fresh: Snapshot = { stamp, hasUnreadable: scan.hasUnreadableEntries, scan }
  tabScanSnapshots.set(db, fresh)
  return fresh
}

function getBackgroundRowHoldStateCached(db: Database): {
  hasUnreadableBackground: boolean
  overlayBackgroundIds: ReadonlySet<string>
  legacyDiverged: boolean
  legacyAuthoritativeIds: ReadonlySet<string> | undefined
} {
  const entry = getTabSnapshotCached(db)
  if (
    entry.hasUnreadableBackground === undefined ||
    entry.overlayBackgroundIds === undefined ||
    entry.legacyDiverged === undefined
  ) {
    const { primary, overlay, baseline, legacyDiverged } =
      bgMeta.inspectStrictBackgroundLegacyState(db)
    entry.overlayBackgroundIds = overlay.unreadable ? new Set() : new Set(overlay.ids)
    entry.legacyDiverged = legacyDiverged
    entry.legacyAuthoritativeIds = legacyDiverged
      ? new Set([...primary.ids, ...entry.overlayBackgroundIds])
      : undefined
    if (entry.hasUnreadableBackground === undefined) {
      entry.hasUnreadableBackground =
        baseline.unreadable ||
        primary.unreadable ||
        overlay.unreadable ||
        bgMeta.scanStrictAgentSessionBackgroundRows(db).hasUnreadableEntries
    }
  }
  return {
    hasUnreadableBackground: entry.hasUnreadableBackground,
    overlayBackgroundIds: entry.overlayBackgroundIds,
    legacyDiverged: entry.legacyDiverged,
    legacyAuthoritativeIds: entry.legacyAuthoritativeIds
  }
}

export function areBothBackgroundListsUnreadable(db: Database): boolean {
  if (
    bgMeta.hasExactAgentSessionStoreMetaKey(db, bgMeta.BACKGROUND_SESSIONS_IN_ROWS) &&
    bgMeta.hasBackgroundTable(db)
  ) {
    const { primary, overlay, baseline } = bgMeta.inspectStrictBackgroundLegacyState(db)
    return (
      bgMeta.hasMalformedAgentSessionStoreMetaKey(db, bgMeta.BACKGROUND_SESSIONS_IN_ROWS) ||
      baseline.unreadable ||
      (primary.unreadable && overlay.unreadable)
    )
  }
  return (
    bgMeta.readStrictBackgroundArrayKey(db, bgMeta.BACKGROUND_SESSIONS_META).unreadable &&
    bgMeta.readStrictBackgroundArrayKey(db, bgMeta.BACKGROUND_SESSIONS_OVERLAY_META).unreadable
  )
}

export function loadAgentSessionStoreTabsWithStatus(db: Database) {
  const recorded = bgMeta.hasExactAgentSessionStoreMetaKey(db, AGENT_SESSION_TABS_RECORDED)
  const metaMalformed =
    bgMeta.hasMalformedAgentSessionStoreMetaKey(db, AGENT_SESSION_TABS_RECORDED) ||
    bgMeta.hasMalformedAgentSessionStoreMetaKey(db, bgMeta.BACKGROUND_BACKFILLED_META) ||
    bgMeta.hasMalformedAgentSessionStoreMetaKey(db, bgMeta.BACKGROUND_SESSIONS_IN_ROWS)
  const background = bgMeta.readStrictAgentSessionBackgroundMeta(db)
  const cached = tabScanSnapshots.get(db)
  const prior =
    cached?.scan &&
    bgMeta.sameSqliteDbSnapshotStamp(cached.stamp, bgMeta.readSqliteTableSnapshotStamp(db, 'tabs'))
      ? cached.scan
      : undefined
  prior?.readable.sort((left, right) => left.position - right.position)
  const scan = prior ?? scanAgentSessionStoreTabs(db, true)
  cacheAgentSessionTabScan(db, scan.hasUnreadableEntries, background.hasUnreadableEntries)
  const table = agentSessionTabTableFromStored([], background)
  const unrecordedDurableRows = !recorded && (scan.readable.length > 0 || background.ids.length > 0)
  if (!recorded) {
    background.ids.forEach((id) => scan.protectedSessionIds.add(id))
  }
  scan.readable.forEach((e) =>
    recorded
      ? table.show(e.sessionId, e.tabId)
      : (scan.protectedTabIds.add(e.tabId), scan.protectedSessionIds.add(e.sessionId))
  )
  const hasUnreadableEntries =
    metaMalformed ||
    background.hasUnreadableEntries ||
    scan.hasUnreadableEntries ||
    unrecordedDurableRows
  if (hasUnreadableEntries) {
    markTabTableUnreadable(table, scan.protectedTabIds, scan.protectedSessionIds)
  }
  return {
    sessionTabs: recorded ? table : null,
    background,
    hasUnreadableEntries,
    protectedTabIds: scan.protectedTabIds,
    protectedSessionIds: scan.protectedSessionIds
  }
}

export const loadAgentSessionStoreTabs = (db: Database) =>
  loadAgentSessionStoreTabsWithStatus(db).sessionTabs

const SESSION_TAB_PRESENT_SQL =
  "SELECT 1 AS present FROM agent_session_tabs WHERE session_id = ?1 AND typeof(session_id) = 'text' AND CAST(session_id AS BLOB) = CAST(?1 AS BLOB) LIMIT 1"

/** Whether the saved tab index may hold this chat: unrecorded, its tab, background, or any malformed row. */
export function agentSessionTabIndexMayHold(db: Database, sessionId: string): boolean {
  if (
    !bgMeta.hasExactAgentSessionStoreMetaKey(db, AGENT_SESSION_TABS_RECORDED) ||
    bgMeta.hasMalformedAgentSessionStoreMetaKey(db, AGENT_SESSION_TABS_RECORDED) ||
    bgMeta.hasMalformedAgentSessionStoreMetaKey(db, bgMeta.BACKGROUND_BACKFILLED_META) ||
    bgMeta.hasMalformedAgentSessionStoreMetaKey(db, bgMeta.BACKGROUND_SESSIONS_IN_ROWS) ||
    db.prepare(SESSION_TAB_PRESENT_SQL).get(sessionId) !== undefined
  ) {
    return true
  }
  if (
    bgMeta.hasExactAgentSessionStoreMetaKey(db, bgMeta.BACKGROUND_SESSIONS_IN_ROWS) &&
    bgMeta.hasBackgroundTable(db)
  ) {
    const bgHold = getBackgroundRowHoldStateCached(db)
    if (bgHold.hasUnreadableBackground || getTabSnapshotCached(db).hasUnreadable) {
      return true
    }
    if (bgHold.legacyDiverged) {
      return bgHold.legacyAuthoritativeIds?.has(sessionId) ?? false
    }
    return (
      bgMeta.hasStrictAgentSessionBackgroundRow(db, sessionId) ||
      bgHold.overlayBackgroundIds.has(sessionId)
    )
  }
  const bg = bgMeta.readStrictAgentSessionBackgroundMeta(db)
  return (
    bg.hasUnreadableEntries || bg.ids.includes(sessionId) || getTabSnapshotCached(db).hasUnreadable
  )
}
