import { lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXPORT_JOURNALS_DIR } from './export-antigravity-slots-fingerprint.mjs'
import {
  createFailOnceFsOps,
  createSqliteConversationDb,
  makeSlotExportFixture,
  readSqliteTurnsStrict as readSqliteTurns,
  seedCrashedN01Slot,
  writeSlotOrigin
} from './export-antigravity-slots-test-setup.mjs'
import {
  exportAntigravitySlotsToCanonical,
  main
} from './export-antigravity-slots-to-canonical.mjs'

const dirs = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const makeFixture = (prefix) => makeSlotExportFixture(prefix, dirs)

describe('export-antigravity-slots Round 5 supersession recovery & target guards (R51, R52)', () => {
  it('R51 (a): recovers cleanly to exit 0 when --force supersession hits EPERM on annotation rename during retirement', async () => {
    const { root, slotsRoot, googleCanonical } = await makeFixture('orca-agy-r5-r51a-')
    const convId = '83a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const { slotDir, annPath, crashed } = await seedCrashedN01Slot({
      root,
      slotsRoot,
      canonicalDir: googleCanonical,
      slotName: 'slot-r51a',
      convId,
      annotation: 'ann-h4',
      driverName: 'crash-r51a.mjs'
    })
    expect(crashed.status).toBe(71)
    await createSqliteConversationDb(slotDir, convId, ['H4', 'H4-later'])
    await writeFile(annPath, 'ann-h4-later')

    const { fsOps: failingFs, state } = createFailOnceFsOps('rename', annPath)
    await expect(
      exportAntigravitySlotsToCanonical({ slotRoots: [slotsRoot], force: true, fsOps: failingFs })
    ).rejects.toThrow(/EPERM/)
    expect(state.triggered).toBe(true)
    expect((await readdir(join(googleCanonical, EXPORT_JOURNALS_DIR))).length).toBe(2)

    const dryMid = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsRoot],
      force: true,
      dryRun: true
    })
    expect(dryMid.ok).toBe(false)
    expect(dryMid.items.some((item) => item.status === 'error-recovery-canonical-changed')).toBe(
      false
    )
    expect(dryMid.items).toContainEqual(
      expect.objectContaining({ conversationId: convId, status: 'error-unfinished-journal' })
    )

    // After EPERM clears, rerunning exact same command recovers cleanly to exit 0 with [H4, H4-later] and zero journals.
    const recovered = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsRoot],
      force: true
    })
    expect(recovered.ok).toBe(true)
    expect(recovered.recovered).toBe(1)
    expect(recovered.items).toEqual([
      expect.objectContaining({ conversationId: convId, status: 'recovered-retirement' })
    ])
    expect(readSqliteTurns(join(googleCanonical, 'conversations', `${convId}.db`))).toEqual([
      'H4',
      'H4-later'
    ])
    expect((await readdir(join(googleCanonical, EXPORT_JOURNALS_DIR))).length).toBe(0)
    expect(await main(['--slots-dir', slotsRoot, '--id', convId, '--dry-run'])).toBe(0)
  })

  it('R51 (b): recovers cleanly when deleting superseded old journal fails once (committed journal & handoff witness) while blocking genuine divergence', async () => {
    const { root, slotsRoot, googleCanonical } = await makeFixture('orca-agy-r5-r51b-')
    const convId = '84a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const { slotDir, handoffPath, crashed } = await seedCrashedN01Slot({
      root,
      slotsRoot,
      canonicalDir: googleCanonical,
      slotName: 'slot-r51b',
      convId,
      driverName: 'crash-r51b.mjs'
    })
    expect(crashed.status).toBe(71)
    const [oldJournalName] = await readdir(join(googleCanonical, EXPORT_JOURNALS_DIR))
    const oldTxDir = resolve(join(googleCanonical, EXPORT_JOURNALS_DIR, oldJournalName))
    await createSqliteConversationDb(slotDir, convId, ['H4', 'H4-later'])

    const { fsOps: failingRmFs, state } = createFailOnceFsOps('rm', oldTxDir)
    await expect(
      exportAntigravitySlotsToCanonical({
        slotRoots: [slotsRoot],
        conversationIds: [convId],
        force: true,
        fsOps: failingRmFs
      })
    ).rejects.toThrow(/EPERM/)
    expect(state.triggered).toBe(true)
    expect((await readdir(join(googleCanonical, EXPORT_JOURNALS_DIR))).length).toBe(2)
    expect(JSON.parse(await readFile(handoffPath, 'utf8')).supersedesJournalIds).toEqual([
      oldJournalName
    ])

    // Dry-run while superseded journal remains reports unfinished journal (never canonical-changed) and does not delete anything.
    const dryMid = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsRoot],
      conversationIds: [convId],
      force: true,
      dryRun: true
    })
    expect(dryMid.ok).toBe(false)
    expect(dryMid.items.some((item) => item.status === 'error-recovery-canonical-changed')).toBe(
      false
    )
    expect((await readdir(join(googleCanonical, EXPORT_JOURNALS_DIR))).length).toBe(2)

    // Rerun exact same `--force --id alpha` cleans up both journals and exits 0 (`already-handed-off`).
    const rerun = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsRoot],
      conversationIds: [convId],
      force: true
    })
    expect(rerun.ok).toBe(true)
    expect(rerun.alreadyHandedOff).toBe(1)
    expect(rerun.items).toContainEqual(
      expect.objectContaining({ conversationId: convId, status: 'already-handed-off' })
    )
    expect((await readdir(join(googleCanonical, EXPORT_JOURNALS_DIR))).length).toBe(0)
    expect(readSqliteTurns(join(googleCanonical, 'conversations', `${convId}.db`))).toEqual([
      'H4',
      'H4-later'
    ])

    // Handoff-only witness (when committed journal dir is absent) also cleans up superseded old journal safely.
    const handoffOnlyId = '88a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const ho = await seedCrashedN01Slot({
      root,
      slotsRoot,
      canonicalDir: googleCanonical,
      slotName: 'slot-r51b-ho',
      convId: handoffOnlyId,
      driverName: 'crash-r51b-ho.mjs'
    })
    expect(ho.crashed.status).toBe(71)
    const [hoOldName] = await readdir(join(googleCanonical, EXPORT_JOURNALS_DIR))
    const hoOldTxDir = resolve(join(googleCanonical, EXPORT_JOURNALS_DIR, hoOldName))
    await createSqliteConversationDb(ho.slotDir, handoffOnlyId, ['H4', 'H4-later'])
    const hoFail = createFailOnceFsOps('rm', hoOldTxDir)
    await expect(
      exportAntigravitySlotsToCanonical({
        slotRoots: [slotsRoot],
        conversationIds: [handoffOnlyId],
        force: true,
        fsOps: hoFail.fsOps
      })
    ).rejects.toThrow(/EPERM/)
    for (const name of await readdir(join(googleCanonical, EXPORT_JOURNALS_DIR))) {
      if (name !== hoOldName) {
        await rm(join(googleCanonical, EXPORT_JOURNALS_DIR, name), { recursive: true, force: true })
      }
    }
    const hoRerun = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsRoot],
      conversationIds: [handoffOnlyId],
      force: true
    })
    expect(hoRerun.ok).toBe(true)
    expect(hoRerun.alreadyHandedOff).toBe(1)
    expect((await readdir(join(googleCanonical, EXPORT_JOURNALS_DIR))).length).toBe(0)

    // Genuine unrelated canonical divergence (no superseding witness) STILL fails closed!
    const rogueId = '85a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const rogue = await seedCrashedN01Slot({
      root,
      slotsRoot,
      canonicalDir: googleCanonical,
      slotName: 'slot-rogue',
      convId: rogueId,
      turns: ['R1'],
      driverName: 'crash-rogue.mjs'
    })
    expect(rogue.crashed.status).toBe(71)
    await createSqliteConversationDb(googleCanonical, rogueId, ['R1', 'external-rogue-write'])
    const rogueRes = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsRoot],
      conversationIds: [rogueId],
      force: true
    })
    expect(rogueRes.ok).toBe(false)
    expect(rogueRes.items).toContainEqual(
      expect.objectContaining({
        conversationId: rogueId,
        status: 'error-recovery-canonical-changed'
      })
    )
  })

  it('R51 transitive chain: double interrupted --force supersession (J1 -> J2 -> J3) cleans up all superseded journals', async () => {
    const { root, slotsRoot, googleCanonical } = await makeFixture('orca-agy-r5-r51-chain-')
    const convId = '89a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const { slotDir, handoffPath, crashed } = await seedCrashedN01Slot({
      root,
      slotsRoot,
      canonicalDir: googleCanonical,
      slotName: 'slot-chain',
      convId,
      driverName: 'crash-chain-1.mjs'
    })
    expect(crashed.status).toBe(71)
    await createSqliteConversationDb(slotDir, convId, ['H4', 'H4-v2'])

    // J2 supersedes J1 but crashes right before writing handoff (zero archived files in J2).
    const failHandoff = createFailOnceFsOps('rename', handoffPath)
    // Match target (2nd arg of rename) by wrapping fail-once on destination path.
    const baseRename = failHandoff.fsOps.rename
    let failedJ2 = false
    const j2FailFs = {
      ...failHandoff.fsOps,
      rename: async (src, dst) => {
        if (!failedJ2 && resolve(dst) === resolve(handoffPath)) {
          failedJ2 = true
          const err = new Error('EPERM: j2 handoff rename failed')
          err.code = 'EPERM'
          throw err
        }
        return baseRename(src, dst)
      }
    }
    await expect(
      exportAntigravitySlotsToCanonical({ slotRoots: [slotsRoot], force: true, fsOps: j2FailFs })
    ).rejects.toThrow(/EPERM/)
    expect(failedJ2).toBe(true)
    expect((await readdir(join(googleCanonical, EXPORT_JOURNALS_DIR))).length).toBe(2)

    // User postpones again and appends H4-v3 in active slot; no-force refuses with source-changed (not canonical-changed!).
    await createSqliteConversationDb(slotDir, convId, ['H4', 'H4-v2', 'H4-v3'])
    const noForce = await exportAntigravitySlotsToCanonical({ slotRoots: [slotsRoot] })
    expect(noForce.ok).toBe(false)
    expect(noForce.items).toEqual([
      expect.objectContaining({ conversationId: convId, status: 'error-recovery-source-changed' })
    ])

    // --force publishes J3, cleanly removes BOTH J1 and J2, and exits 0 with [H4, H4-v2, H4-v3].
    const forceDry = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsRoot],
      force: true,
      dryRun: true
    })
    expect(forceDry.ok).toBe(true)
    expect(forceDry.overwritten).toBe(1)

    const forceRun = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsRoot],
      force: true
    })
    expect(forceRun.ok).toBe(true)
    expect(forceRun.overwritten).toBe(1)
    expect((await readdir(join(googleCanonical, EXPORT_JOURNALS_DIR))).length).toBe(0)
    expect(readSqliteTurns(join(googleCanonical, 'conversations', `${convId}.db`))).toEqual([
      'H4',
      'H4-v2',
      'H4-v3'
    ])
  })

  it('R52: refuses already-handed-off --override-origin reroute to a different canonical target in both directions while keeping same-target idempotent', async () => {
    const { root, slotsRoot, googleCanonical, orcaCanonical } =
      await makeFixture('orca-agy-r5-r52-')
    const altTarget = join(root, 'alt-canonical')
    await mkdir(altTarget, { recursive: true })
    const alphaId = '86a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const betaId = '87a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const [slotAlpha, slotBeta] = [join(slotsRoot, 'slot-r52-a'), join(slotsRoot, 'slot-r52-b')]
    await writeSlotOrigin(slotAlpha, googleCanonical, false)
    await writeSlotOrigin(slotBeta, googleCanonical, false)
    await createSqliteConversationDb(slotAlpha, alphaId, ['a-1'])
    await createSqliteConversationDb(slotBeta, betaId, ['b-1'])

    // Direction 1: hand off alpha to default X, then try --canonical-dir Y --override-origin -> fail closed!
    expect(
      (
        await exportAntigravitySlotsToCanonical({
          slotRoots: [slotsRoot],
          conversationIds: [alphaId]
        })
      ).ok
    ).toBe(true)
    for (const dryRun of [true, false]) {
      const sameTarget = await exportAntigravitySlotsToCanonical({
        slotRoots: [slotsRoot],
        conversationIds: [alphaId],
        canonicalDir: googleCanonical,
        overrideOrigin: true,
        dryRun
      })
      expect(sameTarget).toMatchObject({ ok: true, alreadyHandedOff: 1 })
      const diffTarget = await exportAntigravitySlotsToCanonical({
        slotRoots: [slotsRoot],
        conversationIds: [alphaId],
        canonicalDir: altTarget,
        overrideOrigin: true,
        dryRun
      })
      expect(diffTarget).toMatchObject({ ok: false, alreadyHandedOff: 0 })
      expect(diffTarget.items).toContainEqual(
        expect.objectContaining({
          conversationId: alphaId,
          canonicalDir: resolve(googleCanonical),
          requestedCanonicalDir: resolve(altTarget),
          status: 'error-already-handed-off-different-target'
        })
      )
    }
    await expect(lstat(join(altTarget, 'conversations', `${alphaId}.db`))).rejects.toThrow()
    const noOverride = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsRoot],
      conversationIds: [alphaId],
      canonicalDir: altTarget
    })
    expect(noOverride.ok).toBe(false)
    expect(noOverride.items).toContainEqual(
      expect.objectContaining({ conversationId: alphaId, status: 'error-origin-mismatch' })
    )
    expect(
      await main([
        '--slots-dir',
        slotsRoot,
        '--id',
        alphaId,
        '--gemini-dir',
        join(orcaCanonical, '..'),
        '--orca-home',
        '--override-origin'
      ])
    ).toBe(1)

    // Direction 2: explicit alt target -> same target succeeds, override back to default X fails closed!
    for (let i = 0; i < 2; i += 1) {
      expect(
        (
          await exportAntigravitySlotsToCanonical({
            slotRoots: [slotsRoot],
            conversationIds: [betaId],
            canonicalDir: altTarget,
            overrideOrigin: true
          })
        ).ok
      ).toBe(true)
    }
    for (const dryRun of [true, false]) {
      const backToDefault = await exportAntigravitySlotsToCanonical({
        slotRoots: [slotsRoot],
        conversationIds: [betaId],
        canonicalDir: googleCanonical,
        overrideOrigin: true,
        dryRun
      })
      expect(backToDefault.ok).toBe(false)
      expect(backToDefault.items).toContainEqual(
        expect.objectContaining({
          conversationId: betaId,
          canonicalDir: resolve(altTarget),
          requestedCanonicalDir: resolve(googleCanonical),
          status: 'error-already-handed-off-different-target'
        })
      )
    }
    await expect(lstat(join(googleCanonical, 'conversations', `${betaId}.db`))).rejects.toThrow()
  })
})
