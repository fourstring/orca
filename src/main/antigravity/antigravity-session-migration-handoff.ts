// Re-upgrade reconciliation for offline Antigravity downgrade handoff manifests.

import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import {
  classifyStagedAntigravitySlot,
  readStagedAntigravityMarkerStrict,
  type StagedAntigravityMigrationMarker
} from './antigravity-session-migration-classifier'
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
  antigravityDowngradeHandoffPath,
  quarantineAntigravitySlotEvidence,
  readAntigravityDowngradeHandoffStrict,
  sameAntigravityResolvedPath
} from './antigravity-slot-handoff-manifest'
import {
  type AntigravityContentFingerprint,
  writeAntigravityJsonAtomic
} from './antigravity-slot-origin-manifest'

function stripShmFromDbSnap(dbSnap: string): string {
  return dbSnap
    .split('|')
    .filter((segment) => !segment.startsWith('-shm:'))
    .join('|')
}

function isStagedMarkerContentEqualToSlot(
  marker: Extract<StagedAntigravityMigrationMarker, { stage: 'staged' }>,
  slotFp: AntigravityContentFingerprint
): boolean {
  if (
    stripShmFromDbSnap(marker.destDbSnap) !== slotFp.dbSnap ||
    marker.destBrainSnap !== slotFp.brainSnap ||
    marker.destAnnotationSnap !== slotFp.annotationSnap
  ) {
    return false
  }
  const slotChildIds = Object.keys(slotFp.childBrainSnaps)
  if (marker.destChildBrainSnaps === undefined) {
    return slotChildIds.length === 0
  }
  const allChildIds = new Set([...Object.keys(marker.destChildBrainSnaps), ...slotChildIds])
  for (const childId of allChildIds) {
    if (
      (marker.destChildBrainSnaps[childId] ?? null) !== (slotFp.childBrainSnaps[childId] ?? null)
    ) {
      return false
    }
  }
  return true
}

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
  hasMarker?: boolean
  assertCurrent?: () => void
}): Promise<void> {
  const { handoff, srcDir, slotDir, convId, srcDb, hasDest, assertCurrent } = params
  if (!sameAntigravityResolvedPath(handoff.canonicalAppDataDir, srcDir)) {
    throw new Error(
      `Refusing Antigravity handoff promotion for ${convId}: expected canonical store ${handoff.canonicalAppDataDir}, got ${srcDir}`
    )
  }
  const hasSrcDb = Boolean((await statSafe(fs.lstat(srcDb)))?.isFile())
  if (handoff.state === 'superseded-by-sibling') {
    if (!hasDest || !hasSrcDb) {
      // Canonical was already promoted into `handoff.consumedBySlotDir`; do not report missing canonical.
      return
    }
  }
  if (!hasDest) {
    if (!hasSrcDb) {
      throw new Error(
        `Cannot re-upgrade Antigravity conversation ${convId}: canonical DB missing at ${srcDir} after downgrade handoff (retired slot archive: ${handoff.retiredArchiveDir})`
      )
    }
    return
  }
  if (!hasSrcDb) {
    await quarantineAntigravitySlotEvidence(slotDir, convId, {
      reason: 'handoff-canonical-missing-with-active-slot'
    }).catch(() => undefined)
    throw new Error(
      `Cannot reconcile Antigravity downgrade handoff for ${convId}: canonical DB is missing at ${srcDir}`
    )
  }

  const markerPath = join(slotDir, 'conversations', `${convId}.db.migrating`)
  const hasMarker = params.hasMarker ?? Boolean(await statSafe(fs.lstat(markerPath)))
  const expectedChildIds = new Set(Object.keys(handoff.exportedFingerprint.childBrainSnaps))
  let verifiedStagedMarker: Extract<StagedAntigravityMigrationMarker, { stage: 'staged' }> | null =
    null
  let stagedUnchanged = false

  const ownershipDirs = { srcDir, slotDir }
  if (hasMarker) {
    const [markerResult, stagedStatus] = await Promise.all([
      readStagedAntigravityMarkerStrict(markerPath),
      classifyStagedAntigravitySlot(slotDir, convId, assertCurrent, ownershipDirs)
    ])
    if (stagedStatus.state === 'unknown') {
      await quarantineAntigravitySlotEvidence(slotDir, convId, {
        reason: `handoff-staged-unknown:${stagedStatus.reason}`,
        incompleteStaging: stagedStatus.incompleteStaging
      }).catch(() => undefined)
      throw new Error(
        `Refusing ambiguous Antigravity re-upgrade for ${convId} (handoff-staged-unknown:${stagedStatus.reason}); both slot and canonical data preserved for manual inspection.`
      )
    }
    if (markerResult.kind === 'valid' && markerResult.marker.stage === 'staged') {
      verifiedStagedMarker = markerResult.marker
      for (const childId of Object.keys(markerResult.marker.destChildBrainSnaps ?? {})) {
        expectedChildIds.add(childId)
      }
    }
    stagedUnchanged = stagedStatus.state === 'unchanged'
  }

  const childIds = [...expectedChildIds]
  let slotFp: AntigravityContentFingerprint
  try {
    slotFp = await captureAntigravityContentFingerprint(
      slotDir,
      convId,
      assertCurrent,
      childIds,
      ownershipDirs
    )
  } catch (error) {
    assertCurrent?.()
    await quarantineAntigravitySlotEvidence(slotDir, convId, {
      reason: 'handoff-slot-unreadable'
    }).catch(() => undefined)
    throw error
  }
  const canonFp = await captureAntigravityContentFingerprint(
    srcDir,
    convId,
    assertCurrent,
    childIds,
    ownershipDirs
  )

  // If a prior re-upgrade attempt staged current canonical C2 and crashed before commit/discard, proceed idempotently.
  const stagedContentUnchanged =
    verifiedStagedMarker !== null &&
    (stagedUnchanged || isStagedMarkerContentEqualToSlot(verifiedStagedMarker, slotFp))
  if (stagedContentUnchanged && antigravityContentFingerprintsEqual(slotFp, canonFp)) {
    return
  }

  const slotChanged = !antigravityContentFingerprintsEqual(slotFp, handoff.exportedFingerprint)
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

/** Marks matching sibling handoffs in the same export group as superseded before canonical removal. */
export async function consumeSiblingAntigravityDowngradeHandoffs(
  handoff: AntigravityDowngradeHandoffManifest,
  consumingSlotDir: string,
  convId: string,
  plat: NodeJS.Platform = process.platform
): Promise<void> {
  if (
    handoff.state !== 'handed-off-to-canonical' ||
    !handoff.handoffGroupId ||
    !handoff.relatedSlotDirs?.length
  ) {
    return
  }
  const consumerDir = resolve(consumingSlotDir)
  for (const rawSiblingDir of handoff.relatedSlotDirs) {
    if (sameAntigravityResolvedPath(rawSiblingDir, consumerDir, plat)) {
      continue
    }
    const siblingDir = resolve(rawSiblingDir)
    const sibling = await readAntigravityDowngradeHandoffStrict(siblingDir, convId)
    if (
      !sibling ||
      sibling.handoffGroupId !== handoff.handoffGroupId ||
      !sameAntigravityResolvedPath(sibling.canonicalAppDataDir, handoff.canonicalAppDataDir, plat)
    ) {
      continue
    }
    if (
      sibling.state === 'superseded-by-sibling' &&
      sibling.consumedBySlotDir &&
      sameAntigravityResolvedPath(sibling.consumedBySlotDir, consumerDir, plat)
    ) {
      continue
    }
    if (sibling.state !== 'handed-off-to-canonical') {
      continue
    }
    const siblingPath = antigravityDowngradeHandoffPath(siblingDir, convId)
    await writeAntigravityJsonAtomic(siblingPath, {
      ...sibling,
      state: 'superseded-by-sibling',
      consumedAt: new Date().toISOString(),
      consumedBySlotDir: consumerDir
    })
    const verified = await readAntigravityDowngradeHandoffStrict(siblingDir, convId)
    if (
      !verified ||
      verified.state !== 'superseded-by-sibling' ||
      !verified.consumedBySlotDir ||
      !sameAntigravityResolvedPath(verified.consumedBySlotDir, consumerDir, plat)
    ) {
      throw new Error(
        `Failed to mark sibling Antigravity downgrade handoff as consumed at ${siblingPath}`
      )
    }
  }
}
