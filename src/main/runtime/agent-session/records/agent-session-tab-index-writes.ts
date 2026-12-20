import { agentSessionRefusalError } from '../../../../shared/agent-session/failures/agent-session-wire-refusals'
import { isAgentSessionId } from '../../../../shared/agent-session/lifecycle/agent-session-record'
import type { AgentSessionStoreRowWrites } from '../../../native-chat/agent-session-journal/journal-writer-store-row-changes'
import type Database from '../../../sqlite/sync-database'
import * as bgMeta from './agent-session-background-meta'
import { isReadableAgentSessionStoreTab } from './agent-session-store-row-rules'
import {
  AGENT_SESSION_TABS_RECORDED,
  cacheAgentSessionTabScan,
  scanAgentSessionStoreTabs
} from './agent-session-tab-index-holds'

const writeStoreMeta = (db: Database, key: string, value: string | null) =>
  db
    .prepare(
      value !== null
        ? 'INSERT OR REPLACE INTO agent_session_store_meta (key, value) VALUES (?, ?)'
        : 'DELETE FROM agent_session_store_meta WHERE key = ?'
    )
    .run(...(value !== null ? [key, value] : [key]))

export function validateAgentSessionStoreTabsWrite(
  db: Database,
  index: NonNullable<AgentSessionStoreRowWrites['sessionTabs']>
) {
  const scan = scanAgentSessionStoreTabs(db, true)
  const hasExactRecorded = bgMeta.hasExactAgentSessionStoreMetaKey(db, AGENT_SESSION_TABS_RECORDED)
  if (!hasExactRecorded) {
    scan.readable.forEach((row) => {
      scan.protectedTabIds.add(row.tabId)
      scan.protectedTabIdHexes.add(Buffer.from(row.tabId, 'utf8').toString('hex'))
      scan.protectedSessionIds.add(row.sessionId)
    })
  }
  const failMalformed = (): never => {
    throw agentSessionRefusalError('agent_session_operation_invalid', {
      reason: 'requestMalformed'
    })
  }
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
      failMalformed()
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
  if (
    index.background !== null &&
    (!index.background.add.every(isAgentSessionId) ||
      !index.background.remove.every(isAgentSessionId))
  ) {
    failMalformed()
  }
  const malformedRecorded = bgMeta.hasMalformedAgentSessionStoreMetaKey(
    db,
    AGENT_SESSION_TABS_RECORDED
  )
  const malformedBackfilled = bgMeta.hasMalformedAgentSessionStoreMetaKey(
    db,
    bgMeta.BACKGROUND_BACKFILLED_META
  )
  const malformedBgRows = bgMeta.hasMalformedAgentSessionStoreMetaKey(
    db,
    bgMeta.BACKGROUND_SESSIONS_IN_ROWS
  )
  const usesRows = bgMeta.usesBackgroundRows(db)
  const primaryBg = bgMeta.readStrictBackgroundArrayKey(db, bgMeta.BACKGROUND_SESSIONS_META)
  const overlayBg = bgMeta.readStrictBackgroundArrayKey(db, bgMeta.BACKGROUND_SESSIONS_OVERLAY_META)
  const baselineBg = bgMeta.readStrictBackgroundLegacyBaseline(db)
  if (
    (malformedRecorded && (!index.recorded || !hasExactRecorded)) ||
    (index.backgroundBackfilled && malformedBackfilled) ||
    (index.background !== null && (malformedBgRows || baselineBg.unreadable)) ||
    (index.background !== null && primaryBg.unreadable && overlayBg.unreadable)
  ) {
    throw agentSessionRefusalError('agent_session_journal_unreadable', { reason: 'journalCorrupt' })
  }
  return { scan, primaryBg, overlayBg, hasExactRecorded, usesRows }
}

export function writeAgentSessionStoreTabs(
  db: Database,
  index: NonNullable<AgentSessionStoreRowWrites['sessionTabs']>
): void {
  const { scan, primaryBg, overlayBg, hasExactRecorded, usesRows } =
    validateAgentSessionStoreTabsWrite(db, index)
  const saved = new Map(hasExactRecorded ? scan.readable.map((row) => [row.tabId, row]) : [])
  const nextIds = new Set(index.tabs.map((tab) => tab.tabId))
  const deleteTab = db.prepare(
    "DELETE FROM agent_session_tabs WHERE tab_id = ?1 AND typeof(tab_id) = 'text' AND CAST(tab_id AS BLOB) = CAST(?1 AS BLOB)"
  )
  saved.forEach((_, tabId) => !nextIds.has(tabId) && deleteTab.run(tabId))
  const upsert = db.prepare(`INSERT INTO agent_session_tabs (tab_id,session_id,position)
    VALUES (?,?,?) ON CONFLICT(tab_id) DO UPDATE
    SET session_id=excluded.session_id,position=excluded.position`)
  if (index.tabs.length > 0 && scan.tail > Number.MAX_SAFE_INTEGER - index.tabs.length) {
    index.tabs.forEach((tab, i) => upsert.run(tab.tabId, tab.sessionId, i))
  } else {
    let tail = scan.tail
    let previous = -1
    for (const { tabId, sessionId } of index.tabs) {
      const row = saved.get(tabId)
      previous = row?.sessionId === sessionId && row.position > previous ? row.position : ++tail
      if (!(row?.sessionId === sessionId && row.position === previous)) {
        upsert.run(tabId, sessionId, previous)
      }
    }
  }
  if (!(index.recorded && hasExactRecorded)) {
    writeStoreMeta(db, AGENT_SESSION_TABS_RECORDED, index.recorded ? '1' : null)
  }
  const bgVal = (ids: readonly string[]) => (ids.length > 0 ? JSON.stringify(ids) : null)
  if (index.background !== null && !usesRows && primaryBg.unreadable) {
    const nextOverlay = new Set(index.authoritativeBackground ? [] : overlayBg.ids)
    index.background.remove.forEach((id) => nextOverlay.delete(id))
    index.background.add.forEach((id) => nextOverlay.add(id))
    writeStoreMeta(db, bgMeta.BACKGROUND_SESSIONS_OVERLAY_META, bgVal([...nextOverlay]))
    bgMeta.writeAgentSessionBackgroundMeta(db, {
      background: null,
      backgroundBackfilled: index.backgroundBackfilled
    })
  } else {
    bgMeta.writeAgentSessionBackgroundMeta(db, {
      ...index,
      preserveLegacyProjection: primaryBg.unreadable
    })
    if (index.background !== null && !overlayBg.unreadable && overlayBg.present) {
      writeStoreMeta(db, bgMeta.BACKGROUND_SESSIONS_OVERLAY_META, null)
    } else if (index.background === null) {
      const fg = new Set(scan.readable.map((row) => row.sessionId))
      if (usesRows && fg.size > 0) {
        const reconciled = bgMeta.reconcileLegacyBackgroundIntoRows(db)
        const del = db.prepare(
          "DELETE FROM agent_session_background WHERE session_id = ?1 AND typeof(session_id) = 'text' AND CAST(session_id AS BLOB) = CAST(?1 AS BLOB)"
        )
        let deleted = 0
        fg.forEach((id) => {
          deleted += Number(del.run(id).changes ?? 0)
        })
        if (reconciled || deleted > 0) {
          bgMeta.projectBackgroundRowsToLegacyMeta(db, {
            preserveLegacyProjection: primaryBg.unreadable
          })
        }
        if (!overlayBg.unreadable && overlayBg.present && overlayBg.ids.some((id) => fg.has(id))) {
          writeStoreMeta(
            db,
            bgMeta.BACKGROUND_SESSIONS_OVERLAY_META,
            bgVal(overlayBg.ids.filter((id) => !fg.has(id)))
          )
        }
      } else if (!usesRows) {
        for (const [key, bg] of [
          [bgMeta.BACKGROUND_SESSIONS_META, primaryBg],
          [bgMeta.BACKGROUND_SESSIONS_OVERLAY_META, overlayBg]
        ] as const) {
          if (!bg.unreadable && bg.present && bg.ids.some((id) => fg.has(id))) {
            writeStoreMeta(db, key, bgVal(bg.ids.filter((id) => !fg.has(id))))
          }
        }
      }
    }
  }
  cacheAgentSessionTabScan(db, scan.hasUnreadableEntries)
}
