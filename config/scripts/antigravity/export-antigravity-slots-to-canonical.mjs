#!/usr/bin/env node
// Exports migrated Antigravity isolated-slot conversations (DB + sidecars + brain + annotations)
// back to their exact recorded canonical 0.6.0 homes with transactional rollback, SQLite validation,
// and offline downgrade-to-reupgrade handoff manifests.

import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import {
  DB_SUFFIXES,
  SLOT_ORIGIN_FILE,
  captureStoreContentFingerprint,
  classifySlotMigrationMarker,
  contentFingerprintsEqual,
  createDefaultFsOps,
  describeFingerprintDiff,
  hasCode,
  isSafeConversationId,
  readCopyInProgressSourceId,
  readSlotOriginStrict,
  statSafe
} from './export-antigravity-slots-fingerprint.mjs'
import {
  executeTransactionalCanonicalExport,
  recoverInterruptedExportJournals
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

function isTemporarySlotFolderName(name) {
  return name.startsWith('.') || name.startsWith('copy-')
}

export async function exportAntigravitySlotsToCanonical(options) {
  const fsOps = options.fsOps ?? createDefaultFsOps()
  const platform = options.platform ?? process.platform
  const explicitCanonicalDir = options.canonicalDir ? resolve(options.canonicalDir) : null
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

  const candidatesByConv = new Map()
  const foundFilterIds = new Set()
  const warnings = []
  const errors = []
  const items = []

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
      const copyInProgressId = await readCopyInProgressSourceId(slotDir, fsOps)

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
        // Strictly exclude temporary / work-in-progress files (`.orca-fork-*.db`, `copy-*.db`, `*.tmp.db`, etc.).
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
        if (copyInProgressId === '*' || copyInProgressId === convId) {
          items.push({
            conversationId: convId,
            slotDir,
            status: 'skipped-copy-in-progress'
          })
          continue
        }

        // Resolve target canonical home strictly from per-slot origin metadata (never silently mix homes).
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
              slotDir,
              canonicalDir: origin.canonicalAppDataDir,
              status: 'error-origin-mismatch'
            })
            foundFilterIds.add(convId)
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
            slotDir,
            status: 'error-missing-origin'
          })
          foundFilterIds.add(convId)
          continue
        }

        foundFilterIds.add(convId)
        const markerStatus = await classifySlotMigrationMarker(slotDir, convId, fsOps)
        if (markerStatus.state === 'unchanged') {
          items.push({
            conversationId: convId,
            slotDir,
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
            slotDir,
            canonicalDir: targetCanonicalDir,
            status: 'error-unknown-migration',
            reason: markerStatus.reason
          })
          continue
        }

        const fingerprint = await captureStoreContentFingerprint(slotDir, convId, fsOps)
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

  if (filterIds) {
    const missingIds = [...filterIds].filter((id) => !foundFilterIds.has(id)).sort()
    if (missingIds.length > 0) {
      errors.push(
        `Requested conversation ID(s) not found in any eligible slot: ${missingIds.join(', ')}`
      )
    }
  }

  // Resolve duplicate candidates across multiple slots without relying on SHM/mtime heuristics.
  const selected = []
  for (const [convId, list] of [...candidatesByConv.entries()].sort(([a], [b]) =>
    a.localeCompare(b)
  )) {
    if (list.length === 1) {
      selected.push(list[0])
      continue
    }
    const allSameTarget = list.every((c) => c.canonicalDir === list[0].canonicalDir)
    const allIdentical =
      allSameTarget &&
      list.every((c) => contentFingerprintsEqual(c.fingerprint, list[0].fingerprint))
    if (allIdentical) {
      warnings.push(
        `Conversation ${convId} appears identically in ${list.length} slots; exporting from ${list[0].slotDir}`
      )
      selected.push(list[0])
      continue
    }
    const preferred = preferSlotDir ? list.find((c) => c.slotDir === preferSlotDir) : undefined
    if (preferred) {
      selected.push(preferred)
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
  }

  let exported = 0
  let overwritten = 0
  let skipped = items.filter((item) => item.status.startsWith('skipped-')).length

  // Pre-recover any interrupted prior journals for each target canonical home before inspecting/exporting.
  const targetHomes = new Set(selected.map((c) => c.canonicalDir))
  if (!dryRun) {
    for (const homeDir of targetHomes) {
      await recoverInterruptedExportJournals(homeDir, platform, fsOps)
    }
  }

  for (const candidate of selected) {
    const { convId, slotDir, canonicalDir, homeKind, fingerprint: slotFp } = candidate
    const childIds = Object.keys(slotFp.childBrainSnaps)
    const canonHasAny = await hasAnyCanonicalArtifacts(canonicalDir, convId, fsOps, childIds)
    if (canonHasAny) {
      const canonFp = await captureStoreContentFingerprint(canonicalDir, convId, fsOps, childIds)
      if (contentFingerprintsEqual(slotFp, canonFp)) {
        skipped += 1
        items.push({
          conversationId: convId,
          slotDir,
          canonicalDir,
          homeKind,
          status: 'skipped-identical'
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
        continue
      }
    }

    const isOverwrite = canonHasAny
    if (dryRun) {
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
        status: isOverwrite ? 'would-overwrite' : 'would-export'
      })
      continue
    }

    const result = await executeTransactionalCanonicalExport({
      slotDir,
      canonicalDir,
      convId,
      platform,
      fsOps
    })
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
      retiredArchiveDir: result.retiredArchiveDir
    })
  }

  return {
    canonicalDir: explicitCanonicalDir,
    targetCanonicalDirs: [...targetHomes].sort(),
    dryRun,
    force,
    ok: errors.length === 0,
    exported,
    overwritten,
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
  'journals and rolls back completely on failure, and writes offline handoff manifests + retires exported slots.',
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
  try {
    const summary = await exportAntigravitySlotsToCanonical({
      slotRoots,
      canonicalDir,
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
        `Antigravity slot export${mode}: exported=${summary.exported} overwritten=${summary.overwritten} skipped=${summary.skipped} errors=${summary.errors.length}`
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
