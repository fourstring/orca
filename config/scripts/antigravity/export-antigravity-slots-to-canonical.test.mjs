import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  exportAntigravitySlotsToCanonical,
  main,
  parseExportCliArgs
} from './export-antigravity-slots-to-canonical.mjs'
import {
  DOWNGRADE_HANDOFFS_DIR,
  SLOT_ORIGIN_FILE,
  createDefaultFsOps
} from './export-antigravity-slots-tx.mjs'

const dirs = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function makeFixture(prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(root)
  const slotsRoot = join(root, 'agy-sessions')
  const googleCanonical = join(root, 'google-home', '.gemini', 'antigravity-cli')
  const orcaCanonical = join(root, 'orca-home', 'antigravity-acp')
  await mkdir(slotsRoot, { recursive: true })
  await mkdir(googleCanonical, { recursive: true })
  await mkdir(orcaCanonical, { recursive: true })
  return { root, slotsRoot, googleCanonical, orcaCanonical }
}

async function writeSlotOrigin(slotDir, canonicalAppDataDir, isOrcaOwnedHome, extras = {}) {
  await mkdir(slotDir, { recursive: true })
  await writeFile(
    join(slotDir, SLOT_ORIGIN_FILE),
    JSON.stringify(
      {
        version: 1,
        canonicalAppDataDir: resolve(canonicalAppDataDir),
        geminiDir: resolve(join(canonicalAppDataDir, '..')),
        homeKind: isOrcaOwnedHome ? 'orca-owned' : 'google-canonical',
        isOrcaOwnedHome,
        committedConversationIds: [],
        updatedAt: '2026-12-20T00:00:00.000Z',
        ...extras
      },
      null,
      2
    )
  )
}

/** Creates a real SQLite conversation DB; when `keepWal` is true, appends WAL rows without full checkpointing. */
async function createSqliteConversationDb(storeDir, convId, turns, { keepWal = false } = {}) {
  const convDir = join(storeDir, 'conversations')
  await mkdir(convDir, { recursive: true })
  const dbPath = join(convDir, `${convId}.db`)
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('CREATE TABLE IF NOT EXISTS turns (seq INTEGER PRIMARY KEY, body TEXT NOT NULL)')
    const insert = db.prepare('INSERT OR REPLACE INTO turns (seq, body) VALUES (?, ?)')
    if (keepWal) {
      db.exec('PRAGMA journal_mode = WAL')
      db.exec('PRAGMA wal_autocheckpoint = 0')
      for (let i = 0; i < turns.length; i += 1) {
        insert.run(i + 1, turns[i])
      }
      // Keep an uncheckpointed WAL sidecar on disk by copying before close.
      const mainBytes = await readFile(dbPath)
      const walBytes = await readFile(`${dbPath}-wal`).catch(() => null)
      db.close()
      await writeFile(dbPath, mainBytes)
      if (walBytes && walBytes.length > 0) {
        await writeFile(`${dbPath}-wal`, walBytes)
      }
      return dbPath
    }
    for (let i = 0; i < turns.length; i += 1) {
      insert.run(i + 1, turns[i])
    }
  } finally {
    try {
      db.close()
    } catch {
      // Already closed in keepWal branch.
    }
  }
  return dbPath
}

function readSqliteTurns(dbPath) {
  const db = new DatabaseSync(dbPath)
  try {
    const check = db.prepare('PRAGMA quick_check').all()
    expect(check).toEqual([{ quick_check: 'ok' }])
    return db
      .prepare('SELECT body FROM turns ORDER BY seq')
      .all()
      .map((row) => String(row.body))
  } finally {
    db.close()
  }
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

describe('export-antigravity-slots-to-canonical (N01, N02, #14)', () => {
  it('N02 + #14: routes mixed Google and Orca-owned slots to their exact recorded canonical homes, validates SQLite, retires slots, and writes offline handoff manifests', async () => {
    const { slotsRoot, googleCanonical, orcaCanonical } = await makeFixture('orca-agy-mixed-')
    const googleConv = 'f4a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const subId = 'a1b2c3d4-6007-4ca0-8b42-e3223c31ac7b'
    const orcaConv = 'b5a656b3-6007-4ca0-8b42-e3223c31ac7b'

    const googleSlot = join(slotsRoot, 'slot-google')
    await writeSlotOrigin(googleSlot, googleCanonical, false, {
      sessionId: 'chat-google',
      committedConversationIds: [googleConv]
    })
    await createSqliteConversationDb(googleSlot, googleConv, ['google-turn-1', 'google-turn-2'], {
      keepWal: true
    })
    await mkdir(join(googleSlot, 'annotations'), { recursive: true })
    await mkdir(join(googleSlot, 'brain', googleConv, '.system_generated', 'subagents'), {
      recursive: true
    })
    await mkdir(join(googleSlot, 'brain', subId), { recursive: true })
    await writeFile(join(googleSlot, 'annotations', `${googleConv}.pbtxt`), 'ann-google-v2')
    await writeFile(
      join(googleSlot, 'brain', googleConv, '.system_generated', 'subagents', `${subId}.json`),
      '{}'
    )
    await writeFile(join(googleSlot, 'brain', googleConv, 'plan.md'), 'root-plan')
    await writeFile(join(googleSlot, 'brain', subId, 'notes.md'), 'child-note')

    const orcaSlot = join(slotsRoot, 'slot-orca')
    await writeSlotOrigin(orcaSlot, orcaCanonical, true, {
      sessionId: 'chat-orca',
      committedConversationIds: [orcaConv]
    })
    await createSqliteConversationDb(orcaSlot, orcaConv, ['orca-turn-1'])
    await mkdir(join(orcaSlot, 'annotations'), { recursive: true })
    await writeFile(join(orcaSlot, 'annotations', `${orcaConv}.pbtxt`), 'ann-orca-v1')

    // Dry-run does not mutate canonical or retire slots.
    const dry = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsRoot],
      dryRun: true
    })
    expect(dry.ok).toBe(true)
    expect(dry.exported).toBe(2)
    await expect(
      lstat(join(googleCanonical, 'conversations', `${googleConv}.db`))
    ).rejects.toThrow()
    await expect(lstat(join(orcaCanonical, 'conversations', `${orcaConv}.db`))).rejects.toThrow()

    // Real export routes each slot to its own canonical home (never mixing Google and Orca homes!).
    const actual = await exportAntigravitySlotsToCanonical({ slotRoots: [slotsRoot] })
    expect(actual.ok).toBe(true)
    expect(actual.exported).toBe(2)
    expect(actual.errors).toEqual([])

    expect(readSqliteTurns(join(googleCanonical, 'conversations', `${googleConv}.db`))).toEqual([
      'google-turn-1',
      'google-turn-2'
    ])
    expect(
      await readFile(join(googleCanonical, 'annotations', `${googleConv}.pbtxt`), 'utf8')
    ).toBe('ann-google-v2')
    expect(await readFile(join(googleCanonical, 'brain', googleConv, 'plan.md'), 'utf8')).toBe(
      'root-plan'
    )
    expect(await readFile(join(googleCanonical, 'brain', subId, 'notes.md'), 'utf8')).toBe(
      'child-note'
    )
    await expect(lstat(join(googleCanonical, 'conversations', `${orcaConv}.db`))).rejects.toThrow()

    expect(readSqliteTurns(join(orcaCanonical, 'conversations', `${orcaConv}.db`))).toEqual([
      'orca-turn-1'
    ])
    expect(await readFile(join(orcaCanonical, 'annotations', `${orcaConv}.pbtxt`), 'utf8')).toBe(
      'ann-orca-v1'
    )
    await expect(lstat(join(orcaCanonical, 'conversations', `${googleConv}.db`))).rejects.toThrow()

    // Exported active slot copies are retired non-destructively and offline handoff manifests exist.
    await expect(lstat(join(googleSlot, 'conversations', `${googleConv}.db`))).rejects.toThrow()
    const googleHandoff = JSON.parse(
      await readFile(join(googleSlot, DOWNGRADE_HANDOFFS_DIR, `${googleConv}.json`), 'utf8')
    )
    expect(googleHandoff).toMatchObject({
      version: 1,
      state: 'handed-off-to-canonical',
      conversationId: googleConv,
      canonicalAppDataDir: resolve(googleCanonical)
    })
    expect(
      await lstat(join(googleHandoff.retiredArchiveDir, 'conversations', `${googleConv}.db`))
    ).toBeTruthy()
  })

  it('N01: rolls back and restores prior canonical main DB + WAL + brain + annotation byte-for-byte on injected main-DB rename failure', async () => {
    const { slotsRoot, googleCanonical } = await makeFixture('orca-agy-rollback-')
    const convId = 'c4a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const slotDir = join(slotsRoot, 'slot-rollback')
    await writeSlotOrigin(slotDir, googleCanonical, false)

    // Prior canonical has main DB + uncheckpointed WAL + brain + annotation.
    const canonDbPath = await createSqliteConversationDb(
      googleCanonical,
      convId,
      ['canon-turn-1', 'canon-turn-2-in-wal'],
      { keepWal: true }
    )
    await mkdir(join(googleCanonical, 'annotations'), { recursive: true })
    await mkdir(join(googleCanonical, 'brain', convId), { recursive: true })
    await writeFile(join(googleCanonical, 'annotations', `${convId}.pbtxt`), 'prior-canon-ann')
    await writeFile(join(googleCanonical, 'brain', convId, 'state.md'), 'prior-canon-brain')

    const priorMainBytes = await readFile(canonDbPath)
    const priorWalBytes = await readFile(`${canonDbPath}-wal`)
    expect(priorWalBytes.length).toBeGreaterThan(0)

    // Newer slot has main DB WITHOUT WAL + new brain + new annotation.
    await createSqliteConversationDb(slotDir, convId, ['slot-turn-1', 'slot-turn-2', 'slot-turn-3'])
    await mkdir(join(slotDir, 'annotations'), { recursive: true })
    await mkdir(join(slotDir, 'brain', convId), { recursive: true })
    await writeFile(join(slotDir, 'annotations', `${convId}.pbtxt`), 'new-slot-ann')
    await writeFile(join(slotDir, 'brain', convId, 'state.md'), 'new-slot-brain')

    // Inject a failure on the EXACT rename targeting canonical conversations/<convId>.db.
    const defaultFs = createDefaultFsOps()
    let injectedOnce = false
    const failingFsOps = {
      ...defaultFs,
      rename: async (oldPath, newPath) => {
        if (!injectedOnce && resolve(newPath) === resolve(canonDbPath)) {
          injectedOnce = true
          const err = new Error('EIO: injected main DB rename failure')
          err.code = 'EIO'
          throw err
        }
        return defaultFs.rename(oldPath, newPath)
      }
    }

    await expect(
      exportAntigravitySlotsToCanonical({
        slotRoots: [slotsRoot],
        force: true,
        fsOps: failingFsOps
      })
    ).rejects.toThrow(/injected main DB rename failure/)
    expect(injectedOnce).toBe(true)

    // Prior canonical main DB, WAL, brain, and annotation MUST be restored byte-for-byte!
    expect(sha256(await readFile(canonDbPath))).toBe(sha256(priorMainBytes))
    expect(sha256(await readFile(`${canonDbPath}-wal`))).toBe(sha256(priorWalBytes))
    expect(await readFile(join(googleCanonical, 'annotations', `${convId}.pbtxt`), 'utf8')).toBe(
      'prior-canon-ann'
    )
    expect(await readFile(join(googleCanonical, 'brain', convId, 'state.md'), 'utf8')).toBe(
      'prior-canon-brain'
    )
    expect(readSqliteTurns(canonDbPath)).toEqual(['canon-turn-1', 'canon-turn-2-in-wal'])
    // Source slot was NOT retired when export failed!
    expect(await lstat(join(slotDir, 'conversations', `${convId}.db`))).toBeTruthy()
  })

  it('N01: rejects corrupt non-SQLite database before mutating canonical destination', async () => {
    const { slotsRoot, googleCanonical } = await makeFixture('orca-agy-corrupt-')
    const convId = 'd4a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const slotDir = join(slotsRoot, 'slot-corrupt')
    await writeSlotOrigin(slotDir, googleCanonical, false)
    await mkdir(join(slotDir, 'conversations'), { recursive: true })
    await writeFile(join(slotDir, 'conversations', `${convId}.db`), 'not-a-valid-sqlite-file')

    const canonDbPath = await createSqliteConversationDb(googleCanonical, convId, ['good-canon'])
    const priorBytes = await readFile(canonDbPath)

    await expect(
      exportAntigravitySlotsToCanonical({ slotRoots: [slotsRoot], force: true })
    ).rejects.toThrow()
    expect(sha256(await readFile(canonDbPath))).toBe(sha256(priorBytes))
  })

  it('N02: excludes temporary copy/fork files, refuses missing origins & brain/annotation-only conflicts, and fails on EACCES or missing --id', async () => {
    const { slotsRoot, googleCanonical } = await makeFixture('orca-agy-n02-')
    const convId = 'e4a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const tempConvId = 'e5a656b3-6007-4ca0-8b42-e3223c31ac7b'

    // 1. Temporary copy-* slot folder, temporaryCopySlot manifest slot, and .orca-fork-*.db are strictly ignored.
    const copyFolderSlot = join(slotsRoot, 'copy-1234')
    await createSqliteConversationDb(copyFolderSlot, tempConvId, ['ignored'])

    const markedTempSlot = join(slotsRoot, 'abcdef0123456789abcdef0123456789')
    await writeSlotOrigin(markedTempSlot, googleCanonical, false, { temporaryCopySlot: true })
    await createSqliteConversationDb(markedTempSlot, tempConvId, ['ignored'])

    const realSlot = join(slotsRoot, 'slot-real')
    await writeSlotOrigin(realSlot, googleCanonical, false)
    await createSqliteConversationDb(realSlot, convId, ['turn-1'])
    await writeFile(
      join(realSlot, 'conversations', `.orca-fork-${tempConvId}-deadbeef.db`),
      'temp-fork'
    )
    await writeFile(join(realSlot, 'conversations', `copy-${tempConvId}.db`), 'temp-copy')
    await writeFile(join(realSlot, 'conversations', `${tempConvId}.tmp.db`), 'temp-file')

    // Canonical has IDENTICAL DB bytes, but DIFFERENT brain and annotation -> MUST detect conflict without --force!
    await createSqliteConversationDb(googleCanonical, convId, ['turn-1'])
    // Copy exact DB bytes so DB hash matches 100% and ONLY brain differs.
    await writeFile(
      join(googleCanonical, 'conversations', `${convId}.db`),
      await readFile(join(realSlot, 'conversations', `${convId}.db`))
    )
    await mkdir(join(realSlot, 'brain', convId), { recursive: true })
    await mkdir(join(googleCanonical, 'brain', convId), { recursive: true })
    await writeFile(join(realSlot, 'brain', convId, 'note.md'), 'slot-brain-v2')
    await writeFile(join(googleCanonical, 'brain', convId, 'note.md'), 'canon-brain-v1')

    const conflict = await exportAntigravitySlotsToCanonical({ slotRoots: [slotsRoot] })
    expect(conflict.ok).toBe(false)
    expect(conflict.exported).toBe(0)
    expect(conflict.items).toMatchObject([
      { conversationId: convId, status: 'conflict-canonical-exists', diffs: ['brain'] }
    ])
    // None of the temporary copy/fork files were selected.
    expect(conflict.items.some((item) => item.conversationId === tempConvId)).toBe(false)

    // Annotation-only difference (same DB + same brain) MUST also be detected as a conflict!
    await writeFile(join(googleCanonical, 'brain', convId, 'note.md'), 'slot-brain-v2')
    await mkdir(join(realSlot, 'annotations'), { recursive: true })
    await mkdir(join(googleCanonical, 'annotations'), { recursive: true })
    await writeFile(join(realSlot, 'annotations', `${convId}.pbtxt`), 'ann-slot-v2')
    await writeFile(join(googleCanonical, 'annotations', `${convId}.pbtxt`), 'ann-canon-v1')
    const annConflict = await exportAntigravitySlotsToCanonical({ slotRoots: [slotsRoot] })
    expect(annConflict.ok).toBe(false)
    expect(annConflict.items).toMatchObject([
      { conversationId: convId, status: 'conflict-canonical-exists', diffs: ['annotation'] }
    ])

    // Multi-slot conflict with differing content MUST refuse (never pick by SHM mtime) unless --prefer-slot is given!
    const duplicateSlot = join(slotsRoot, 'slot-dup-conflict')
    await writeSlotOrigin(duplicateSlot, googleCanonical, false)
    await createSqliteConversationDb(duplicateSlot, convId, ['turn-1', 'turn-2-from-dup'])
    await writeFile(join(duplicateSlot, 'conversations', `${convId}.db-shm`), 'newer-shm-noise')
    const multiConflict = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsRoot],
      conversationIds: [convId]
    })
    expect(multiConflict.ok).toBe(false)
    expect(multiConflict.items).toMatchObject([
      { conversationId: convId, status: 'conflict-multiple-slots' }
    ])
    const resolvedDry = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsRoot],
      conversationIds: [convId],
      preferSlotDir: duplicateSlot,
      force: true,
      dryRun: true
    })
    expect(resolvedDry.ok).toBe(true)
    expect(resolvedDry.items).toMatchObject([
      { conversationId: convId, slotDir: resolve(duplicateSlot), status: 'would-overwrite' }
    ])
    await rm(duplicateSlot, { recursive: true, force: true })

    // 2. Slot missing .orca-slot-origin.json is REFUSED without explicit --allow-missing-origin + --canonical-dir.
    const orphanSlot = join(slotsRoot, 'slot-no-origin')
    const orphanConv = 'f6a656b3-6007-4ca0-8b42-e3223c31ac7b'
    await createSqliteConversationDb(orphanSlot, orphanConv, ['orphan-turn'])
    const missingOriginResult = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsRoot],
      conversationIds: [orphanConv]
    })
    expect(missingOriginResult.ok).toBe(false)
    expect(missingOriginResult.items).toMatchObject([
      { conversationId: orphanConv, status: 'error-missing-origin' }
    ])

    // 3. Synthetic EACCES on slot root rejects (never returns 0 items + ok:true).
    const defaultFs = createDefaultFsOps()
    const eaccesFs = {
      ...defaultFs,
      readdir: async (targetPath, opts) => {
        if (resolve(targetPath) === resolve(slotsRoot)) {
          const err = new Error(`EACCES: permission denied, scandir '${targetPath}'`)
          err.code = 'EACCES'
          throw err
        }
        return defaultFs.readdir(targetPath, opts)
      }
    }
    await expect(
      exportAntigravitySlotsToCanonical({ slotRoots: [slotsRoot], fsOps: eaccesFs })
    ).rejects.toThrow(/EACCES/)

    // 4. Unaccounted explicit --id argument fails with non-zero CLI exit code (never exits 0 silently!).
    const missingIdExit = await main([
      '--slots-dir',
      slotsRoot,
      '--id',
      '99999999-6007-4ca0-8b42-e3223c31ac7b',
      '--dry-run'
    ])
    expect(missingIdExit).toBe(1)
  })

  it('parses CLI flags cleanly including --id, --allow-missing-origin, --override-origin, and --prefer-slot', () => {
    expect(
      parseExportCliArgs([
        '--slots-dir',
        '/tmp/slots',
        '--canonical-dir',
        '/tmp/canon',
        '--allow-missing-origin',
        '--override-origin',
        '--prefer-slot',
        '/tmp/slots/s1',
        '--id',
        'conv-1',
        '--conversation-id',
        'conv-2',
        '--dry-run',
        '--force',
        '--json'
      ])
    ).toMatchObject({
      slotRoots: ['/tmp/slots'],
      canonicalDir: '/tmp/canon',
      allowMissingOrigin: true,
      overrideOrigin: true,
      preferSlotDir: '/tmp/slots/s1',
      conversationIds: ['conv-1', 'conv-2'],
      dryRun: true,
      force: true,
      json: true
    })
  })
})
