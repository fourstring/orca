import { spawnSync } from 'node:child_process'
import type * as FsPromises from 'node:fs/promises'
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

const fsFaults = vi.hoisted(() => ({
  failRmPaths: new Map<string, string>(),
  failRenameTargets: new Set<string>()
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  const mockedRm: typeof actual.rm = async (targetPath, options) => {
    const code = fsFaults.failRmPaths.get(resolve(String(targetPath)))
    if (code) {
      const err = new Error(`${code}: injected rm failure for '${String(targetPath)}'`)
      Object.assign(err, { code })
      throw err
    }
    return actual.rm(targetPath, options)
  }
  const mockedRename: typeof actual.rename = async (oldPath, newPath) => {
    if (fsFaults.failRenameTargets.has(resolve(String(newPath)))) {
      const err = new Error(`EACCES: injected rename failure for '${String(newPath)}'`)
      Object.assign(err, { code: 'EACCES' })
      throw err
    }
    return actual.rename(oldPath, newPath)
  }
  return {
    ...actual,
    default: { ...actual, rm: mockedRm, rename: mockedRename },
    rm: mockedRm,
    rename: mockedRename
  }
})

import Database from '../sqlite/sync-database'
import { stageAntigravitySessionMigration } from './antigravity-session-migration'
import { PRE_SLOT_MIGRATION_BACKUP_DIR } from './antigravity-session-migration-archive'
import {
  antigravityCanonicalAppDataDir,
  prepareAntigravitySessionStore
} from './antigravity-session-store'
import { prepareAntigravityCopySlot } from './antigravity-session-store-hooks'
import { antigravityDowngradeHandoffPath } from './antigravity-slot-handoff-manifest'
import { antigravityCopyInProgressPath } from './antigravity-slot-origin-manifest'
import { exportAntigravitySlotsToCanonical } from '../../../config/scripts/antigravity/export-antigravity-slots-to-canonical.mjs'

const dirs: string[] = []
afterEach(async () => {
  fsFaults.failRmPaths.clear()
  fsFaults.failRenameTargets.clear()
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function makeRoot(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(root)
  const [dataDir, userHome] = [join(root, 'orca-data'), join(root, 'home')]
  const geminiDir = join(userHome, '.gemini')
  return {
    root,
    dataDir,
    userHome,
    geminiDir,
    canonical: antigravityCanonicalAppDataDir(geminiDir, false)
  }
}

function writeTurns(dbPath: string, turns: readonly string[]) {
  const db = new Database(dbPath)
  try {
    db.exec('CREATE TABLE IF NOT EXISTS turns (seq INTEGER PRIMARY KEY, body TEXT NOT NULL)')
    const insert = db.prepare('INSERT OR REPLACE INTO turns (seq, body) VALUES (?, ?)')
    turns.forEach((body, idx) => insert.run(idx + 1, body))
  } finally {
    db.close()
  }
}

function readTurns(dbPath: string): string[] {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true })
  try {
    return db
      .prepare('SELECT body FROM turns ORDER BY seq')
      .all()
      .map((row) => String(row.body))
  } finally {
    db.close()
  }
}

describe('antigravity Round 4 handoff group, delayed N01 recovery, and fork finalize safety (#14, N01)', () => {
  it('N01 end-to-end: prepareAntigravitySessionStore -> crash before handoff rename -> reopen 0.7.0 & append H4-later -> no-force CLI fails closed preserving H4-later', async () => {
    const { root, dataDir, userHome, geminiDir, canonical } = await makeRoot('orca-agy-r4-e2e-n01-')
    const convId = '91a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const base = {
      dataDirectory: dataDir,
      sessionId: 'chat-n01-e2e',
      geminiDir,
      canonicalAppDataDir: canonical,
      isOrcaOwnedHome: false,
      userHome,
      isGoogleLogin: true,
      clearOverrideAuthState: false,
      resumeNativeId: convId
    }

    // 1. Prepare real 0.7.0 slot and populate SQLite with H4.
    const prep1 = await prepareAntigravitySessionStore(base)
    writeTurns(join(prep1.slotDir, 'conversations', `${convId}.db`), ['H4'])

    // 2. Crash CLI child right before writing alpha.json handoff manifest.
    const handoffPath = antigravityDowngradeHandoffPath(prep1.slotDir, convId)
    const driverPath = join(root, 'crash-n01-e2e.mjs')
    const exportModUrl = pathToFileURL(
      resolve('config/scripts/antigravity/export-antigravity-slots-to-canonical.mjs')
    ).href
    const txModUrl = pathToFileURL(
      resolve('config/scripts/antigravity/export-antigravity-slots-tx.mjs')
    ).href
    await writeFile(
      driverPath,
      [
        `import { resolve } from 'node:path'`,
        `import { exportAntigravitySlotsToCanonical } from ${JSON.stringify(exportModUrl)}`,
        `import { createDefaultFsOps } from ${JSON.stringify(txModUrl)}`,
        `const base = createDefaultFsOps()`,
        `const target = resolve(${JSON.stringify(handoffPath)})`,
        `const fsOps = { ...base, rename: async (a, b) => { if (resolve(b) === target) process.exit(71); return base.rename(a, b) } }`,
        `await exportAntigravitySlotsToCanonical({ slotRoots: [${JSON.stringify(join(dataDir, 'agy-sessions'))}], fsOps })`
      ].join('\n')
    )
    const crashed = spawnSync(process.execPath, [driverPath], { encoding: 'utf8' })
    expect(crashed.status).toBe(71)

    // 3. User postpones downgrade, re-opens 0.7.0 via real prepareAntigravitySessionStore, and appends H4-later.
    const prep2 = await prepareAntigravitySessionStore(base)
    expect(prep2.commitMigration).toBeUndefined()
    writeTurns(join(prep2.slotDir, 'conversations', `${convId}.db`), ['H4', 'H4-later'])
    expect(readTurns(join(prep2.slotDir, 'conversations', `${convId}.db`))).toEqual([
      'H4',
      'H4-later'
    ])

    // 4. Exact same no-force CLI command MUST fail closed and preserve [H4, H4-later] in active slot!
    const rerun = await exportAntigravitySlotsToCanonical({
      slotRoots: [join(dataDir, 'agy-sessions')]
    })
    expect(rerun.ok).toBe(false)
    expect(rerun.recovered).toBe(0)
    expect(rerun.items).toContainEqual(
      expect.objectContaining({ conversationId: convId, status: 'error-recovery-source-changed' })
    )
    expect(readTurns(join(prep2.slotDir, 'conversations', `${convId}.db`))).toEqual([
      'H4',
      'H4-later'
    ])
    expect(readTurns(join(canonical, 'conversations', `${convId}.db`))).toEqual(['H4'])
  })

  it('#14 Part A: grouped duplicate same-origin slot handoffs are consumed together on re-upgrade so next --dry-run exits 0, while standalone missing canonical still fails closed', async () => {
    const { dataDir, userHome, geminiDir, canonical } = await makeRoot('orca-agy-r4-14-group-')
    const convId = '92a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const slotsRoot = join(dataDir, 'agy-sessions')

    const parentBase = {
      dataDirectory: dataDir,
      sessionId: 'chat-parent-group',
      geminiDir,
      canonicalAppDataDir: canonical,
      isOrcaOwnedHome: false,
      userHome,
      isGoogleLogin: true,
      clearOverrideAuthState: false,
      resumeNativeId: convId
    }
    const dupBase = { ...parentBase, sessionId: 'chat-dup-group' }

    const prepParent = await prepareAntigravitySessionStore(parentBase)
    const prepDup = await prepareAntigravitySessionStore(dupBase)
    writeTurns(join(prepParent.slotDir, 'conversations', `${convId}.db`), ['H4'])
    const dbBytes = await readFile(join(prepParent.slotDir, 'conversations', `${convId}.db`))
    await writeFile(join(prepDup.slotDir, 'conversations', `${convId}.db`), dbBytes)

    // Export retires BOTH identical same-origin slots with shared handoffGroupId & relatedSlotDirs.
    const exported = await exportAntigravitySlotsToCanonical({ slotRoots: [slotsRoot] })
    expect(exported.ok).toBe(true)
    expect(exported.exported).toBe(1)
    const parentHandoff = JSON.parse(
      await readFile(antigravityDowngradeHandoffPath(prepParent.slotDir, convId), 'utf8')
    )
    const dupHandoff = JSON.parse(
      await readFile(antigravityDowngradeHandoffPath(prepDup.slotDir, convId), 'utf8')
    )
    expect(parentHandoff.handoffGroupId).toBeTruthy()
    expect(dupHandoff.handoffGroupId).toBe(parentHandoff.handoffGroupId)
    expect(parentHandoff.relatedSlotDirs).toHaveLength(2)

    // 0.6.0 appends C2 in canonical.
    writeTurns(join(canonical, 'conversations', `${convId}.db`), ['H4', 'C2'])

    // If marking the sibling handoff fails with EACCES, commit MUST fail closed and preserve canonical!
    const dupHandoffPath = antigravityDowngradeHandoffPath(prepDup.slotDir, convId)
    const reupBlocked = await prepareAntigravitySessionStore(parentBase)
    expect(reupBlocked.commitMigration).toBeDefined()
    fsFaults.failRenameTargets.add(resolve(dupHandoffPath))
    try {
      await expect(reupBlocked.commitMigration!()).rejects.toThrow(/EACCES/)
      expect(await lstat(join(canonical, 'conversations', `${convId}.db`))).toBeTruthy()
      expect(await lstat(antigravityDowngradeHandoffPath(prepParent.slotDir, convId))).toBeTruthy()
    } finally {
      fsFaults.failRenameTargets.clear()
    }

    // Retry re-upgrade succeeds cleanly, promoting C2 and marking sibling handoff `superseded-by-sibling`.
    const reup = await prepareAntigravitySessionStore(parentBase)
    expect(reup.commitMigration).toBeDefined()
    await reup.commitMigration!()
    expect(readTurns(join(prepParent.slotDir, 'conversations', `${convId}.db`))).toEqual([
      'H4',
      'C2'
    ])
    await expect(lstat(join(canonical, 'conversations', `${convId}.db`))).rejects.toMatchObject({
      code: 'ENOENT'
    })
    const updatedDupHandoff = JSON.parse(await readFile(dupHandoffPath, 'utf8'))
    expect(updatedDupHandoff).toMatchObject({
      state: 'superseded-by-sibling',
      handoffGroupId: parentHandoff.handoffGroupId,
      consumedBySlotDir: resolve(prepParent.slotDir)
    })

    // Next --dry-run MUST exit cleanly (ok: true) with would-export and ZERO error-inconsistent-handoff!
    const nextDry = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsRoot],
      dryRun: true
    })
    expect(nextDry.ok).toBe(true)
    expect(nextDry.errors).toEqual([])
    expect(nextDry.items).toEqual([
      expect.objectContaining({
        conversationId: convId,
        slotDir: resolve(prepParent.slotDir),
        status: 'would-export'
      })
    ])

    // Attempting to stage the already-superseded sibling slot returns undefined instead of misreporting missing canonical.
    expect(
      await stageAntigravitySessionMigration(
        canonical,
        prepDup.slotDir,
        convId,
        true,
        process.platform
      )
    ).toBeUndefined()

    // Standalone unconsumed handoff whose canonical DB vanishes MUST still fail closed!
    const soloId = '93a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const soloPrep = await prepareAntigravitySessionStore({
      ...parentBase,
      sessionId: 'chat-solo-missing',
      resumeNativeId: soloId
    })
    writeTurns(join(soloPrep.slotDir, 'conversations', `${soloId}.db`), ['solo-1'])
    expect(
      (
        await exportAntigravitySlotsToCanonical({
          slotRoots: [slotsRoot],
          conversationIds: [soloId]
        })
      ).ok
    ).toBe(true)
    await rm(join(canonical, 'conversations', `${soloId}.db`))
    const soloDry = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsRoot],
      conversationIds: [soloId],
      dryRun: true
    })
    expect(soloDry.ok).toBe(false)
    expect(soloDry.items).toContainEqual(
      expect.objectContaining({ conversationId: soloId, status: 'error-inconsistent-handoff' })
    )
    await expect(
      stageAntigravitySessionMigration(canonical, soloPrep.slotDir, soloId, true, process.platform)
    ).rejects.toThrow(/canonical DB missing/i)
  })

  it('#14 Part B: fork finalize parent DB removal EPERM rejects and keeps .orca-copy-in-progress.json intact (even across cleanup)', async () => {
    const { dataDir, userHome, geminiDir, canonical } = await makeRoot('orca-agy-r4-14-fork-')
    const parentId = '94a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const childId = '95a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const slotsRoot = join(dataDir, 'agy-sessions')

    const parentPrep = await prepareAntigravitySessionStore({
      dataDirectory: dataDir,
      sessionId: 'chat-fork-parent',
      geminiDir,
      canonicalAppDataDir: canonical,
      isOrcaOwnedHome: false,
      userHome,
      isGoogleLogin: true,
      clearOverrideAuthState: false,
      resumeNativeId: parentId
    })
    writeTurns(join(parentPrep.slotDir, 'conversations', `${parentId}.db`), ['H4'])

    const forkSlot = await prepareAntigravityCopySlot({
      dataDirectory: dataDir,
      sourceSessionId: 'chat-fork-parent',
      targetSessionId: 'chat-fork-child',
      providerSessionId: parentId,
      geminiDir,
      isOrcaOwnedHome: false,
      userHome,
      isGoogleLogin: true,
      clearOverrideAuthState: false
    })
    writeTurns(join(forkSlot.slotDir, 'conversations', `${childId}.db`), ['H4', 'child-turn'])
    const stagedParentDb = join(forkSlot.slotDir, 'conversations', `${parentId}.db`)
    const markerPath = antigravityCopyInProgressPath(forkSlot.slotDir)
    expect(await lstat(markerPath)).toBeTruthy()

    // Inject EPERM on removing the staged parent DB during finalize.
    fsFaults.failRmPaths.set(resolve(stagedParentDb), 'EPERM')
    try {
      await expect(forkSlot.finalize(childId)).rejects.toThrow(/EPERM/)
      expect(await lstat(markerPath)).toBeTruthy()
      expect(await lstat(stagedParentDb)).toBeTruthy()

      // Even if caller's finally block runs cleanup() while EPERM persists, marker MUST stay intact!
      await forkSlot.cleanup().catch(() => undefined)
      expect(await lstat(markerPath)).toBeTruthy()
      expect(await lstat(stagedParentDb)).toBeTruthy()

      // Exporter MUST block the uncleaned fork slot instead of silently exporting duplicate parent DB!
      const dry = await exportAntigravitySlotsToCanonical({
        slotRoots: [slotsRoot],
        dryRun: true
      })
      expect(dry.ok).toBe(false)
      expect(dry.items).toContainEqual(
        expect.objectContaining({
          conversationId: parentId,
          slotDir: resolve(forkSlot.slotDir),
          status: 'blocked-copy-in-progress'
        })
      )
      expect(dry.items).toContainEqual(
        expect.objectContaining({
          conversationId: childId,
          slotDir: resolve(forkSlot.slotDir),
          status: 'blocked-copy-in-progress'
        })
      )
    } finally {
      fsFaults.failRmPaths.clear()
    }

    // Once EPERM clears, finalize succeeds cleanly, removes staged parent DB and marker.
    await forkSlot.finalize(childId)
    await expect(lstat(stagedParentDb)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(lstat(markerPath)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(readTurns(join(forkSlot.slotDir, 'conversations', `${childId}.db`))).toEqual([
      'H4',
      'child-turn'
    ])
  })

  it('R5 symmetric child-brain ownership: parent-only re-upgrade leaves independent canonical beta DB + brain intact so next --dry-run exits 0', async () => {
    const { dataDir, userHome, geminiDir, canonical } = await makeRoot('orca-agy-r5-child-own-')
    const parentId = '96a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const childId = '97a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const slotsRoot = join(dataDir, 'agy-sessions')

    const base = {
      dataDirectory: dataDir,
      sessionId: 'chat-shared-parent-child',
      geminiDir,
      canonicalAppDataDir: canonical,
      isOrcaOwnedHome: false,
      userHome,
      isGoogleLogin: true,
      clearOverrideAuthState: false,
      resumeNativeId: parentId
    }

    // Seed one slot containing parent alpha.db, independent child beta.db, subagent link, and both brain dirs.
    const prep = await prepareAntigravitySessionStore(base)
    writeTurns(join(prep.slotDir, 'conversations', `${parentId}.db`), ['H4'])
    writeTurns(join(prep.slotDir, 'conversations', `${childId}.db`), ['B1'])
    await mkdir(join(prep.slotDir, 'brain', parentId, '.system_generated', 'subagents'), {
      recursive: true
    })
    await mkdir(join(prep.slotDir, 'brain', childId), { recursive: true })
    await writeFile(
      join(prep.slotDir, 'brain', parentId, '.system_generated', 'subagents', `${childId}.json`),
      '{}'
    )
    await writeFile(join(prep.slotDir, 'brain', parentId, 'root.md'), 'parent-v1')
    await writeFile(join(prep.slotDir, 'brain', childId, 'sub.md'), 'independent-child-brain')

    // Export both conversations to canonical.
    const exported = await exportAntigravitySlotsToCanonical({ slotRoots: [slotsRoot] })
    expect(exported.ok).toBe(true)
    expect(exported.exported).toBe(2)
    expect(await readFile(join(canonical, 'brain', childId, 'sub.md'), 'utf8')).toBe(
      'independent-child-brain'
    )

    // 0.6.0 appends C2 to canonical parent only; beta stays untouched in canonical.
    writeTurns(join(canonical, 'conversations', `${parentId}.db`), ['H4', 'C2'])

    // Stage parent-only re-upgrade (even retrying once after an interrupted stage before commit!).
    const stagedFirst = await stageAntigravitySessionMigration(
      canonical,
      prep.slotDir,
      parentId,
      true,
      process.platform
    )
    expect(stagedFirst).toBeDefined()
    const reupParent = await prepareAntigravitySessionStore(base)
    expect(reupParent.commitMigration).toBeDefined()
    await reupParent.commitMigration!()

    // Parent has [H4, C2]; independent child's DB and brain remain intact in canonical and NOT copied/archived under parent!
    expect(readTurns(join(prep.slotDir, 'conversations', `${parentId}.db`))).toEqual(['H4', 'C2'])
    expect(readTurns(join(canonical, 'conversations', `${childId}.db`))).toEqual(['B1'])
    expect(await readFile(join(canonical, 'brain', childId, 'sub.md'), 'utf8')).toBe(
      'independent-child-brain'
    )
    await expect(lstat(join(prep.slotDir, 'brain', childId))).rejects.toMatchObject({
      code: 'ENOENT'
    })
    await expect(
      lstat(join(canonical, PRE_SLOT_MIGRATION_BACKUP_DIR, parentId, 'brain', childId))
    ).rejects.toMatchObject({ code: 'ENOENT' })

    // Subsequent full --dry-run MUST exit cleanly (ok: true) with alpha:would-export and ZERO error-inconsistent-handoff!
    const nextDry = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsRoot],
      dryRun: true
    })
    expect(nextDry.ok).toBe(true)
    expect(nextDry.errors).toEqual([])
    expect(nextDry.items).toEqual([
      expect.objectContaining({
        conversationId: parentId,
        slotDir: resolve(prep.slotDir),
        status: 'would-export'
      })
    ])

    // Subsequent --id beta recognition also passes cleanly!
    const betaDry = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsRoot],
      conversationIds: [childId],
      dryRun: true
    })
    expect(betaDry.ok).toBe(true)
    expect(betaDry.alreadyHandedOff).toBe(1)
  })
})
