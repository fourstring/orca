// Slot-level candidate scanning, shared copy-in-progress eligibility, and duplicate-slot resolution.

import { join, resolve } from 'node:path'
import {
  COPY_IN_PROGRESS_FILE,
  SLOT_ORIGIN_FILE,
  captureStoreContentFingerprint,
  checkSlotCopyInProgressEligibility,
  classifySlotMigrationMarker,
  contentFingerprintsEqual,
  hasCode,
  isSafeConversationId,
  isTemporarySlotFolderName,
  readSlotOriginStrict
} from './export-antigravity-slots-fingerprint.mjs'

/** Scans all slot roots using the exact slot-level eligibility rules shared between dry-run and execution. */
export async function scanEligibleSlotCandidates({
  slotRoots,
  explicitCanonicalDir,
  allowMissingOrigin,
  overrideOrigin,
  allowMissingSlotRoots,
  filterIds,
  discoveredHomes,
  foundFilterIds,
  existingErrorConvIds,
  warnings,
  errors,
  items,
  fsOps
}) {
  const candidatesByConv = new Map()

  for (const root of slotRoots) {
    let slotEntries
    try {
      slotEntries = await fsOps.readdir(root, { withFileTypes: true })
    } catch (error) {
      if (allowMissingSlotRoots && hasCode(error, 'ENOENT', 'ENOTDIR')) {
        continue
      }
      throw new Error(
        `Cannot read Antigravity slot root ${root}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      )
    }

    for (const slotEntry of slotEntries) {
      if (!slotEntry.isDirectory() || isTemporarySlotFolderName(slotEntry.name)) {
        continue
      }
      const slotDir = join(root, slotEntry.name)
      if (explicitCanonicalDir && resolve(slotDir) === explicitCanonicalDir) {
        continue
      }
      const origin = await readSlotOriginStrict(slotDir, fsOps)
      if (origin?.temporaryCopySlot) {
        continue
      }
      const copyEligibility = await checkSlotCopyInProgressEligibility(slotDir, fsOps)

      let convEntries
      try {
        convEntries = await fsOps.readdir(join(slotDir, 'conversations'), { withFileTypes: true })
      } catch (error) {
        if (hasCode(error, 'ENOENT', 'ENOTDIR')) {
          continue
        }
        throw new Error(
          `Cannot read slot conversations directory ${join(slotDir, 'conversations')}: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error }
        )
      }

      for (const convEntry of convEntries) {
        if (!convEntry.isFile() || !convEntry.name.endsWith('.db')) {
          continue
        }
        if (
          convEntry.name.startsWith('.') ||
          convEntry.name.includes('.tmp') ||
          convEntry.name.includes('.export-tmp')
        ) {
          continue
        }
        const convId = convEntry.name.slice(0, -3)
        if (!isSafeConversationId(convId)) {
          continue
        }
        if (filterIds && !filterIds.has(convId)) {
          continue
        }
        if (!copyEligibility.eligible) {
          foundFilterIds.add(convId)
          existingErrorConvIds.add(convId)
          const sourceNote = copyEligibility.sourceConversationId
            ? ` (source: ${copyEligibility.sourceConversationId})`
            : ''
          const recoveryHint = `Stop Orca, verify whether the fork into ${resolve(slotDir)} completed, and clean up the interrupted target slot before retrying.`
          errors.push(
            `Slot ${resolve(slotDir)} (conversation ${convId}) has an unfinished copy/fork marker (${COPY_IN_PROGRESS_FILE}${sourceNote}); refusing export of unfinalized slot. ${recoveryHint}`
          )
          items.push({
            conversationId: convId,
            slotDir: resolve(slotDir),
            ...(origin
              ? { canonicalDir: origin.canonicalAppDataDir, homeKind: origin.homeKind }
              : {}),
            status: 'blocked-copy-in-progress',
            reason: copyEligibility.reason,
            copySourceConversationId: copyEligibility.sourceConversationId,
            recoveryHint
          })
          continue
        }

        let targetCanonicalDir
        if (origin) {
          if (
            explicitCanonicalDir &&
            origin.canonicalAppDataDir !== explicitCanonicalDir &&
            !overrideOrigin
          ) {
            errors.push(
              `Origin mismatch for ${convId} in ${slotDir}: recorded canonical home is ${origin.canonicalAppDataDir} (${origin.homeKind}), refusing override to ${explicitCanonicalDir} without --override-origin`
            )
            items.push({
              conversationId: convId,
              slotDir: resolve(slotDir),
              canonicalDir: origin.canonicalAppDataDir,
              status: 'error-origin-mismatch'
            })
            foundFilterIds.add(convId)
            existingErrorConvIds.add(convId)
            continue
          }
          targetCanonicalDir =
            explicitCanonicalDir && overrideOrigin
              ? explicitCanonicalDir
              : origin.canonicalAppDataDir
        } else if (explicitCanonicalDir && allowMissingOrigin) {
          targetCanonicalDir = explicitCanonicalDir
          warnings.push(
            `Slot ${slotDir} lacks ${SLOT_ORIGIN_FILE}; using explicit --canonical-dir override ${explicitCanonicalDir}`
          )
        } else {
          errors.push(
            `Slot ${slotDir} (conversation ${convId}) is missing canonical origin metadata (${SLOT_ORIGIN_FILE}); refusing ambiguous export without --allow-missing-origin --canonical-dir <path>`
          )
          items.push({
            conversationId: convId,
            slotDir: resolve(slotDir),
            status: 'error-missing-origin'
          })
          foundFilterIds.add(convId)
          existingErrorConvIds.add(convId)
          continue
        }

        foundFilterIds.add(convId)
        discoveredHomes.add(targetCanonicalDir)
        const markerStatus = await classifySlotMigrationMarker(slotDir, convId, fsOps)
        if (markerStatus.state === 'unchanged') {
          items.push({
            conversationId: convId,
            slotDir: resolve(slotDir),
            canonicalDir: targetCanonicalDir,
            status: 'skipped-migrating'
          })
          continue
        }
        if (markerStatus.state === 'unknown') {
          errors.push(
            `Slot ${slotDir} (conversation ${convId}) has unknown staged migration state (${markerStatus.reason}); refusing export`
          )
          items.push({
            conversationId: convId,
            slotDir: resolve(slotDir),
            canonicalDir: targetCanonicalDir,
            status: 'error-unknown-migration',
            reason: markerStatus.reason
          })
          existingErrorConvIds.add(convId)
          continue
        }

        const fingerprint = await captureStoreContentFingerprint(slotDir, convId, fsOps, [], {
          excludeIndependentInDirs: {
            slotDir: resolve(slotDir),
            canonicalDir: targetCanonicalDir
          }
        })
        const list = candidatesByConv.get(convId) ?? []
        list.push({
          convId,
          slotDir: resolve(slotDir),
          canonicalDir: targetCanonicalDir,
          homeKind: origin?.homeKind ?? 'override',
          fingerprint
        })
        candidatesByConv.set(convId, list)
      }
    }
  }

  return candidatesByConv
}

/** Resolves multi-slot duplicates consistently: identical copies retire together; diverging copies fail closed unless explicitly resolved. */
export function resolveDuplicateSlotCandidates({
  candidatesByConv,
  preferSlotDir,
  warnings,
  errors,
  items,
  existingErrorConvIds
}) {
  const selected = []
  for (const [convId, list] of [...candidatesByConv.entries()].sort(([a], [b]) =>
    a.localeCompare(b)
  )) {
    if (list.length === 1) {
      selected.push({ ...list[0], extraIdenticalSlotDirs: [], supersededSlotDirs: [] })
      continue
    }
    const allSameTarget = list.every((c) => c.canonicalDir === list[0].canonicalDir)
    const allIdentical =
      allSameTarget &&
      list.every((c) => contentFingerprintsEqual(c.fingerprint, list[0].fingerprint))
    if (allIdentical) {
      warnings.push(
        `Conversation ${convId} appears identically in ${list.length} slots; handing off and retiring all ${list.length} slots (${list.map((c) => c.slotDir).join(', ')})`
      )
      selected.push({
        ...list[0],
        extraIdenticalSlotDirs: list.slice(1).map((c) => c.slotDir),
        supersededSlotDirs: []
      })
      continue
    }
    const preferred = preferSlotDir ? list.find((c) => c.slotDir === preferSlotDir) : undefined
    if (preferred) {
      const sameOriginOthers = list.filter(
        (c) => c.slotDir !== preferred.slotDir && c.canonicalDir === preferred.canonicalDir
      )
      const crossHomeOthers = list.filter(
        (c) => c.slotDir !== preferred.slotDir && c.canonicalDir !== preferred.canonicalDir
      )
      if (crossHomeOthers.length > 0) {
        const otherHomes = crossHomeOthers
          .map((c) => `${c.slotDir} -> ${c.canonicalDir}`)
          .join('; ')
        errors.push(
          `Conflicting copies of conversation ${convId} target different canonical homes (${otherHomes}); refusing ambiguous --prefer-slot resolution`
        )
        items.push({
          conversationId: convId,
          slotDirs: list.map((c) => c.slotDir),
          status: 'conflict-multiple-slots'
        })
        existingErrorConvIds.add(convId)
        continue
      }
      if (sameOriginOthers.length > 0) {
        warnings.push(
          `Conversation ${convId} resolved via --prefer-slot ${preferred.slotDir}; non-destructively retiring superseded same-origin slot(s): ${sameOriginOthers.map((c) => c.slotDir).join(', ')}`
        )
      }
      selected.push({
        ...preferred,
        extraIdenticalSlotDirs: [],
        supersededSlotDirs: sameOriginOthers.map((c) => c.slotDir)
      })
      continue
    }
    const slotList = list.map((c) => `${c.slotDir} -> ${c.canonicalDir}`).join('; ')
    errors.push(
      `Conflicting copies of conversation ${convId} found across multiple slots (${slotList}); specify --prefer-slot <path> to resolve explicitly`
    )
    items.push({
      conversationId: convId,
      slotDirs: list.map((c) => c.slotDir),
      status: 'conflict-multiple-slots'
    })
    existingErrorConvIds.add(convId)
  }
  return selected
}
