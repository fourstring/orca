import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import {
  DOWNGRADE_HANDOFFS_DIR,
  SLOT_ORIGIN_FILE,
  createDefaultFsOps
} from './export-antigravity-slots-tx.mjs'

export async function makeSlotExportFixture(prefix, trackedDirs) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  trackedDirs.push(root)
  const slotsRoot = join(root, 'agy-sessions')
  const googleCanonical = join(root, 'google-home', '.gemini', 'antigravity-cli')
  const orcaCanonical = join(root, 'orca-home', 'antigravity-acp')
  await mkdir(slotsRoot, { recursive: true })
  await mkdir(googleCanonical, { recursive: true })
  await mkdir(orcaCanonical, { recursive: true })
  return { root, slotsRoot, googleCanonical, orcaCanonical }
}

export async function writeSlotOrigin(slotDir, canonicalAppDataDir, isOrcaOwnedHome, extras = {}) {
  await mkdir(slotDir, { recursive: true })
  await writeFile(
    join(slotDir, SLOT_ORIGIN_FILE),
    JSON.stringify(
      {
        version: 1,
        canonicalAppDataDir: resolve(canonicalAppDataDir),
        geminiDir: resolve(join(canonicalAppDataDir, '..')),
        homeKind: isOrcaOwnedHome ? 'orca-owned' : 'google-canonical',
        isOrcaOwnedHome,
        committedConversationIds: [],
        updatedAt: '2026-12-20T00:00:00.000Z',
        ...extras
      },
      null,
      2
    )
  )
}

/** Creates a real SQLite conversation DB; when `keepWal` is true, keeps an uncheckpointed WAL sidecar on disk. */
export async function createSqliteConversationDb(
  storeDir,
  convId,
  turns,
  { keepWal = false } = {}
) {
  const convDir = join(storeDir, 'conversations')
  await mkdir(convDir, { recursive: true })
  const dbPath = join(convDir, `${convId}.db`)
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('CREATE TABLE IF NOT EXISTS turns (seq INTEGER PRIMARY KEY, body TEXT NOT NULL)')
    const insert = db.prepare('INSERT OR REPLACE INTO turns (seq, body) VALUES (?, ?)')
    if (keepWal) {
      db.exec('PRAGMA journal_mode = WAL')
      db.exec('PRAGMA wal_autocheckpoint = 0')
      for (let i = 0; i < turns.length; i += 1) {
        insert.run(i + 1, turns[i])
      }
      const mainBytes = await readFile(dbPath)
      const walBytes = await readFile(`${dbPath}-wal`).catch(() => null)
      db.close()
      await writeFile(dbPath, mainBytes)
      if (walBytes && walBytes.length > 0) {
        await writeFile(`${dbPath}-wal`, walBytes)
      }
      return dbPath
    }
    for (let i = 0; i < turns.length; i += 1) {
      insert.run(i + 1, turns[i])
    }
  } finally {
    try {
      db.close()
    } catch {
      // Already closed in keepWal branch.
    }
  }
  return dbPath
}

export function readSqliteTurnsStrict(dbPath) {
  const db = new DatabaseSync(dbPath)
  try {
    const check = db.prepare('PRAGMA quick_check').all()
    if (!Array.isArray(check) || check.length !== 1 || check[0]?.quick_check !== 'ok') {
      throw new Error(`PRAGMA quick_check failed for ${dbPath}: ${JSON.stringify(check)}`)
    }
    return db
      .prepare('SELECT body FROM turns ORDER BY seq')
      .all()
      .map((row) => String(row.body))
  } finally {
    db.close()
  }
}

export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

export function spawnCrashBeforeHandoffRename({
  driverPath,
  slotRoots,
  handoffPath,
  preferSlotDir
}) {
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

export async function seedCrashedN01Slot({
  root,
  slotsRoot,
  canonicalDir,
  slotName,
  convId,
  turns = ['H4'],
  annotation = null,
  driverName
}) {
  const slotDir = join(slotsRoot, slotName)
  const handoffPath = join(slotDir, DOWNGRADE_HANDOFFS_DIR, `${convId}.json`)
  const annPath = join(slotDir, 'annotations', `${convId}.pbtxt`)
  await writeSlotOrigin(slotDir, canonicalDir, false)
  await createSqliteConversationDb(slotDir, convId, turns)
  if (annotation !== null) {
    await mkdir(join(slotDir, 'annotations'), { recursive: true })
    await writeFile(annPath, annotation)
  }
  const crashed = await spawnCrashBeforeHandoffRename({
    driverPath: join(root, driverName),
    slotRoots: [slotsRoot],
    handoffPath
  })
  return { slotDir, handoffPath, annPath, crashed }
}

export function createFailOnceFsOps(op, matchPath, code = 'EPERM') {
  const baseFs = createDefaultFsOps()
  const target = resolve(matchPath)
  const state = { triggered: false }
  const fsOps = {
    ...baseFs,
    [op]: async (...args) => {
      if (!state.triggered && resolve(args[0]) === target) {
        state.triggered = true
        const err = new Error(`${code}: injected ${op} failure for ${target}`)
        err.code = code
        throw err
      }
      return baseFs[op](...args)
    }
  }
  return { fsOps, state }
}
