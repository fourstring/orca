import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import Database from '../../../sqlite/sync-database'
import { JOURNAL_DOMAIN_SCHEMA_001 } from '../../../native-chat/agent-session-journal/database/journal-domain-schema-001'
import { openJournalDomainDatabase } from '../../../native-chat/agent-session-journal/database/journal-domain-database'
import { runJournalTransaction } from '../../../native-chat/agent-session-journal/database/journal-database'
import { agentSessionStoreRowChanges } from '../../../native-chat/agent-session-journal/journal-writer-store-row-changes'
import {
  applyAgentSessionStoreCacheRows,
  copyAgentSessionStoreCache,
  prepareAgentSessionStoreCachePatch
} from './agent-session-store-cache'
import {
  BACKGROUND_SESSIONS_IN_ROWS,
  BACKGROUND_SESSIONS_LEGACY_BASELINE_META,
  BACKGROUND_SESSIONS_META,
  BACKGROUND_SESSIONS_OVERLAY_META,
  hasAgentSessionBackgroundId,
  legacyBackgroundSignature,
  readAgentSessionBackgroundMeta,
  readStrictAgentSessionBackgroundMeta,
  writeAgentSessionBackgroundMeta
} from './agent-session-background-meta'
import {
  AGENT_SESSION_TABS_RECORDED,
  agentSessionTabIndexMayHold,
  writeAgentSessionStoreTabs
} from './agent-session-tab-index-holds'
import type { AgentSessionStoreState } from './agent-session-store-state'
import { AgentSessionTabTable } from './agent-session-tab-table'
import { structuredAgentSessionTabId } from '../../../../shared/agent-session/view/structured-agent-session-projection'

const cleanup: (() => void)[] = []

afterEach(() => {
  for (const close of cleanup.splice(0).toReversed()) {
    close()
  }
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orca-bg-rows-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function seedPreUpgradeDb(filename: string, backgroundIds: readonly string[]): void {
  const db = new Database(filename)
  db.exec(JOURNAL_DOMAIN_SCHEMA_001)
  db.pragma('user_version = 2')
  db.prepare('INSERT INTO agent_session_store_meta (key, value) VALUES (?, ?)').run(
    'background_sessions',
    JSON.stringify(backgroundIds)
  )
  db.close()
}

function emptyStoreState(sessionTabs: AgentSessionTabTable | null): AgentSessionStoreState {
  return {
    records: new Map(),
    operations: new Map(),
    retiredClaimKeys: [],
    unreadableRecords: new Map(),
    sessionTabs
  }
}

describe('agent_session_background row storage', () => {
  it('opens an upgraded profile without migrating on open, copies on first write, atomically projects legacy meta + baseline, and stays empty when cleared', () => {
    const filename = join(tempDir(), 'domain.db')
    const legacyIds = ['chat-1', 'chat-2', 'chat-3']
    seedPreUpgradeDb(filename, legacyIds)

    const { db } = openJournalDomainDatabase(filename)
    let dbOpen = true
    cleanup.push(() => {
      if (dbOpen) {
        db.close()
      }
    })

    // Table exists and is empty on first open; no migration happened during open.
    expect(db.prepare('SELECT COUNT(*) AS count FROM agent_session_background').get()).toEqual({
      count: 0
    })
    expect(readAgentSessionBackgroundMeta(db)).toEqual({ ids: legacyIds, backfilled: false })
    expect(hasAgentSessionBackgroundId(db, 'chat-2')).toBe(true)
    expect(hasAgentSessionBackgroundId(db, 'missing')).toBe(false)

    // First write copies the legacy blob into rows, applies the diff, and projects legacy meta + baseline.
    runJournalTransaction(db, () => {
      writeAgentSessionBackgroundMeta(db, {
        background: { add: ['chat-4'], remove: ['chat-2'] },
        backgroundBackfilled: false
      })
    })

    const expectedAfterFirst = ['chat-1', 'chat-3', 'chat-4']
    expect(
      db
        .prepare('SELECT session_id FROM agent_session_background ORDER BY session_id')
        .all()
        .map((row) => String(row.session_id))
    ).toEqual(expectedAfterFirst)
    expect(
      db
        .prepare("SELECT value FROM agent_session_store_meta WHERE key = 'background_sessions'")
        .get()?.value
    ).toBe(JSON.stringify(expectedAfterFirst))
    expect(
      db
        .prepare('SELECT value FROM agent_session_store_meta WHERE key = ?')
        .get(BACKGROUND_SESSIONS_LEGACY_BASELINE_META)?.value
    ).toBe(legacyBackgroundSignature(JSON.stringify(expectedAfterFirst)))
    expect(readAgentSessionBackgroundMeta(db).ids.toSorted()).toEqual(expectedAfterFirst)
    expect(hasAgentSessionBackgroundId(db, 'chat-2')).toBe(false)
    expect(hasAgentSessionBackgroundId(db, 'chat-4')).toBe(true)

    // Removing every background chat leaves the table empty, clears legacy meta, records absent baseline, and never resurrects ids on reopen.
    runJournalTransaction(db, () => {
      writeAgentSessionBackgroundMeta(db, {
        background: { add: [], remove: ['chat-1', 'chat-3', 'chat-4'] },
        backgroundBackfilled: false
      })
    })
    dbOpen = false
    db.close()

    const reopened = openJournalDomainDatabase(filename).db
    cleanup.push(() => reopened.close())
    expect(readAgentSessionBackgroundMeta(reopened)).toEqual({ ids: [], backfilled: false })
    expect(hasAgentSessionBackgroundId(reopened, 'chat-1')).toBe(false)
    expect(
      reopened
        .prepare("SELECT value FROM agent_session_store_meta WHERE key = 'background_sessions'")
        .get()
    ).toBeUndefined()
    expect(
      reopened
        .prepare('SELECT value FROM agent_session_store_meta WHERE key = ?')
        .get(BACKGROUND_SESSIONS_LEGACY_BASELINE_META)?.value
    ).toBe(legacyBackgroundSignature(null))
  })

  it('rolls back an aborted first-write migration cleanly and succeeds on retry', () => {
    const filename = join(tempDir(), 'rollback.db')
    seedPreUpgradeDb(filename, ['chat-a', 'chat-b'])

    const { db } = openJournalDomainDatabase(filename)
    let dbOpen = true
    cleanup.push(() => {
      if (dbOpen) {
        db.close()
      }
    })

    expect(() =>
      runJournalTransaction(db, () => {
        writeAgentSessionBackgroundMeta(db, {
          background: { add: ['chat-c'], remove: ['chat-a'] },
          backgroundBackfilled: false
        })
        throw new Error('simulated crash mid-transaction')
      })
    ).toThrow('simulated crash mid-transaction')

    // Neither rows nor the migration marker committed.
    expect(db.prepare('SELECT COUNT(*) AS count FROM agent_session_background').get()).toEqual({
      count: 0
    })
    expect(readAgentSessionBackgroundMeta(db).ids).toEqual(['chat-a', 'chat-b'])

    // Retry commits cleanly.
    runJournalTransaction(db, () => {
      writeAgentSessionBackgroundMeta(db, {
        background: { add: ['chat-c'], remove: ['chat-a'] },
        backgroundBackfilled: false
      })
    })
    expect(readAgentSessionBackgroundMeta(db).ids.toSorted()).toEqual(['chat-b', 'chat-c'])
  })

  it('reads legacy blob cleanly on a read-only database that lacks agent_session_background', () => {
    const filename = join(tempDir(), 'readonly.db')
    seedPreUpgradeDb(filename, ['legacy-1', 'legacy-2'])

    const ro = new Database(filename, { readonly: true, fileMustExist: true })
    cleanup.push(() => ro.close())

    expect(readAgentSessionBackgroundMeta(ro)).toEqual({
      ids: ['legacy-1', 'legacy-2'],
      backfilled: false
    })
    expect(hasAgentSessionBackgroundId(ro, 'legacy-2')).toBe(true)
    expect(hasAgentSessionBackgroundId(ro, 'absent')).toBe(false)
  })

  it('keeps rows and legacy projection in sync on large sets (8,914 ids) and skips redundant legacy rewrites on no-op diffs', () => {
    const filename = join(tempDir(), 'wal.db')
    const ids = Array.from(
      { length: 8_914 },
      (_, index) => `session-00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
    )
    seedPreUpgradeDb(filename, ids)

    const { db } = openJournalDomainDatabase(filename)
    let dbOpen = true
    cleanup.push(() => {
      if (dbOpen) {
        db.close()
      }
    })

    runJournalTransaction(db, () => {
      writeAgentSessionBackgroundMeta(db, {
        background: { add: ['session-trigger'], remove: [] },
        backgroundBackfilled: false
      })
    })
    db.pragma('wal_checkpoint(TRUNCATE)')
    const walPath = `${filename}-wal`
    const beforeNoopBytes = statSync(walPath).size

    // A no-op diff does not rewrite the 348 KB legacy blob.
    runJournalTransaction(db, () => {
      writeAgentSessionBackgroundMeta(db, {
        background: { add: ['session-trigger'], remove: [] },
        backgroundBackfilled: false
      })
    })
    expect(statSync(walPath).size - beforeNoopBytes).toBeLessThan(16_384)

    // A real addition updates both row storage and legacy projection atomically.
    runJournalTransaction(db, () => {
      writeAgentSessionBackgroundMeta(db, {
        background: { add: ['session-steady-1'], remove: [] },
        backgroundBackfilled: false
      })
    })
    expect(readAgentSessionBackgroundMeta(db).ids).toHaveLength(8_916)
    const projectedRaw = db
      .prepare('SELECT value FROM agent_session_store_meta WHERE key = ?')
      .get(BACKGROUND_SESSIONS_META)?.value
    expect(typeof projectedRaw).toBe('string')
    expect(JSON.parse(String(projectedRaw))).toHaveLength(8_916)
    expect(JSON.parse(String(projectedRaw))).toContain('session-steady-1')
  })

  it('diffs background changes and round-trips through store cache patches', () => {
    const chat1 = '11111111-1111-4111-8111-111111111111'
    const bg1 = '22222222-2222-4222-8222-222222222222'
    const bg2 = '33333333-3333-4333-8333-333333333333'
    const bg3 = '44444444-4444-4444-8444-444444444444'
    const tab1 = structuredAgentSessionTabId(chat1)
    const tabBg1 = structuredAgentSessionTabId(bg1)
    const initialTabs = new AgentSessionTabTable([[tab1, chat1]], [bg1, bg2])
    const published = emptyStoreState(initialTabs)

    // Move bg1 to a tab, move chat1 to background, add bg3.
    const draft = copyAgentSessionStoreCache(published)
    draft.sessionTabs!.show(bg1, tabBg1)
    draft.sessionTabs!.holdInBackground(chat1)
    draft.sessionTabs!.holdInBackground(bg3)

    const writes = agentSessionStoreRowChanges(published, draft)
    expect(writes?.sessionTabs?.background).toEqual({
      add: [chat1, bg3],
      remove: [bg1]
    })

    // Apply via cache patch (single and batched acknowledgements).
    const draft2 = copyAgentSessionStoreCache(draft)
    draft2.sessionTabs!.hide(bg3)
    const writes2 = agentSessionStoreRowChanges(draft, draft2)!
    expect(writes2.sessionTabs?.background).toEqual({
      add: [],
      remove: [bg3]
    })

    const patched = copyAgentSessionStoreCache(published)
    applyAgentSessionStoreCacheRows(patched, writes!)
    expect(patched.sessionTabs?.backgroundSessionIds().toSorted()).toEqual(
      [bg2, bg3, chat1].toSorted()
    )
    expect(patched.sessionTabs?.tabIdFor(bg1)).toBe(tabBg1)

    const batched = prepareAgentSessionStoreCachePatch(published, [writes!, writes2])
    expect(batched.next.sessionTabs?.backgroundSessionIds().toSorted()).toEqual(
      [bg2, chat1].toSorted()
    )
    expect(batched.writes?.sessionTabs?.background).toEqual({
      add: [chat1],
      remove: [bg1]
    })
  })

  it('protects readable overlay-only ids in row mode and reconciles them into rows before deleting overlay on incremental write', () => {
    const filename = join(tempDir(), 'row-mode-overlay.db')
    const { db } = openJournalDomainDatabase(filename)
    cleanup.push(() => db.close())

    const rowExisting = '11111111-1111-4111-8111-111111111111'
    const overlayKeep = '22222222-2222-4222-8222-222222222222'
    const overlayRemove = '33333333-3333-4333-8333-333333333333'
    const rowAdded = '44444444-4444-4444-8444-444444444444'
    const unheld = '55555555-5555-4555-8555-555555555555'

    runJournalTransaction(db, () => {
      db.prepare('INSERT OR REPLACE INTO agent_session_store_meta (key, value) VALUES (?, ?)').run(
        AGENT_SESSION_TABS_RECORDED,
        '1'
      )
      db.prepare('INSERT OR REPLACE INTO agent_session_store_meta (key, value) VALUES (?, ?)').run(
        BACKGROUND_SESSIONS_IN_ROWS,
        '1'
      )
      db.prepare('INSERT INTO agent_session_background (session_id) VALUES (?)').run(rowExisting)
      db.prepare('INSERT OR REPLACE INTO agent_session_store_meta (key, value) VALUES (?, ?)').run(
        BACKGROUND_SESSIONS_OVERLAY_META,
        JSON.stringify([overlayKeep, overlayRemove])
      )
    })

    // Before reconciliation, row-mode hold checks and readers must still protect overlay-only ids.
    expect(agentSessionTabIndexMayHold(db, rowExisting)).toBe(true)
    expect(agentSessionTabIndexMayHold(db, overlayKeep)).toBe(true)
    expect(agentSessionTabIndexMayHold(db, overlayRemove)).toBe(true)
    expect(agentSessionTabIndexMayHold(db, unheld)).toBe(false)
    expect(hasAgentSessionBackgroundId(db, overlayKeep)).toBe(true)
    expect(readAgentSessionBackgroundMeta(db).ids.toSorted()).toEqual(
      [rowExisting, overlayKeep, overlayRemove].toSorted()
    )

    // An incremental row-mode background write must import readable overlay ids into rows
    // before applying explicit removals and retiring the overlay key.
    runJournalTransaction(db, () => {
      writeAgentSessionStoreTabs(db, {
        recorded: true,
        tabs: [],
        background: { add: [rowAdded], remove: [overlayRemove] },
        backgroundBackfilled: false
      })
    })

    expect(
      db
        .prepare('SELECT value FROM agent_session_store_meta WHERE key = ?')
        .get(BACKGROUND_SESSIONS_OVERLAY_META)
    ).toBeUndefined()
    expect(
      db
        .prepare('SELECT session_id FROM agent_session_background ORDER BY session_id')
        .all()
        .map((row) => String(row.session_id))
    ).toEqual([rowExisting, overlayKeep, rowAdded].toSorted())
    expect(agentSessionTabIndexMayHold(db, overlayKeep)).toBe(true)
    expect(agentSessionTabIndexMayHold(db, rowAdded)).toBe(true)
    expect(agentSessionTabIndexMayHold(db, overlayRemove)).toBe(false)
    expect(agentSessionTabIndexMayHold(db, unheld)).toBe(false)
  })

  it('#10: reconciles bidirectional 0.6.0 <-> 0.7.0 background additions and removals across alternating writers', () => {
    const filename = join(tempDir(), 'bidirectional-060-070.db')
    const { db } = openJournalDomainDatabase(filename)
    cleanup.push(() => db.close())

    const idA = '11111111-1111-4111-8111-111111111111'
    const idB = '22222222-2222-4222-8222-222222222222'
    const idC = '33333333-3333-4333-8333-333333333333'
    const idD = '44444444-4444-4444-8444-444444444444'
    const idE = '55555555-5555-4555-8555-555555555555'

    // Helper simulating 0.6.0 (C) reading/writing the legacy `background_sessions` metadata key directly.
    const readAs060 = (): string[] => {
      const raw = db
        .prepare('SELECT value FROM agent_session_store_meta WHERE key = ?')
        .get(BACKGROUND_SESSIONS_META)?.value
      if (typeof raw !== 'string') {
        return []
      }
      const parsed: unknown = JSON.parse(raw)
      return Array.isArray(parsed) ? parsed.map(String) : []
    }
    const writeAs060 = (ids: readonly string[]) => {
      runJournalTransaction(db, () => {
        if (ids.length === 0) {
          db.prepare('DELETE FROM agent_session_store_meta WHERE key = ?').run(
            BACKGROUND_SESSIONS_META
          )
        } else {
          db.prepare(
            'INSERT OR REPLACE INTO agent_session_store_meta (key, value) VALUES (?, ?)'
          ).run(BACKGROUND_SESSIONS_META, JSON.stringify(ids))
        }
      })
    }
    const writeAs070 = (add: string[], remove: string[]) => {
      runJournalTransaction(db, () => {
        writeAgentSessionStoreTabs(db, {
          recorded: true,
          tabs: [],
          background: { add, remove },
          backgroundBackfilled: false
        })
      })
    }

    runJournalTransaction(db, () => {
      db.prepare('INSERT OR REPLACE INTO agent_session_store_meta (key, value) VALUES (?, ?)').run(
        AGENT_SESSION_TABS_RECORDED,
        '1'
      )
    })

    // Step 1: C (0.6.0) writes A -> both C and H2 see [A].
    writeAs060([idA])
    expect(readAs060()).toEqual([idA])
    expect(readAgentSessionBackgroundMeta(db).ids).toEqual([idA])
    expect(readStrictAgentSessionBackgroundMeta(db).ids).toEqual([idA])
    expect(agentSessionTabIndexMayHold(db, idA)).toBe(true)

    // Step 2: H2 (0.7.0) removes A & adds B -> BOTH C and H2 see [B]!
    writeAs070([idB], [idA])
    expect(readAs060()).toEqual([idB])
    expect(readAgentSessionBackgroundMeta(db).ids).toEqual([idB])
    expect(readStrictAgentSessionBackgroundMeta(db).ids).toEqual([idB])
    expect(agentSessionTabIndexMayHold(db, idA)).toBe(false)
    expect(agentSessionTabIndexMayHold(db, idB)).toBe(true)

    // Step 3: C (0.6.0) adds C & removes B -> H2 immediately reconciles reads/holds to [C] (NOT B)!
    writeAs060([idC])
    expect(readAs060()).toEqual([idC])
    expect(readAgentSessionBackgroundMeta(db).ids).toEqual([idC])
    expect(hasAgentSessionBackgroundId(db, idB)).toBe(false)
    expect(hasAgentSessionBackgroundId(db, idC)).toBe(true)
    expect(readStrictAgentSessionBackgroundMeta(db).ids).toEqual([idC])
    expect(agentSessionTabIndexMayHold(db, idB)).toBe(false)
    expect(agentSessionTabIndexMayHold(db, idC)).toBe(true)

    // Step 4: H2 (0.7.0) adds D -> reconciles rows to C first, then adds D; BOTH C and H2 see [C, D]!
    writeAs070([idD], [])
    expect(readAs060().toSorted()).toEqual([idC, idD].toSorted())
    expect(readAgentSessionBackgroundMeta(db).ids.toSorted()).toEqual([idC, idD].toSorted())
    expect(
      db
        .prepare('SELECT session_id FROM agent_session_background ORDER BY session_id')
        .all()
        .map((row) => String(row.session_id))
    ).toEqual([idC, idD].toSorted())
    expect(agentSessionTabIndexMayHold(db, idB)).toBe(false)
    expect(agentSessionTabIndexMayHold(db, idC)).toBe(true)
    expect(agentSessionTabIndexMayHold(db, idD)).toBe(true)

    // Step 5: C clears all -> H2 detects removal of everything, sees []; H2 clears -> C adds E -> H2 sees [E].
    writeAs060([])
    expect(readAgentSessionBackgroundMeta(db).ids).toEqual([])
    expect(agentSessionTabIndexMayHold(db, idC)).toBe(false)
    expect(agentSessionTabIndexMayHold(db, idD)).toBe(false)
    writeAs070([], [])
    expect(readAs060()).toEqual([])
    expect(
      db
        .prepare('SELECT value FROM agent_session_store_meta WHERE key = ?')
        .get(BACKGROUND_SESSIONS_LEGACY_BASELINE_META)?.value
    ).toBe(legacyBackgroundSignature(null))
    writeAs060([idE])
    expect(readAgentSessionBackgroundMeta(db).ids).toEqual([idE])
    expect(agentSessionTabIndexMayHold(db, idE)).toBe(true)

    // Step 6: Malformed baseline fails closed on reads/holds and refuses writes.
    runJournalTransaction(db, () => {
      db.prepare('INSERT OR REPLACE INTO agent_session_store_meta (key, value) VALUES (?, ?)').run(
        BACKGROUND_SESSIONS_LEGACY_BASELINE_META,
        'corrupt-baseline'
      )
    })
    expect(readStrictAgentSessionBackgroundMeta(db).hasUnreadableEntries).toBe(true)
    expect(agentSessionTabIndexMayHold(db, idA)).toBe(true)
    expect(() => writeAs070([idA], [])).toThrow()
  })
})
