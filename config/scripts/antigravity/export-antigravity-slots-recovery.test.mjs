import { spawnSync } from 'node:child_process'
import { lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  EXPORT_JOURNALS_DIR,
  RETIRED_HANDOFFS_DIR
} from './export-antigravity-slots-fingerprint.mjs'
import {
  createSqliteConversationDb,
  makeSlotExportFixture,
  readSqliteTurnsStrict as readSqliteTurns,
  writeSlotOrigin
} from './export-antigravity-slots-test-setup.mjs'
import {
  exportAntigravitySlotsToCanonical,
  main
} from './export-antigravity-slots-to-canonical.mjs'
import { DOWNGRADE_HANDOFFS_DIR, createDefaultFsOps } from './export-antigravity-slots-tx.mjs'

const dirs = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const makeFixture = (prefix) => makeSlotExportFixture(prefix, dirs)

function spawnCrashBeforeHandoffRename({ driverPath, slotRoots, handoffPath, preferSlotDir }) {
  const exportModUrl = pathToFileURL(
    resolve('config/scripts/antigravity/export-antigravity-slots-to-canonical.mjs')
  ).href
  const txModUrl = pathToFileURL(
    resolve('config/scripts/antigravity/export-antigravity-slots-tx.mjs')
  ).href
  const code = [
    `import { resolve } from 'node:path'`,
    `import { exportAntigravitySlotsToCanonical } from ${JSON.stringify(exportModUrl)}`,
    `import { createDefaultFsOps } from ${JSON.stringify(txModUrl)}`,
    `const base = createDefaultFsOps()`,
    `const target = resolve(${JSON.stringify(handoffPath)})`,
    `const fsOps = {`,
    `  ...base,`,
    `  rename: async (a, b) => {`,
    `    if (resolve(b) === target) process.exit(71)`,
    `    return base.rename(a, b)`,
    `  }`,
    `}`,
    `await exportAntigravitySlotsToCanonical({`,
    `  slotRoots: ${JSON.stringify(slotRoots)},`,
    ...(preferSlotDir ? [`  preferSlotDir: ${JSON.stringify(preferSlotDir)},`] : []),
    `  fsOps`,
    `})`
  ].join('\n')
  return writeFile(driverPath, code).then(() =>
    spawnSync(process.execPath, [driverPath], { encoding: 'utf8' })
  )
}

describe('export-antigravity-slots Round 4 recovery, scope & batch invariants (N01, R41, R42)', () => {
  it('N01: refuses silent retirement on delayed no-force recovery when active slot advanced after crash (dry-run & execute), allowing explicit --force overwrite', async () => {
    const { root, slotsRoot, googleCanonical } = await makeFixture('orca-agy-r4-n01-')
    const convId = '51a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const slotDir = join(slotsRoot, 'slot-alpha')
    await writeSlotOrigin(slotDir, googleCanonical, false)
    await createSqliteConversationDb(slotDir, convId, ['H4'])
    await mkdir(join(slotDir, 'annotations'), { recursive: true })
    await writeFile(join(slotDir, 'annotations', `${convId}.pbtxt`), 'ann-h4')

    const handoffPath = join(slotDir, DOWNGRADE_HANDOFFS_DIR, `${convId}.json`)
    const crashed = await spawnCrashBeforeHandoffRename({
      driverPath: join(root, 'crash-before-handoff.mjs'),
      slotRoots: [slotsRoot],
      handoffPath
    })
    expect(crashed.status).toBe(71)
    expect(readSqliteTurns(join(googleCanonical, 'conversations', `${convId}.db`))).toEqual(['H4'])
    await expect(lstat(handoffPath)).rejects.toThrow()
    expect(await lstat(join(slotDir, 'conversations', `${convId}.db`))).toBeTruthy()
    expect((await readdir(join(googleCanonical, EXPORT_JOURNALS_DIR))).length).toBe(1)

    // User postpones downgrade, continues using 0.7.0, and appends H4-later in the active slot.
    await createSqliteConversationDb(slotDir, convId, ['H4', 'H4-later'])

    // Both --dry-run and real no-force rerun MUST refuse to retire the newer active slot!
    const dryRes = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsRoot],
      dryRun: true
    })
    expect(dryRes.ok).toBe(false)
    expect(dryRes.recovered).toBe(0)
    expect(dryRes.items).toContainEqual(
      expect.objectContaining({
        conversationId: convId,
        status: 'error-recovery-source-changed'
      })
    )
    expect(readSqliteTurns(join(slotDir, 'conversations', `${convId}.db`))).toEqual([
      'H4',
      'H4-later'
    ])
    expect(readSqliteTurns(join(googleCanonical, 'conversations', `${convId}.db`))).toEqual(['H4'])

    const noForceRes = await exportAntigravitySlotsToCanonical({ slotRoots: [slotsRoot] })
    expect(noForceRes.ok).toBe(false)
    expect(noForceRes.recovered).toBe(0)
    expect(noForceRes.items).toContainEqual(
      expect.objectContaining({
        conversationId: convId,
        status: 'error-recovery-source-changed'
      })
    )
    expect(readSqliteTurns(join(slotDir, 'conversations', `${convId}.db`))).toEqual([
      'H4',
      'H4-later'
    ])
    expect(readSqliteTurns(join(googleCanonical, 'conversations', `${convId}.db`))).toEqual(['H4'])
    await expect(lstat(handoffPath)).rejects.toThrow()
    expect((await readdir(join(googleCanonical, EXPORT_JOURNALS_DIR))).length).toBe(1)

    // Explicit --force --dry-run previews overwriting canonical with H4-later cleanly.
    const forceDry = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsRoot],
      force: true,
      dryRun: true
    })
    expect(forceDry.ok).toBe(true)
    expect(forceDry.overwritten).toBe(1)
    expect(forceDry.items).toContainEqual(
      expect.objectContaining({ conversationId: convId, status: 'would-overwrite' })
    )

    // Explicit --force overwrites canonical with [H4, H4-later] and clears superseded journal.
    const forceActual = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsRoot],
      force: true
    })
    expect(forceActual.ok).toBe(true)
    expect(forceActual.overwritten).toBe(1)
    expect(readSqliteTurns(join(googleCanonical, 'conversations', `${convId}.db`))).toEqual([
      'H4',
      'H4-later'
    ])
    await expect(lstat(join(slotDir, 'conversations', `${convId}.db`))).rejects.toThrow()
    expect(await lstat(handoffPath)).toBeTruthy()
    expect((await readdir(join(googleCanonical, EXPORT_JOURNALS_DIR))).length).toBe(0)
  })

  it('N01: checks superseded --prefer-slot source manifests AND refuses --force supersede once partial retirement has archived files', async () => {
    const { root, slotsRoot, googleCanonical } = await makeFixture('orca-agy-r4-n01-sup-')
    const convId = '52a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const slotWin = join(slotsRoot, 'slot-win')
    const slotLose = join(slotsRoot, 'slot-lose')
    await writeSlotOrigin(slotWin, googleCanonical, false)
    await writeSlotOrigin(slotLose, googleCanonical, false)
    await createSqliteConversationDb(slotWin, convId, ['win-1', 'win-2'])
    await createSqliteConversationDb(slotLose, convId, ['lose-1'])

    const crashed = await spawnCrashBeforeHandoffRename({
      driverPath: join(root, 'crash-prefer.mjs'),
      slotRoots: [slotsRoot],
      handoffPath: join(slotWin, DOWNGRADE_HANDOFFS_DIR, `${convId}.json`),
      preferSlotDir: slotWin
    })
    expect(crashed.status).toBe(71)

    // Mutate ONLY the superseded slot after crash -> recovery MUST detect it and refuse to retire either slot!
    await createSqliteConversationDb(slotLose, convId, ['lose-1', 'lose-new-turn'])
    const blocked = await exportAntigravitySlotsToCanonical({ slotRoots: [slotsRoot] })
    expect(blocked.ok).toBe(false)
    expect(blocked.items).toContainEqual(
      expect.objectContaining({ conversationId: convId, status: 'error-recovery-source-changed' })
    )
    expect(readSqliteTurns(join(slotWin, 'conversations', `${convId}.db`))).toEqual([
      'win-1',
      'win-2'
    ])
    expect(readSqliteTurns(join(slotLose, 'conversations', `${convId}.db`))).toEqual([
      'lose-1',
      'lose-new-turn'
    ])

    // Partial retirement case: main DB already retired, annotation mutated -> even --force MUST refuse!
    const convPartial = '53a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const partialSlot = join(slotsRoot, 'slot-partial')
    await writeSlotOrigin(partialSlot, googleCanonical, false)
    await createSqliteConversationDb(partialSlot, convPartial, ['p1'])
    await mkdir(join(partialSlot, 'annotations'), { recursive: true })
    const annPath = join(partialSlot, 'annotations', `${convPartial}.pbtxt`)
    await writeFile(annPath, 'ann-v1')

    const baseFs = createDefaultFsOps()
    let failAnnOnce = false
    const partialFailFs = {
      ...baseFs,
      rename: async (src, dst) => {
        if (!failAnnOnce && resolve(src) === resolve(annPath)) {
          failAnnOnce = true
          const err = new Error('EPERM: ann rename failed')
          err.code = 'EPERM'
          throw err
        }
        return baseFs.rename(src, dst)
      }
    }
    await expect(
      exportAntigravitySlotsToCanonical({
        slotRoots: [slotsRoot],
        conversationIds: [convPartial],
        fsOps: partialFailFs
      })
    ).rejects.toThrow(/EPERM/)
    // Mutate remaining active annotation after main DB was already archived.
    await writeFile(annPath, 'ann-v2-after-crash')
    const partialForce = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsRoot],
      conversationIds: [convPartial],
      force: true
    })
    expect(partialForce.ok).toBe(false)
    expect(partialForce.items).toContainEqual(
      expect.objectContaining({
        conversationId: convPartial,
        status: 'error-recovery-source-changed'
      })
    )
    expect(await readFile(annPath, 'utf8')).toBe('ann-v2-after-crash')
  })

  it('R41: never mutates out-of-scope data roots, out-of-scope --id, or multi-root transactions when sharing a Google home', async () => {
    const { root } = await makeFixture('orca-agy-r4-r41-')
    const dataDirA = join(root, 'user-data-a')
    const dataDirB = join(root, 'user-data-b')
    const sharedGemini = join(root, 'shared-gemini')
    const sharedCanonical = join(sharedGemini, 'antigravity-cli')
    const slotsA = join(dataDirA, 'agy-sessions')
    const slotsB = join(dataDirB, 'agy-sessions')
    await mkdir(sharedCanonical, { recursive: true })

    const alphaId = '61a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const betaId = '62a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const slotAlpha = join(slotsA, 'slot-a')
    const slotBeta = join(slotsB, 'slot-b')
    await writeSlotOrigin(slotAlpha, sharedCanonical, false)
    await writeSlotOrigin(slotBeta, sharedCanonical, false)
    await createSqliteConversationDb(slotAlpha, alphaId, ['alpha-turn-1'])
    await createSqliteConversationDb(slotBeta, betaId, ['beta-turn-1'])

    // A/alpha crashes right before handoff rename -> unfinished journal sits in sharedCanonical.
    const alphaHandoff = join(slotAlpha, DOWNGRADE_HANDOFFS_DIR, `${alphaId}.json`)
    const crashed = await spawnCrashBeforeHandoffRename({
      driverPath: join(root, 'crash-a-alpha.mjs'),
      slotRoots: [slotsA],
      handoffPath: alphaHandoff
    })
    expect(crashed.status).toBe(71)
    expect(await lstat(join(slotAlpha, 'conversations', `${alphaId}.db`))).toBeTruthy()
    await expect(lstat(alphaHandoff)).rejects.toThrow()

    // Exact Codex counterexample: run --data-dir B --gemini-dir <shared> --id beta (dry-run & execute).
    const dryB = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsB],
      extraCanonicalDirs: [sharedCanonical],
      conversationIds: [betaId],
      dryRun: true
    })
    expect(dryB.ok).toBe(false)
    expect(dryB.items).toContainEqual(
      expect.objectContaining({
        conversationId: alphaId,
        status: 'blocked-out-of-scope-journal',
        outOfScopeReasons: ['slot-root', 'conversation-id']
      })
    )

    const execBExit = await main([
      '--data-dir',
      dataDirB,
      '--gemini-dir',
      sharedGemini,
      '--id',
      betaId
    ])
    expect(execBExit).toBe(1)
    // A/alpha MUST NOT have been retired, handed off, or silently cleared!
    expect(readSqliteTurns(join(slotAlpha, 'conversations', `${alphaId}.db`))).toEqual([
      'alpha-turn-1'
    ])
    await expect(lstat(alphaHandoff)).rejects.toThrow()
    expect((await readdir(join(sharedCanonical, EXPORT_JOURNALS_DIR))).length).toBe(1)

    // Same root A but unselected --id MUST also refuse to mutate A/alpha!
    const wrongIdA = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsA],
      extraCanonicalDirs: [sharedCanonical],
      conversationIds: [betaId]
    })
    expect(wrongIdA.ok).toBe(false)
    expect(wrongIdA.items).toContainEqual(
      expect.objectContaining({
        conversationId: alphaId,
        status: 'blocked-out-of-scope-journal',
        outOfScopeReasons: ['conversation-id']
      })
    )
    expect(await lstat(join(slotAlpha, 'conversations', `${alphaId}.db`))).toBeTruthy()
    await expect(lstat(alphaHandoff)).rejects.toThrow()

    // Recovering under the original authorized scope (--data-dir A --id alpha) succeeds cleanly.
    const recoverAExit = await main([
      '--data-dir',
      dataDirA,
      '--gemini-dir',
      sharedGemini,
      '--id',
      alphaId
    ])
    expect(recoverAExit).toBe(0)
    await expect(lstat(join(slotAlpha, 'conversations', `${alphaId}.db`))).rejects.toThrow()
    expect(await lstat(alphaHandoff)).toBeTruthy()
    expect((await readdir(join(sharedCanonical, EXPORT_JOURNALS_DIR))).length).toBe(0)

    // Multi-slot transaction spanning TWO roots cannot be partially recovered from only one root.
    const gammaId = '63a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const slotGammaA = join(slotsA, 'slot-gamma-a')
    const slotGammaB = join(slotsB, 'slot-gamma-b')
    await writeSlotOrigin(slotGammaA, sharedCanonical, false)
    await writeSlotOrigin(slotGammaB, sharedCanonical, false)
    await createSqliteConversationDb(slotGammaA, gammaId, ['gamma-1'])
    await mkdir(join(slotGammaB, 'conversations'), { recursive: true })
    await writeFile(
      join(slotGammaB, 'conversations', `${gammaId}.db`),
      await readFile(join(slotGammaA, 'conversations', `${gammaId}.db`))
    )
    const crashedMulti = await spawnCrashBeforeHandoffRename({
      driverPath: join(root, 'crash-multi-root.mjs'),
      slotRoots: [slotsA, slotsB],
      handoffPath: join(slotGammaA, DOWNGRADE_HANDOFFS_DIR, `${gammaId}.json`)
    })
    expect(crashedMulti.status).toBe(71)

    const partialRootRes = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsB],
      extraCanonicalDirs: [sharedCanonical],
      conversationIds: [gammaId]
    })
    expect(partialRootRes.ok).toBe(false)
    expect(partialRootRes.items).toContainEqual(
      expect.objectContaining({
        conversationId: gammaId,
        status: 'blocked-out-of-scope-journal',
        outOfScopeReasons: ['slot-root']
      })
    )
    expect(await lstat(join(slotGammaA, 'conversations', `${gammaId}.db`))).toBeTruthy()
    expect(await lstat(join(slotGammaB, 'conversations', `${gammaId}.db`))).toBeTruthy()
  })

  it('R42: recognizes verified already-handed-off IDs on partial-batch --id reruns while still failing on missing or corrupt IDs', async () => {
    const { slotsRoot, googleCanonical } = await makeFixture('orca-agy-r4-r42-')
    const alphaId = '71a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const betaId = '72a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const slotAlpha = join(slotsRoot, 'slot-alpha')
    const slotBeta = join(slotsRoot, 'slot-beta')
    await writeSlotOrigin(slotAlpha, googleCanonical, false)
    await writeSlotOrigin(slotBeta, googleCanonical, false)
    await createSqliteConversationDb(slotAlpha, alphaId, ['a1', 'a2'])
    await createSqliteConversationDb(slotBeta, betaId, ['b1', 'b2'])
    await mkdir(join(slotBeta, 'annotations'), { recursive: true })
    const betaAnn = join(slotBeta, 'annotations', `${betaId}.pbtxt`)
    await writeFile(betaAnn, 'beta-ann')

    // Run 1: alpha succeeds, beta hits EPERM on retirement annotation rename.
    const baseFs = createDefaultFsOps()
    let failBetaOnce = false
    const failingFs = {
      ...baseFs,
      rename: async (src, dst) => {
        if (!failBetaOnce && resolve(src) === resolve(betaAnn)) {
          failBetaOnce = true
          const err = new Error('EPERM: beta annotation locked')
          err.code = 'EPERM'
          throw err
        }
        return baseFs.rename(src, dst)
      }
    }
    await expect(
      exportAntigravitySlotsToCanonical({
        slotRoots: [slotsRoot],
        conversationIds: [alphaId, betaId],
        fsOps: failingFs
      })
    ).rejects.toThrow(/EPERM/)
    expect(failBetaOnce).toBe(true)

    // Run 2: rerun exact same --id alpha --id beta -> alpha=already-handed-off, beta=recovered-retirement, exit 0!
    const rerun = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsRoot],
      conversationIds: [alphaId, betaId]
    })
    expect(rerun.ok).toBe(true)
    expect(rerun.alreadyHandedOff).toBe(1)
    expect(rerun.recovered).toBe(1)
    expect(rerun.items).toContainEqual(
      expect.objectContaining({ conversationId: alphaId, status: 'already-handed-off' })
    )
    expect(rerun.items).toContainEqual(
      expect.objectContaining({ conversationId: betaId, status: 'recovered-retirement' })
    )

    // Run 3: rerunning again with both already handed off still exits 0.
    expect(await main(['--slots-dir', slotsRoot, '--id', alphaId, '--id', betaId])).toBe(0)

    // Truly missing ID STILL fails with exit 1!
    expect(
      await main([
        '--slots-dir',
        slotsRoot,
        '--id',
        alphaId,
        '--id',
        '79a656b3-6007-4ca0-8b42-e3223c31ac7b'
      ])
    ).toBe(1)

    // Conflict variant: gamma succeeds, delta hits conflict-canonical-exists -> --force rerun closes cleanly!
    const gammaId = '73a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const deltaId = '74a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const slotGamma = join(slotsRoot, 'slot-gamma')
    const slotDelta = join(slotsRoot, 'slot-delta')
    await writeSlotOrigin(slotGamma, googleCanonical, false)
    await writeSlotOrigin(slotDelta, googleCanonical, false)
    await createSqliteConversationDb(slotGamma, gammaId, ['g1'])
    await createSqliteConversationDb(slotDelta, deltaId, ['d1', 'd2'])
    await createSqliteConversationDb(googleCanonical, deltaId, ['d-old'])

    const conflictRun = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsRoot],
      conversationIds: [gammaId, deltaId]
    })
    expect(conflictRun.ok).toBe(false)
    expect(conflictRun.exported).toBe(1)

    const forceDry = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsRoot],
      conversationIds: [gammaId, deltaId],
      force: true,
      dryRun: true
    })
    expect(forceDry.ok).toBe(true)
    expect(forceDry.alreadyHandedOff).toBe(1)
    expect(forceDry.overwritten).toBe(1)

    const forceRun = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsRoot],
      conversationIds: [gammaId, deltaId],
      force: true
    })
    expect(forceRun.ok).toBe(true)
    expect(forceRun.alreadyHandedOff).toBe(1)
    expect(forceRun.overwritten).toBe(1)

    // If canonical DB for an already-handed-off ID is corrupted, it MUST NOT pass as already-handed-off!
    await writeFile(join(googleCanonical, 'conversations', `${alphaId}.db`), 'corrupted-bytes')
    const corruptCheck = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsRoot],
      conversationIds: [alphaId],
      dryRun: true
    })
    expect(corruptCheck.ok).toBe(false)
    expect(corruptCheck.alreadyHandedOff).toBe(0)
    expect(corruptCheck.items).toContainEqual(
      expect.objectContaining({ conversationId: alphaId, status: 'error-inconsistent-handoff' })
    )
  })

  it('preserves independent child conversation brain when parent and child DBs share one slot (Codex R4 note)', async () => {
    const { slotsRoot, googleCanonical } = await makeFixture('orca-agy-r4-shared-child-')
    const parentId = '81a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const childId = '82a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const sharedSlot = join(slotsRoot, 'slot-shared')
    await writeSlotOrigin(sharedSlot, googleCanonical, false)
    await createSqliteConversationDb(sharedSlot, parentId, ['parent-1'])
    await createSqliteConversationDb(sharedSlot, childId, ['child-1'])
    await mkdir(join(sharedSlot, 'brain', parentId, '.system_generated', 'subagents'), {
      recursive: true
    })
    await mkdir(join(sharedSlot, 'brain', childId), { recursive: true })
    await writeFile(
      join(sharedSlot, 'brain', parentId, '.system_generated', 'subagents', `${childId}.json`),
      '{}'
    )
    await writeFile(join(sharedSlot, 'brain', parentId, 'root.md'), 'parent-brain')
    await writeFile(join(sharedSlot, 'brain', childId, 'sub.md'), 'child-brain-must-survive')

    const res = await exportAntigravitySlotsToCanonical({ slotRoots: [slotsRoot] })
    expect(res.ok).toBe(true)
    expect(res.exported).toBe(2)
    expect(await readFile(join(googleCanonical, 'brain', parentId, 'root.md'), 'utf8')).toBe(
      'parent-brain'
    )
    expect(await readFile(join(googleCanonical, 'brain', childId, 'sub.md'), 'utf8')).toBe(
      'child-brain-must-survive'
    )
    expect((await readdir(join(sharedSlot, RETIRED_HANDOFFS_DIR))).length).toBeGreaterThanOrEqual(2)
  })
})
