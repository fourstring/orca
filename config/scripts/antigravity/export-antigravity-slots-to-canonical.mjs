#!/usr/bin/env node
// Exports migrated Antigravity isolated-slot conversations (DB + sidecars + brain + annotations)
// back to their exact recorded canonical 0.6.0 homes with transactional rollback, SQLite validation,
// forward-completable retirement recovery, and offline downgrade-to-reupgrade handoff manifests.

import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import {
  DB_SUFFIXES,
  captureStoreContentFingerprint,
  compareCodePoint,
  contentFingerprintsEqual,
  createDefaultFsOps,
  describeFingerprintDiff,
  sameResolvedPath,
  statSafe
} from './export-antigravity-slots-fingerprint.mjs'
import {
  auditPostRunConsistency,
  discoverRelevantCanonicalHomes,
  resolveAlreadyHandedOffIds
} from './export-antigravity-slots-audit.mjs'
import { recoverAuthorizedExportJournals } from './export-antigravity-slots-recovery.mjs'
import {
  applyAuthorizedRecoveryOutcomes,
  makeCanonicalConvKey,
  pushSourceChangedRecoveryError,
  resolveDuplicateSlotCandidates,
  scanEligibleSlotCandidates
} from './export-antigravity-slots-scan.mjs'
import {
  executeTransactionalCanonicalExport,
  rollbackExportTransaction
} from './export-antigravity-slots-tx.mjs'

function defaultOrcaUserDataDir(platform = process.platform, env = process.env) {
  if (platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Orca')
  }
  if (platform === 'win32') {
    return join(env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Orca')
  }
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'Orca')
}

export function resolveDefaultSlotRoots({
  dataDir = defaultOrcaUserDataDir(),
  geminiDir = join(homedir(), '.gemini'),
  platform = process.platform
} = {}) {
  const primary = resolve(join(dataDir, 'agy-sessions'))
  if (platform !== 'win32') {
    return [primary]
  }
  const fallback = resolve(join(geminiDir, 'sessions'))
  const rel = relative(resolve(geminiDir), primary)
  return isAbsolute(rel) && fallback.toLowerCase() !== primary.toLowerCase()
    ? [primary, fallback]
    : [primary]
}

async function hasAnyCanonicalArtifacts(canonicalDir, convId, fsOps, childIds) {
  const paths = [
    ...DB_SUFFIXES.map((sfx) => join(canonicalDir, 'conversations', `${convId}.db${sfx}`)),
    join(canonicalDir, 'annotations', `${convId}.pbtxt`),
    join(canonicalDir, 'brain', convId),
    ...childIds.map((childId) => join(canonicalDir, 'brain', childId))
  ]
  for (const p of paths) {
    if (await statSafe(fsOps.lstat(p))) {
      return true
    }
  }
  return false
}

export async function exportAntigravitySlotsToCanonical(options) {
  const fsOps = options.fsOps ?? createDefaultFsOps()
  const platform = options.platform ?? process.platform
  const explicitCanonicalDir = options.canonicalDir ? resolve(options.canonicalDir) : null
  const extraCanonicalDirs = (options.extraCanonicalDirs ?? []).map((dir) => resolve(dir))
  const allowMissingOrigin = Boolean(options.allowMissingOrigin)
  const overrideOrigin = Boolean(options.overrideOrigin)
  const allowMissingSlotRoots = Boolean(options.allowMissingSlotRoots)
  const preferSlotDir = options.preferSlotDir ? resolve(options.preferSlotDir) : null
  const dryRun = Boolean(options.dryRun)
  const force = Boolean(options.force)
  const filterIds =
    options.conversationIds && options.conversationIds.length > 0
      ? new Set(options.conversationIds)
      : null
  const slotRoots = (options.slotRoots ?? []).map((dir) => resolve(dir))

  const foundFilterIds = new Set()
  const existingErrorConvIds = new Set()
  const plannedConvIds = new Set()
  const reportedJournalDirs = new Set()
  const supersededJournalDirs = new Set()
  const blockedJournalConvKeys = new Set()
  const pendingForceSupersedeJournals = new Map()
  const reportedHandoffPaths = new Set()
  const warnings = []
  const errors = []
  const items = []
  let exported = 0
  let overwritten = 0
  let handedOffIdentical = 0
  let recovered = 0
  let alreadyHandedOff = 0

  const recoveryState = {
    platform,
    foundFilterIds,
    existingErrorConvIds,
    reportedJournalDirs,
    blockedJournalConvKeys,
    pendingForceSupersedeJournals,
    warnings,
    errors,
    items
  }

  // Step 0: Discover relevant canonical homes BEFORE scanning active DBs and inspect/recover ONLY authorized journals.
  const discoveredHomes = new Set(
    await discoverRelevantCanonicalHomes({
      slotRoots,
      explicitCanonicalDir,
      extraCanonicalDirs,
      allowMissingSlotRoots,
      platform,
      fsOps
    })
  )
  const inspectedHomes = new Set()
  const recoverHomeOnce = async (homeDir) => {
    const normalizedHome = platform === 'win32' ? resolve(homeDir).toLowerCase() : resolve(homeDir)
    if (inspectedHomes.has(normalizedHome)) {
      return
    }
    inspectedHomes.add(normalizedHome)
    const outcomes = await recoverAuthorizedExportJournals({
      canonicalDir: homeDir,
      slotRoots,
      filterIds,
      dryRun,
      force,
      platform,
      fsOps,
      rollbackExportTransaction
    })
    recovered += applyAuthorizedRecoveryOutcomes(outcomes, recoveryState)
  }

  for (const homeDir of discoveredHomes) {
    await recoverHomeOnce(homeDir)
  }

  // Step 1: Scan active candidates using shared slot-level eligibility.
  const candidatesByConv = await scanEligibleSlotCandidates({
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
  })

  // Step 1.5: Recognize valid already-handed-off requested `--id`s before reporting missing IDs.
  if (filterIds) {
    const unfoundIds = [...filterIds].filter((id) => !foundFilterIds.has(id)).sort(compareCodePoint)
    alreadyHandedOff += await resolveAlreadyHandedOffIds({
      missingIds: unfoundIds,
      slotRoots,
      explicitCanonicalDir,
      overrideOrigin,
      allowMissingSlotRoots,
      blockedJournalConvKeys,
      reportedHandoffPaths,
      discoveredHomes,
      foundFilterIds,
      existingErrorConvIds,
      errors,
      items,
      platform,
      fsOps
    })
    const missingIds = [...filterIds].filter((id) => !foundFilterIds.has(id)).sort(compareCodePoint)
    if (missingIds.length > 0) {
      errors.push(
        `Requested conversation ID(s) not found in any eligible slot: ${missingIds.join(', ')}`
      )
    }
  }

  // Step 2: Resolve duplicate candidates across multiple slots consistently.
  const selected = resolveDuplicateSlotCandidates({
    candidatesByConv,
    preferSlotDir,
    warnings,
    errors,
    items,
    existingErrorConvIds
  })
  const skipped = items.filter((item) => item.status.startsWith('skipped-')).length

  // Step 3: Execute or dry-run each selected candidate (including identical-copy verification + handoff + retirement).
  for (const candidate of selected) {
    const {
      convId,
      slotDir,
      canonicalDir,
      homeKind,
      fingerprint: slotFp,
      extraIdenticalSlotDirs,
      supersededSlotDirs
    } = candidate
    await recoverHomeOnce(canonicalDir)
    const convKey = makeCanonicalConvKey(canonicalDir, convId, platform)
    if (blockedJournalConvKeys.has(convKey)) {
      continue
    }
    const allRetireSlotDirs = [slotDir, ...extraIdenticalSlotDirs, ...supersededSlotDirs]
    const pendingSupersedes = pendingForceSupersedeJournals.get(convKey) ?? []
    const ignoredJournalDirs = new Set()
    const supersedesJournalIds = []
    if (pendingSupersedes.length > 0) {
      const allPendingSlotsCovered = pendingSupersedes.every((pending) =>
        pending.slotDirs.every((dir) =>
          allRetireSlotDirs.some((retireDir) => sameResolvedPath(retireDir, dir, platform))
        )
      )
      if (!allPendingSlotsCovered) {
        for (const pending of pendingSupersedes) {
          pushSourceChangedRecoveryError(pending, recoveryState)
        }
        continue
      }
      const supersedesIdSet = new Set()
      for (const pending of pendingSupersedes) {
        const resolvedTxDir = resolve(pending.txDir)
        ignoredJournalDirs.add(resolvedTxDir)
        supersedesIdSet.add(pending.journalId ?? basename(resolvedTxDir))
        for (const nestedDir of pending.supersededTxDirs ?? []) {
          ignoredJournalDirs.add(resolve(nestedDir))
        }
        for (const nestedId of pending.supersedesJournalIds ?? []) {
          supersedesIdSet.add(nestedId)
        }
      }
      supersedesJournalIds.push(...[...supersedesIdSet].sort(compareCodePoint))
    }

    const recordSupersededJournals = () => {
      for (const pending of pendingSupersedes) {
        supersededJournalDirs.add(resolve(pending.txDir))
        for (const nestedDir of pending.supersededTxDirs ?? []) {
          supersededJournalDirs.add(resolve(nestedDir))
        }
        warnings.push(
          `Superseded interrupted export journal for ${convId} in ${canonicalDir} via --force overwrite.`
        )
      }
    }

    const childIds = Object.keys(slotFp.childBrainSnaps)
    const canonHasAny = await hasAnyCanonicalArtifacts(canonicalDir, convId, fsOps, childIds)
    if (canonHasAny) {
      const canonFp = await captureStoreContentFingerprint(canonicalDir, convId, fsOps, childIds, {
        excludeIndependentInDirs: { slotDir, canonicalDir }
      })
      if (contentFingerprintsEqual(slotFp, canonFp)) {
        plannedConvIds.add(convId)
        if (dryRun) {
          recordSupersededJournals()
          handedOffIdentical += 1
          items.push({
            conversationId: convId,
            slotDir,
            canonicalDir,
            homeKind,
            status: 'would-handoff-identical',
            ...(allRetireSlotDirs.length > 1 ? { retiredSlotDirs: allRetireSlotDirs } : {})
          })
          continue
        }
        const result = await executeTransactionalCanonicalExport({
          slotDir,
          canonicalDir,
          convId,
          platform,
          fsOps,
          mode: 'handoff-identical',
          wasOverwrite: false,
          extraRetireSlotDirs: extraIdenticalSlotDirs,
          supersededSlotDirs,
          ignoredJournalDirs,
          supersedesJournalIds
        })
        recordSupersededJournals()
        handedOffIdentical += 1
        items.push({
          conversationId: convId,
          slotDir,
          canonicalDir,
          homeKind,
          status: 'handed-off-identical',
          brainCopied: false,
          childBrainCount: 0,
          annotationCopied: false,
          handoffPath: result.handoffPath,
          retiredArchiveDir: result.retiredArchiveDir,
          ...(result.retiredSlotDirs.length > 1
            ? { retiredSlotDirs: result.retiredSlotDirs, handoffPaths: result.handoffPaths }
            : {})
        })
        continue
      }
      const diffs = describeFingerprintDiff(slotFp, canonFp)
      if (!force) {
        errors.push(
          `Canonical store ${canonicalDir} already contains a different copy of ${convId} (differs in: ${diffs.join(', ')}); pass --force to overwrite transactionally`
        )
        items.push({
          conversationId: convId,
          slotDir,
          canonicalDir,
          homeKind,
          status: 'conflict-canonical-exists',
          diffs
        })
        existingErrorConvIds.add(convId)
        continue
      }
    }

    const isOverwrite = canonHasAny
    plannedConvIds.add(convId)
    if (dryRun) {
      recordSupersededJournals()
      if (isOverwrite) {
        overwritten += 1
      } else {
        exported += 1
      }
      items.push({
        conversationId: convId,
        slotDir,
        canonicalDir,
        homeKind,
        status: isOverwrite ? 'would-overwrite' : 'would-export',
        ...(allRetireSlotDirs.length > 1 ? { retiredSlotDirs: allRetireSlotDirs } : {})
      })
      continue
    }

    const result = await executeTransactionalCanonicalExport({
      slotDir,
      canonicalDir,
      convId,
      platform,
      fsOps,
      mode: 'publish',
      wasOverwrite: isOverwrite,
      extraRetireSlotDirs: extraIdenticalSlotDirs,
      supersededSlotDirs,
      ignoredJournalDirs,
      supersedesJournalIds
    })
    recordSupersededJournals()
    if (isOverwrite) {
      overwritten += 1
    } else {
      exported += 1
    }
    items.push({
      conversationId: convId,
      slotDir,
      canonicalDir,
      homeKind,
      status: isOverwrite ? 'overwritten' : 'exported',
      brainCopied: result.brainCopied,
      childBrainCount: result.childBrainCount,
      annotationCopied: result.annotationCopied,
      handoffPath: result.handoffPath,
      retiredArchiveDir: result.retiredArchiveDir,
      ...(result.retiredSlotDirs.length > 1
        ? { retiredSlotDirs: result.retiredSlotDirs, handoffPaths: result.handoffPaths }
        : {})
    })
  }

  for (const pendingList of pendingForceSupersedeJournals.values()) {
    for (const pending of pendingList) {
      if (!supersededJournalDirs.has(resolve(pending.txDir))) {
        pushSourceChangedRecoveryError(pending, recoveryState)
      }
    }
  }

  // Step 4: Verify no unfinished journals remain and every downgrade handoff is consistent.
  const audit = await auditPostRunConsistency({
    slotRoots,
    discoveredHomes: [...discoveredHomes],
    explicitCanonicalDir,
    allowMissingSlotRoots,
    filterIds,
    dryRun,
    plannedConvIds,
    existingErrorConvIds,
    reportedJournalDirs,
    supersededJournalDirs,
    reportedHandoffPaths,
    platform,
    fsOps
  })
  errors.push(...audit.errors)
  items.push(...audit.items)

  return {
    canonicalDir: explicitCanonicalDir,
    targetCanonicalDirs: [...discoveredHomes].sort(),
    dryRun,
    force,
    ok: errors.length === 0,
    exported,
    overwritten,
    handedOffIdentical,
    recovered,
    alreadyHandedOff,
    skipped,
    warnings,
    errors,
    items
  }
}

export function parseExportCliArgs(argv) {
  const args = {
    slotRoots: [],
    dataDir: undefined,
    geminiDir: undefined,
    canonicalDir: undefined,
    orcaHome: false,
    allowMissingOrigin: false,
    overrideOrigin: false,
    preferSlotDir: undefined,
    conversationIds: [],
    dryRun: false,
    force: false,
    json: false,
    help: false
  }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    const nextValue = () => {
      const value = argv[++i]
      if (!value) {
        throw new Error(`Missing value for ${token}`)
      }
      return value
    }
    if (token === '--help' || token === '-h') {
      args.help = true
    } else if (token === '--dry-run') {
      args.dryRun = true
    } else if (token === '--force') {
      args.force = true
    } else if (token === '--orca-home') {
      args.orcaHome = true
    } else if (token === '--allow-missing-origin') {
      args.allowMissingOrigin = true
    } else if (token === '--override-origin') {
      args.overrideOrigin = true
    } else if (token === '--prefer-slot') {
      args.preferSlotDir = nextValue()
    } else if (token === '--json') {
      args.json = true
    } else if (token === '--slots-dir') {
      args.slotRoots.push(nextValue())
    } else if (token === '--data-dir') {
      args.dataDir = nextValue()
    } else if (token === '--gemini-dir') {
      args.geminiDir = nextValue()
    } else if (token === '--canonical-dir') {
      args.canonicalDir = nextValue()
    } else if (token === '--conversation-id' || token === '--id') {
      args.conversationIds.push(nextValue())
    } else {
      throw new Error(`Unknown argument: ${token}`)
    }
  }
  return args
}

const USAGE = [
  'Usage: node config/scripts/antigravity/export-antigravity-slots-to-canonical.mjs [options]',
  '',
  'Exports migrated Antigravity isolated-slot conversations back to their recorded canonical 0.6.0 homes.',
  'Requires quiescent/stopped Orca and Antigravity writers, validates SQLite integrity (PRAGMA quick_check),',
  'journals and rolls back pre-retirement failures, forward-recovers post-publish retirements,',
  'and writes offline handoff manifests + retires exported/identical slots.',
  '',
  'Options:',
  '  --slots-dir <path>         Slot root directory (repeatable; defaults to Orca agy-sessions)',
  '  --data-dir <path>          Orca userData directory (used to derive default slot roots)',
  '  --gemini-dir <path>        Gemini directory (default: ~/.gemini)',
  '  --canonical-dir <path>     Explicit canonical app-data dir (requires --allow-missing-origin or --override-origin)',
  '  --orca-home                Shorthand for --canonical-dir <gemini-dir>/antigravity-acp',
  '  --allow-missing-origin     Allow exporting legacy slots lacking .orca-slot-origin.json to --canonical-dir',
  '  --override-origin          Override recorded per-slot canonical home with --canonical-dir',
  '  --prefer-slot <path>       Explicitly choose winning slot path when multiple slots hold conflicting copies',
  '  --conversation-id, --id    Export only the given conversation ID (repeatable; fails if not found)',
  '  --dry-run                  Print planned actions without writing files',
  '  --force                    Overwrite differing canonical copies transactionally',
  '  --json                     Print machine-readable JSON summary',
  '  -h, --help                 Show this help message'
].join('\n')

export async function main(argv = process.argv.slice(2)) {
  let parsed
  try {
    parsed = parseExportCliArgs(argv)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 1
  }
  if (parsed.help) {
    console.log(USAGE)
    return 0
  }
  const geminiDir = parsed.geminiDir ? resolve(parsed.geminiDir) : join(homedir(), '.gemini')
  const canonicalDir = parsed.canonicalDir
    ? resolve(parsed.canonicalDir)
    : parsed.orcaHome
      ? join(geminiDir, 'antigravity-acp')
      : undefined
  const usingDefaultRoots = parsed.slotRoots.length === 0
  const slotRoots = usingDefaultRoots
    ? resolveDefaultSlotRoots({ dataDir: parsed.dataDir, geminiDir })
    : parsed.slotRoots
  const extraCanonicalDirs = []
  if (parsed.geminiDir || usingDefaultRoots) {
    extraCanonicalDirs.push(join(geminiDir, 'antigravity-cli'), join(geminiDir, 'antigravity-acp'))
  }
  if (parsed.dataDir || usingDefaultRoots) {
    const resolvedDataDir = parsed.dataDir ? resolve(parsed.dataDir) : defaultOrcaUserDataDir()
    extraCanonicalDirs.push(
      join(resolvedDataDir, 'antigravity-agy-chat', 'antigravity-acp'),
      join(resolvedDataDir, 'antigravity-chat', 'antigravity-acp')
    )
  }
  try {
    const summary = await exportAntigravitySlotsToCanonical({
      slotRoots,
      canonicalDir,
      extraCanonicalDirs,
      allowMissingOrigin: parsed.allowMissingOrigin,
      overrideOrigin: parsed.overrideOrigin,
      allowMissingSlotRoots: usingDefaultRoots,
      preferSlotDir: parsed.preferSlotDir,
      conversationIds: parsed.conversationIds,
      dryRun: parsed.dryRun,
      force: parsed.force
    })
    if (parsed.json) {
      console.log(JSON.stringify(summary, null, 2))
    } else {
      const mode = summary.dryRun ? ' [dry-run]' : ''
      console.log(
        `Antigravity slot export${mode}: exported=${summary.exported} overwritten=${summary.overwritten} handedOffIdentical=${summary.handedOffIdentical} recovered=${summary.recovered} alreadyHandedOff=${summary.alreadyHandedOff} skipped=${summary.skipped} errors=${summary.errors.length}`
      )
      for (const warning of summary.warnings) {
        console.warn(`Warning: ${warning}`)
      }
      for (const err of summary.errors) {
        console.error(`Error: ${err}`)
      }
      for (const item of summary.items) {
        const dest = item.canonicalDir ? ` -> ${item.canonicalDir}` : ''
        console.log(`  ${item.status}: ${item.conversationId} (${item.slotDir ?? ''}${dest})`)
      }
    }
    return summary.ok ? 0 : 1
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2))
}
