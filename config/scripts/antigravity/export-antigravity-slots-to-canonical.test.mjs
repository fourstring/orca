import { spawnSync } from 'node:child_process'
import { lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  COPY_IN_PROGRESS_FILE,
  EXPORT_JOURNALS_DIR,
  RETIRED_HANDOFFS_DIR
} from './export-antigravity-slots-fingerprint.mjs'
import {
  createSqliteConversationDb,
  makeSlotExportFixture,
  readSqliteTurnsStrict as readSqliteTurns,
  sha256,
  writeSlotOrigin
} from './export-antigravity-slots-test-setup.mjs'
import {
  exportAntigravitySlotsToCanonical,
  main,
  parseExportCliArgs
} from './export-antigravity-slots-to-canonical.mjs'
import { DOWNGRADE_HANDOFFS_DIR, createDefaultFsOps } from './export-antigravity-slots-tx.mjs'

const dirs = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const makeFixture = (prefix) => makeSlotExportFixture(prefix, dirs)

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

  it('N01 (a): forward-recovers cleanly when retirement fails on annotation rename after publishing canonical', async () => {
    const { slotsRoot, googleCanonical } = await makeFixture('orca-agy-n01-a-')
    const convId = '11a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const slotDir = join(slotsRoot, 'slot-retire-fail')
    await writeSlotOrigin(slotDir, googleCanonical, false)

    await createSqliteConversationDb(googleCanonical, convId, ['prior-turn'])
    await mkdir(join(googleCanonical, 'annotations'), { recursive: true })
    await mkdir(join(googleCanonical, 'brain', convId), { recursive: true })
    await writeFile(join(googleCanonical, 'annotations', `${convId}.pbtxt`), 'prior-ann')
    await writeFile(join(googleCanonical, 'brain', convId, 'note.md'), 'prior-brain')

    await createSqliteConversationDb(slotDir, convId, ['prior-turn', 'h3-new-turn'])
    await mkdir(join(slotDir, 'annotations'), { recursive: true })
    await mkdir(join(slotDir, 'brain', convId), { recursive: true })
    const slotAnnPath = join(slotDir, 'annotations', `${convId}.pbtxt`)
    await writeFile(slotAnnPath, 'h3-ann')
    await writeFile(join(slotDir, 'brain', convId, 'note.md'), 'h3-brain')

    const defaultFs = createDefaultFsOps()
    let injected = false
    const failingFs = {
      ...defaultFs,
      rename: async (oldPath, newPath) => {
        if (!injected && resolve(oldPath) === resolve(slotAnnPath)) {
          injected = true
          const err = new Error('EIO: injected retirement annotation rename failure')
          err.code = 'EIO'
          throw err
        }
        return defaultFs.rename(oldPath, newPath)
      }
    }

    await expect(
      exportAntigravitySlotsToCanonical({ slotRoots: [slotsRoot], force: true, fsOps: failingFs })
    ).rejects.toThrow(/injected retirement annotation rename failure/)
    expect(injected).toBe(true)

    // Canonical MUST keep verified H3 publication; active DB was moved, journal stays pending.
    expect(readSqliteTurns(join(googleCanonical, 'conversations', `${convId}.db`))).toEqual([
      'prior-turn',
      'h3-new-turn'
    ])
    await expect(lstat(join(slotDir, 'conversations', `${convId}.db`))).rejects.toThrow()
    expect(await lstat(slotAnnPath)).toBeTruthy()
    expect((await readdir(join(googleCanonical, EXPORT_JOURNALS_DIR))).length).toBe(1)

    // Dry-run MUST refuse exit 0 while an unfinished retirement journal remains.
    const dryPending = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsRoot],
      dryRun: true
    })
    expect(dryPending.ok).toBe(false)
    expect(dryPending.items).toContainEqual(
      expect.objectContaining({ conversationId: convId, status: 'error-unfinished-journal' })
    )

    // Rerun recovers forward: finishes retiring remaining slot files, keeps H3 canonical + valid handoff, clears journal.
    const rerun = await exportAntigravitySlotsToCanonical({ slotRoots: [slotsRoot] })
    expect(rerun.ok).toBe(true)
    expect(rerun.recovered).toBe(1)
    expect(rerun.items).toMatchObject([
      { conversationId: convId, slotDir: resolve(slotDir), status: 'recovered-retirement' }
    ])
    expect(readSqliteTurns(join(googleCanonical, 'conversations', `${convId}.db`))).toEqual([
      'prior-turn',
      'h3-new-turn'
    ])
    expect(await readFile(join(googleCanonical, 'annotations', `${convId}.pbtxt`), 'utf8')).toBe(
      'h3-ann'
    )
    await expect(lstat(slotAnnPath)).rejects.toThrow()
    await expect(lstat(join(slotDir, 'brain', convId))).rejects.toThrow()
    expect((await readdir(join(googleCanonical, EXPORT_JOURNALS_DIR))).length).toBe(0)
    expect(await lstat(join(slotDir, DOWNGRADE_HANDOFFS_DIR, `${convId}.json`))).toBeTruthy()
  })

  it('N01 (b): real process crash right after retiring session 1 main DB recovers BOTH sessions on CLI rerun and never exits 0 on broken handoff', async () => {
    const { root, slotsRoot, googleCanonical } = await makeFixture('orca-agy-n01-b-')
    const conv1 = '21a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const conv2 = '22a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const slot1 = join(slotsRoot, 'slot-one')
    const slot2 = join(slotsRoot, 'slot-two')
    await writeSlotOrigin(slot1, googleCanonical, false)
    await writeSlotOrigin(slot2, googleCanonical, false)
    await createSqliteConversationDb(slot1, conv1, ['s1-turn-1', 's1-turn-2'])
    await createSqliteConversationDb(slot2, conv2, ['s2-turn-1', 's2-turn-2'])
    await mkdir(join(slot1, 'annotations'), { recursive: true })
    await writeFile(join(slot1, 'annotations', `${conv1}.pbtxt`), 's1-ann')

    // Spawn a real Node child that exits 72 immediately after session 1 retires its main DB.
    const crashDriver = join(root, 'crash-driver.mjs')
    const exportModUrl = pathToFileURL(
      resolve('config/scripts/antigravity/export-antigravity-slots-to-canonical.mjs')
    ).href
    const txModUrl = pathToFileURL(
      resolve('config/scripts/antigravity/export-antigravity-slots-tx.mjs')
    ).href
    await writeFile(
      crashDriver,
      [
        `import { resolve } from 'node:path'`,
        `import { exportAntigravitySlotsToCanonical } from ${JSON.stringify(exportModUrl)}`,
        `import { createDefaultFsOps } from ${JSON.stringify(txModUrl)}`,
        `const base = createDefaultFsOps()`,
        `const targetSrc = resolve(${JSON.stringify(join(slot1, 'conversations', `${conv1}.db`))})`,
        `const fsOps = { ...base, rename: async (a, b) => { await base.rename(a, b); if (resolve(a) === targetSrc && b.includes(${JSON.stringify(RETIRED_HANDOFFS_DIR)})) process.exit(72) } }`,
        `await exportAntigravitySlotsToCanonical({ slotRoots: [${JSON.stringify(slotsRoot)}], fsOps })`
      ].join('\n')
    )
    const crashed = spawnSync(process.execPath, [crashDriver], { encoding: 'utf8' })
    expect(crashed.status).toBe(72)
    await expect(lstat(join(slot1, 'conversations', `${conv1}.db`))).rejects.toThrow()
    expect(await lstat(join(slot1, 'annotations', `${conv1}.pbtxt`))).toBeTruthy()
    expect(await lstat(join(slot2, 'conversations', `${conv2}.db`))).toBeTruthy()

    // Official CLI rerun recovers session 1 AND exports session 2 cleanly!
    const exitCode = await main(['--slots-dir', slotsRoot])
    expect(exitCode).toBe(0)
    expect(readSqliteTurns(join(googleCanonical, 'conversations', `${conv1}.db`))).toEqual([
      's1-turn-1',
      's1-turn-2'
    ])
    expect(readSqliteTurns(join(googleCanonical, 'conversations', `${conv2}.db`))).toEqual([
      's2-turn-1',
      's2-turn-2'
    ])
    await expect(lstat(join(slot1, 'annotations', `${conv1}.pbtxt`))).rejects.toThrow()
    await expect(lstat(join(slot2, 'conversations', `${conv2}.db`))).rejects.toThrow()
    expect(await lstat(join(slot1, DOWNGRADE_HANDOFFS_DIR, `${conv1}.json`))).toBeTruthy()
    expect(await lstat(join(slot2, DOWNGRADE_HANDOFFS_DIR, `${conv2}.json`))).toBeTruthy()
    expect((await readdir(join(googleCanonical, EXPORT_JOURNALS_DIR))).length).toBe(0)

    // Defense-in-depth: if canonical DB is deleted while a handoff exists and no active DB exists, CLI MUST NOT exit 0.
    await rm(join(googleCanonical, 'conversations', `${conv1}.db`))
    expect(await main(['--slots-dir', slotsRoot])).toBe(1)
  })

  it('#14: verifies SQLite, writes handoffs, and retires ALL identical duplicate slots even when canonical already matches', async () => {
    const { slotsRoot, googleCanonical } = await makeFixture('orca-agy-14-ident-')
    const convId = '31a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const slotA = join(slotsRoot, 'slot-ident-a')
    const slotB = join(slotsRoot, 'slot-ident-b')
    await writeSlotOrigin(slotA, googleCanonical, false)
    await writeSlotOrigin(slotB, googleCanonical, false)
    await createSqliteConversationDb(googleCanonical, convId, ['same-turn-1'])
    const dbBytes = await readFile(join(googleCanonical, 'conversations', `${convId}.db`))
    await mkdir(join(slotA, 'conversations'), { recursive: true })
    await mkdir(join(slotB, 'conversations'), { recursive: true })
    await writeFile(join(slotA, 'conversations', `${convId}.db`), dbBytes)
    await writeFile(join(slotB, 'conversations', `${convId}.db`), dbBytes)

    const dry = await exportAntigravitySlotsToCanonical({ slotRoots: [slotsRoot], dryRun: true })
    expect(dry.ok).toBe(true)
    expect(dry.handedOffIdentical).toBe(1)
    expect(dry.items).toMatchObject([
      {
        conversationId: convId,
        status: 'would-handoff-identical',
        retiredSlotDirs: [resolve(slotA), resolve(slotB)]
      }
    ])

    const actual = await exportAntigravitySlotsToCanonical({ slotRoots: [slotsRoot], force: true })
    expect(actual.ok).toBe(true)
    expect(actual.handedOffIdentical).toBe(1)
    expect(actual.items).toMatchObject([
      {
        conversationId: convId,
        status: 'handed-off-identical',
        retiredSlotDirs: [resolve(slotA), resolve(slotB)]
      }
    ])
    await expect(lstat(join(slotA, 'conversations', `${convId}.db`))).rejects.toThrow()
    await expect(lstat(join(slotB, 'conversations', `${convId}.db`))).rejects.toThrow()
    expect(await lstat(join(slotA, DOWNGRADE_HANDOFFS_DIR, `${convId}.json`))).toBeTruthy()
    expect(await lstat(join(slotB, DOWNGRADE_HANDOFFS_DIR, `${convId}.json`))).toBeTruthy()
    expect(readSqliteTurns(join(googleCanonical, 'conversations', `${convId}.db`))).toEqual([
      'same-turn-1'
    ])

    // Identical corrupt non-SQLite DBs MUST still fail PRAGMA quick_check and NOT retire or write handoff!
    const corruptId = '32a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const corruptSlot = join(slotsRoot, 'slot-ident-corrupt')
    await writeSlotOrigin(corruptSlot, googleCanonical, false)
    await mkdir(join(corruptSlot, 'conversations'), { recursive: true })
    await writeFile(join(corruptSlot, 'conversations', `${corruptId}.db`), 'corrupt-identical')
    await writeFile(join(googleCanonical, 'conversations', `${corruptId}.db`), 'corrupt-identical')
    await expect(
      exportAntigravitySlotsToCanonical({ slotRoots: [slotsRoot], conversationIds: [corruptId] })
    ).rejects.toThrow()
    expect(await lstat(join(corruptSlot, 'conversations', `${corruptId}.db`))).toBeTruthy()
    await expect(
      lstat(join(corruptSlot, DOWNGRADE_HANDOFFS_DIR, `${corruptId}.json`))
    ).rejects.toThrow()
  })

  it('N02: blocks parent AND child DBs identically in dry-run and execute for unfinished fork slots without blocking other healthy slots', async () => {
    const { slotsRoot, googleCanonical } = await makeFixture('orca-agy-n02-fork-')
    const parentId = '41a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const childId = '42a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const healthyId = '43a656b3-6007-4ca0-8b42-e3223c31ac7b'

    const interruptedSlot = join(slotsRoot, 'slot-fork-interrupted')
    await writeSlotOrigin(interruptedSlot, googleCanonical, false)
    await writeFile(
      join(interruptedSlot, COPY_IN_PROGRESS_FILE),
      JSON.stringify({
        version: 1,
        sourceConversationId: parentId,
        startedAt: '2026-12-20T00:00:00.000Z'
      })
    )
    await createSqliteConversationDb(interruptedSlot, parentId, ['parent-turn'])
    await createSqliteConversationDb(interruptedSlot, childId, ['parent-turn', 'unfinalized-child'])

    // Brand-new healthy single conversation (empty committedConversationIds) in another slot MUST still export!
    const healthySlot = join(slotsRoot, 'slot-brand-new-healthy')
    await writeSlotOrigin(healthySlot, googleCanonical, false, { committedConversationIds: [] })
    await createSqliteConversationDb(healthySlot, healthyId, ['brand-new-turn'])

    const dry = await exportAntigravitySlotsToCanonical({ slotRoots: [slotsRoot], dryRun: true })
    expect(dry.ok).toBe(false)
    expect(dry.exported).toBe(1)
    expect(dry.items).toContainEqual(
      expect.objectContaining({
        conversationId: parentId,
        status: 'blocked-copy-in-progress',
        copySourceConversationId: parentId
      })
    )
    expect(dry.items).toContainEqual(
      expect.objectContaining({
        conversationId: childId,
        status: 'blocked-copy-in-progress',
        copySourceConversationId: parentId
      })
    )
    expect(dry.items).toContainEqual(
      expect.objectContaining({ conversationId: healthyId, status: 'would-export' })
    )

    const actual = await exportAntigravitySlotsToCanonical({ slotRoots: [slotsRoot] })
    expect(actual.ok).toBe(false)
    expect(actual.exported).toBe(1)
    expect(actual.items).toContainEqual(
      expect.objectContaining({
        conversationId: parentId,
        status: 'blocked-copy-in-progress',
        copySourceConversationId: parentId
      })
    )
    expect(actual.items).toContainEqual(
      expect.objectContaining({
        conversationId: childId,
        status: 'blocked-copy-in-progress',
        copySourceConversationId: parentId
      })
    )
    expect(actual.items).toContainEqual(
      expect.objectContaining({ conversationId: healthyId, status: 'exported' })
    )
    await expect(lstat(join(googleCanonical, 'conversations', `${childId}.db`))).rejects.toThrow()
    expect(readSqliteTurns(join(googleCanonical, 'conversations', `${healthyId}.db`))).toEqual([
      'brand-new-turn'
    ])
  })
})
