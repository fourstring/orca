// Re-upgrade reconciliation for offline Antigravity downgrade handoff manifests.

import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import {
  ANTIGRAVITY_DB_SUFFIXES,
  antigravityAnnotationPath,
  antigravityContentFingerprintsEqual,
  captureAntigravityContentFingerprint,
  statSafe
} from './antigravity-session-migration-snapshots'
import {
  ANTIGRAVITY_RETIRED_HANDOFFS_DIR,
  type AntigravityDowngradeHandoffManifest,
  quarantineAntigravitySlotEvidence
} from './antigravity-slot-handoff-manifest'

async function retireUnchangedSlotBeforeHandoffPromotion(
  slotDir: string,
  convId: string
): Promise<void> {
  const tag = `${Date.now()}-${randomUUID().slice(0, 8)}`
  const retiredDir = join(slotDir, ANTIGRAVITY_RETIRED_HANDOFFS_DIR, `${convId}-pre-promote-${tag}`)
  await fs.mkdir(retiredDir, { recursive: true, mode: 0o700 })
  const moveIfPresent = async (src: string, rel: string) => {
    const st = await statSafe(fs.lstat(src))
    if (!st || st.isSymbolicLink()) {
      return
    }
    const dst = join(retiredDir, rel)
    await fs.mkdir(dirname(dst), { recursive: true, mode: 0o700 })
    await fs.rename(src, dst)
  }
  for (const sfx of [...ANTIGRAVITY_DB_SUFFIXES, '.migrating']) {
    await moveIfPresent(
      join(slotDir, 'conversations', `${convId}.db${sfx}`),
      join('conversations', `${convId}.db${sfx}`)
    )
  }
  await moveIfPresent(
    antigravityAnnotationPath(slotDir, convId),
    join('annotations', `${convId}.pbtxt`)
  )
  await moveIfPresent(join(slotDir, 'brain', convId), join('brain', convId))
}

/** Validates an offline downgrade handoff before promoting canonical continuation back into a 0.7.0 slot. */
export async function reconcileAntigravityDowngradeHandoff(params: {
  handoff: AntigravityDowngradeHandoffManifest
  srcDir: string
  slotDir: string
  convId: string
  srcDb: string
  hasDest: boolean
  assertCurrent?: () => void
}): Promise<void> {
  const { handoff, srcDir, slotDir, convId, srcDb, hasDest, assertCurrent } = params
  if (resolve(handoff.canonicalAppDataDir) !== resolve(srcDir)) {
    throw new Error(
      `Refusing Antigravity handoff promotion for ${convId}: expected canonical store ${handoff.canonicalAppDataDir}, got ${srcDir}`
    )
  }
  const hasSrcDb = Boolean((await statSafe(fs.lstat(srcDb)))?.isFile())
  const expectedChildIds = Object.keys(handoff.exportedFingerprint.childBrainSnaps)
  if (!hasDest) {
    if (!hasSrcDb) {
      throw new Error(
        `Cannot re-upgrade Antigravity conversation ${convId}: canonical DB missing at ${srcDir} after downgrade handoff (retired slot archive: ${handoff.retiredArchiveDir})`
      )
    }
    return
  }
  let slotFp
  try {
    slotFp = await captureAntigravityContentFingerprint(
      slotDir,
      convId,
      assertCurrent,
      expectedChildIds
    )
  } catch (error) {
    assertCurrent?.()
    await quarantineAntigravitySlotEvidence(slotDir, convId, {
      reason: 'handoff-slot-unreadable'
    }).catch(() => undefined)
    throw error
  }
  const slotChanged = !antigravityContentFingerprintsEqual(slotFp, handoff.exportedFingerprint)
  if (!hasSrcDb) {
    await quarantineAntigravitySlotEvidence(slotDir, convId, {
      reason: 'handoff-canonical-missing-with-active-slot'
    }).catch(() => undefined)
    throw new Error(
      `Cannot reconcile Antigravity downgrade handoff for ${convId}: canonical DB is missing at ${srcDir}`
    )
  }
  const canonFp = await captureAntigravityContentFingerprint(
    srcDir,
    convId,
    assertCurrent,
    expectedChildIds
  )
  const canonChanged = !antigravityContentFingerprintsEqual(canonFp, handoff.exportedFingerprint)
  if (slotChanged) {
    const reason = canonChanged
      ? 'handoff-both-branches-diverged'
      : 'handoff-slot-diverged-while-handed-off'
    await quarantineAntigravitySlotEvidence(slotDir, convId, { reason }).catch(() => undefined)
    throw new Error(
      `Refusing ambiguous Antigravity re-upgrade for ${convId} (${reason}); both slot and canonical data preserved for manual inspection.`
    )
  }
  // Slot matches the exported handoff baseline (interrupted retirement): archive unchanged slot files and promote canonical.
  await retireUnchangedSlotBeforeHandoffPromotion(slotDir, convId)
}
