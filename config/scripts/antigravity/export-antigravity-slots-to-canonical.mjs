#!/usr/bin/env node
// Exports migrated Antigravity isolated-slot conversations (DB + sidecars + brain + annotations)
// back to 0.6.0's canonical store so intentional binary downgrades remain resumable.

import { createHash, randomUUID } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import * as fs from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

const DB_SUFFIXES = ['', '-wal', '-shm', '-journal']
const SAFE_CONV_ID = /^[A-Za-z0-9._-]+$/

const hasCode = (error, ...codes) =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  codes.includes(String(error.code))

const statSafe = (promise) =>
  promise.catch((error) => (hasCode(error, 'ENOENT', 'ENOTDIR') ? null : Promise.reject(error)))

function isSafeConversationId(id) {
  return (
    typeof id === 'string' && id.length > 0 && id !== '.' && id !== '..' && SAFE_CONV_ID.test(id)
  )
}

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

async function hashFileSha256(filePath) {
  const st = await statSafe(fs.lstat(filePath))
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    return null
  }
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', (error) => {
      if (hasCode(error, 'ENOENT', 'ENOTDIR')) {
        resolveHash(null)
        return
      }
      rejectHash(error)
    })
    stream.on('end', () => resolveHash(hash.digest('hex')))
  })
}

async function dbFreshnessMs(storeDir, convId) {
  let latest = -1
  let hasMain = false
  for (const sfx of DB_SUFFIXES) {
    const st = await statSafe(fs.lstat(join(storeDir, 'conversations', `${convId}.db${sfx}`)))
    if (!st || st.isSymbolicLink() || !st.isFile()) {
      continue
    }
    if (sfx === '') {
      hasMain = true
    }
    latest = Math.max(latest, st.mtimeMs)
  }
  return hasMain ? latest : null
}

async function isUncommittedNonDivergedMigration(slotDir, convId) {
  const markerPath = join(slotDir, 'conversations', `${convId}.db.migrating`)
  const markerStat = await statSafe(fs.lstat(markerPath))
  if (!markerStat) {
    return false
  }
  const raw = await fs.readFile(markerPath, 'utf8').catch(() => null)
  if (!raw) {
    return true
  }
  try {
    const parsed = JSON.parse(raw)
    if (
      parsed?.version !== 1 ||
      parsed?.stage !== 'staged' ||
      typeof parsed.destDbSnap !== 'string'
    ) {
      return true
    }
    const dbFingerprint = (
      await Promise.all(
        DB_SUFFIXES.map(async (s) => {
          const digest = await hashFileSha256(join(slotDir, 'conversations', `${convId}.db${s}`))
          return digest ? `${s}:${digest}` : `${s}:-`
        })
      )
    ).join('|')
    const annotationDigest = await hashFileSha256(join(slotDir, 'annotations', `${convId}.pbtxt`))
    return dbFingerprint === parsed.destDbSnap && annotationDigest === parsed.destAnnotationSnap
  } catch {
    return true
  }
}

async function collectChildBrainIds(brainRoot, convId) {
  const childIds = new Set()
  const subagentsDir = join(brainRoot, convId, '.system_generated', 'subagents')
  const subs = await fs.readdir(subagentsDir, { withFileTypes: true }).catch(() => [])
  for (const entry of subs) {
    if (entry.isFile() && entry.name.endsWith('.json')) {
      const id = entry.name.slice(0, -5)
      if (id !== convId && isSafeConversationId(id)) {
        childIds.add(id)
      }
    }
  }
  const swarmPath = join(brainRoot, convId, '.system_generated', 'swarm', 'members.json')
  const swarmRaw = await fs.readFile(swarmPath, 'utf8').catch(() => null)
  if (swarmRaw) {
    try {
      const parsed = JSON.parse(swarmRaw)
      const members = parsed && typeof parsed === 'object' ? parsed.members : null
      if (members && typeof members === 'object') {
        for (const value of Object.values(members)) {
          const id = value && typeof value === 'object' ? value.conversation_id : null
          if (typeof id === 'string' && id !== convId && isSafeConversationId(id)) {
            childIds.add(id)
          }
        }
      }
    } catch {
      // Ignore malformed swarm metadata; root brain still exports.
    }
  }
  return [...childIds].sort()
}

/** Cross-drive safe atomic copy of a single regular file into destination directory. */
async function copyFileAtomicCrossDrive(srcPath, dstPath, platform) {
  const st = await statSafe(fs.lstat(srcPath))
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    return false
  }
  await fs.mkdir(dirname(dstPath), { recursive: true, mode: 0o700 })
  const tmpPath = `${dstPath}.${process.pid}-${randomUUID()}.export-tmp`
  try {
    await fs.copyFile(srcPath, tmpPath, constants.COPYFILE_EXCL)
    if (platform !== 'win32') {
      await fs.chmod(tmpPath, 0o600)
    }
    await fs.utimes(tmpPath, st.atime, st.mtime)
    await fs.rename(tmpPath, dstPath)
    return true
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined)
    throw error
  }
}

/** Cross-drive safe recursive tree copy (skips symlinks), then atomic same-directory publish. */
async function copyTreeCrossDrive(srcDir, dstDir, platform) {
  const srcStat = await statSafe(fs.lstat(srcDir))
  if (!srcStat || srcStat.isSymbolicLink() || !srcStat.isDirectory()) {
    return false
  }
  const parentDir = dirname(dstDir)
  await fs.mkdir(parentDir, { recursive: true, mode: 0o700 })
  const tag = `${process.pid}-${randomUUID()}`
  const tmpDir = join(parentDir, `.export-brain-${tag}`)
  const backupOld = join(parentDir, `.export-brain-old-${tag}`)
  const copyRecursive = async (from, to) => {
    await fs.mkdir(to, { recursive: true, mode: 0o700 })
    const entries = await fs.readdir(from, { withFileTypes: true })
    for (const entry of entries) {
      const srcEntry = join(from, entry.name)
      const dstEntry = join(to, entry.name)
      const st = await statSafe(fs.lstat(srcEntry))
      if (!st || st.isSymbolicLink()) {
        continue
      }
      if (st.isDirectory()) {
        await copyRecursive(srcEntry, dstEntry)
      } else if (st.isFile()) {
        await fs.copyFile(srcEntry, dstEntry, constants.COPYFILE_EXCL)
        if (platform !== 'win32') {
          await fs.chmod(dstEntry, 0o600)
        }
        await fs.utimes(dstEntry, st.atime, st.mtime).catch(() => undefined)
      }
    }
  }
  let movedOld = false
  try {
    await copyRecursive(srcDir, tmpDir)
    if (await statSafe(fs.lstat(dstDir))) {
      await fs.rename(dstDir, backupOld)
      movedOld = true
    }
    await fs.rename(tmpDir, dstDir)
    if (movedOld) {
      await fs.rm(backupOld, { recursive: true, force: true }).catch(() => undefined)
    }
    return true
  } catch (error) {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined)
    if (movedOld && !(await statSafe(fs.lstat(dstDir)))) {
      await fs.rename(backupOld, dstDir).catch(() => undefined)
    }
    throw error
  }
}

async function copyConversationDbSet(slotDir, canonicalDir, convId, platform) {
  const convDir = join(canonicalDir, 'conversations')
  await fs.mkdir(convDir, { recursive: true, mode: 0o700 })
  const tag = `${process.pid}-${randomUUID()}.export-tmp`
  const staged = []
  try {
    for (const sfx of DB_SUFFIXES) {
      const src = join(slotDir, 'conversations', `${convId}.db${sfx}`)
      const st = await statSafe(fs.lstat(src))
      if (!st || st.isSymbolicLink() || !st.isFile()) {
        if (sfx === '') {
          throw new Error(`Missing conversation database: ${src}`)
        }
        continue
      }
      const tmp = join(convDir, `${convId}.db${sfx}.${tag}`)
      await fs.copyFile(src, tmp, constants.COPYFILE_EXCL)
      if (platform !== 'win32') {
        await fs.chmod(tmp, 0o600)
      }
      await fs.utimes(tmp, st.atime, st.mtime)
      staged.push({ sfx, tmp, dst: join(convDir, `${convId}.db${sfx}`) })
    }
    const present = new Set(staged.map((item) => item.sfx))
    for (const sfx of DB_SUFFIXES) {
      if (sfx !== '' && !present.has(sfx)) {
        await fs.rm(join(convDir, `${convId}.db${sfx}`), { force: true })
      }
    }
    for (const item of staged) {
      if (item.sfx !== '') {
        await fs.rename(item.tmp, item.dst)
      }
    }
    const main = staged.find((item) => item.sfx === '')
    if (main) {
      await fs.rename(main.tmp, main.dst)
    }
  } catch (error) {
    await Promise.all(staged.map((item) => fs.rm(item.tmp, { force: true }).catch(() => undefined)))
    throw error
  }
}

export async function exportAntigravitySlotsToCanonical(options) {
  const platform = options.platform ?? process.platform
  const canonicalDir = resolve(options.canonicalDir)
  const dryRun = Boolean(options.dryRun)
  const force = Boolean(options.force)
  const filterIds =
    options.conversationIds && options.conversationIds.length > 0
      ? new Set(options.conversationIds)
      : null
  const slotRoots = (options.slotRoots ?? []).map((dir) => resolve(dir))

  const selectedByConv = new Map()
  const warnings = []
  const items = []

  for (const root of slotRoots) {
    const slotEntries = await fs.readdir(root, { withFileTypes: true }).catch(() => [])
    for (const slotEntry of slotEntries) {
      if (!slotEntry.isDirectory()) {
        continue
      }
      const slotDir = join(root, slotEntry.name)
      if (resolve(slotDir) === canonicalDir) {
        continue
      }
      const convEntries = await fs
        .readdir(join(slotDir, 'conversations'), { withFileTypes: true })
        .catch(() => [])
      for (const convEntry of convEntries) {
        if (!convEntry.isFile() || !convEntry.name.endsWith('.db')) {
          continue
        }
        const convId = convEntry.name.slice(0, -3)
        if (!isSafeConversationId(convId) || (filterIds && !filterIds.has(convId))) {
          continue
        }
        if (await isUncommittedNonDivergedMigration(slotDir, convId)) {
          items.push({ conversationId: convId, slotDir, status: 'skipped-migrating' })
          continue
        }
        const slotMtimeMs = await dbFreshnessMs(slotDir, convId)
        if (slotMtimeMs === null) {
          continue
        }
        const existing = selectedByConv.get(convId)
        if (!existing) {
          selectedByConv.set(convId, { convId, slotDir, slotMtimeMs })
        } else if (slotMtimeMs > existing.slotMtimeMs) {
          warnings.push(
            `Conversation ${convId} found in multiple slots; selecting newer slot ${slotDir} over ${existing.slotDir}`
          )
          selectedByConv.set(convId, { convId, slotDir, slotMtimeMs })
        } else {
          warnings.push(
            `Conversation ${convId} found in multiple slots; keeping ${existing.slotDir} over ${slotDir}`
          )
        }
      }
    }
  }

  let exported = 0
  let overwritten = 0
  let skipped = items.length

  const ordered = [...selectedByConv.values()].sort((a, b) => a.convId.localeCompare(b.convId))
  for (const candidate of ordered) {
    const { convId, slotDir, slotMtimeMs } = candidate
    const canonicalMtimeMs = await dbFreshnessMs(canonicalDir, convId)
    if (canonicalMtimeMs !== null && canonicalMtimeMs >= slotMtimeMs && !force) {
      skipped += 1
      items.push({
        conversationId: convId,
        slotDir,
        status: 'skipped-canonical-newer',
        canonicalMtimeMs,
        slotMtimeMs
      })
      continue
    }
    const isOverwrite = canonicalMtimeMs !== null
    if (dryRun) {
      if (isOverwrite) {
        overwritten += 1
      } else {
        exported += 1
      }
      items.push({
        conversationId: convId,
        slotDir,
        status: isOverwrite ? 'would-overwrite' : 'would-export',
        ...(canonicalMtimeMs !== null ? { canonicalMtimeMs } : {}),
        slotMtimeMs
      })
      continue
    }
    const brainCopied = await copyTreeCrossDrive(
      join(slotDir, 'brain', convId),
      join(canonicalDir, 'brain', convId),
      platform
    )
    const childBrainIds = brainCopied
      ? await collectChildBrainIds(join(slotDir, 'brain'), convId)
      : []
    for (const childId of childBrainIds) {
      await copyTreeCrossDrive(
        join(slotDir, 'brain', childId),
        join(canonicalDir, 'brain', childId),
        platform
      )
    }
    const annotationCopied = await copyFileAtomicCrossDrive(
      join(slotDir, 'annotations', `${convId}.pbtxt`),
      join(canonicalDir, 'annotations', `${convId}.pbtxt`),
      platform
    )
    await copyConversationDbSet(slotDir, canonicalDir, convId, platform)
    if (isOverwrite) {
      overwritten += 1
    } else {
      exported += 1
    }
    items.push({
      conversationId: convId,
      slotDir,
      status: isOverwrite ? 'overwritten' : 'exported',
      brainCopied,
      childBrainCount: childBrainIds.length,
      annotationCopied,
      ...(canonicalMtimeMs !== null ? { canonicalMtimeMs } : {}),
      slotMtimeMs
    })
  }

  return { canonicalDir, dryRun, force, exported, overwritten, skipped, warnings, items }
}

export function parseExportCliArgs(argv) {
  const args = {
    slotRoots: [],
    dataDir: undefined,
    geminiDir: undefined,
    canonicalDir: undefined,
    orcaHome: false,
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
    } else if (token === '--conversation-id') {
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
  'Exports migrated Antigravity isolated-slot conversations back to canonical 0.6.0 storage.',
  'Refuses to overwrite newer or equal canonical databases unless --force is passed.',
  '',
  'Options:',
  '  --slots-dir <path>         Slot root directory (repeatable; defaults to Orca agy-sessions)',
  '  --data-dir <path>          Orca userData directory (used to derive default slot roots)',
  '  --gemini-dir <path>        Gemini directory (default: ~/.gemini)',
  '  --canonical-dir <path>     Canonical app-data dir (default: <gemini-dir>/antigravity-cli)',
  '  --orca-home                Target <gemini-dir>/antigravity-acp instead of antigravity-cli',
  '  --conversation-id <id>     Export only the given conversation ID (repeatable)',
  '  --dry-run                  Print planned actions without writing files',
  '  --force                    Overwrite newer or equal canonical databases',
  '  --json                     Print machine-readable JSON summary',
  '  -h, --help                 Show this help message'
].join('\n')

export async function main(argv = process.argv.slice(2)) {
  const parsed = parseExportCliArgs(argv)
  if (parsed.help) {
    console.log(USAGE)
    return 0
  }
  const geminiDir = parsed.geminiDir ? resolve(parsed.geminiDir) : join(homedir(), '.gemini')
  const canonicalDir = parsed.canonicalDir
    ? resolve(parsed.canonicalDir)
    : join(geminiDir, parsed.orcaHome ? 'antigravity-acp' : 'antigravity-cli')
  const slotRoots =
    parsed.slotRoots.length > 0
      ? parsed.slotRoots
      : resolveDefaultSlotRoots({ dataDir: parsed.dataDir, geminiDir })
  const summary = await exportAntigravitySlotsToCanonical({
    slotRoots,
    canonicalDir,
    conversationIds: parsed.conversationIds,
    dryRun: parsed.dryRun,
    force: parsed.force
  })
  if (parsed.json) {
    console.log(JSON.stringify(summary, null, 2))
  } else {
    const mode = summary.dryRun ? ' [dry-run]' : ''
    console.log(
      `Antigravity slot export${mode} -> ${summary.canonicalDir}: exported=${summary.exported} overwritten=${summary.overwritten} skipped=${summary.skipped}`
    )
    for (const warning of summary.warnings) {
      console.warn(`Warning: ${warning}`)
    }
    for (const item of summary.items) {
      console.log(`  ${item.status}: ${item.conversationId} (${item.slotDir})`)
    }
  }
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2))
}
