// Snapshot fingerprinting and `.db.migrating` marker codec for recoverable Antigravity slot migration.

import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import {
  antigravitySwarmMembersPath,
  isSafeAntigravityConversationId
} from './antigravity-brain-paths'
import { readSwarmMembersFile } from './antigravity-swarm-members'

export const ANTIGRAVITY_DB_SUFFIXES = ['', '-wal', '-shm', '-journal'] as const

export const hasFsCode = (e: unknown, ...codes: readonly string[]): boolean =>
  typeof e === 'object' && e !== null && 'code' in e && codes.includes(String(e.code))

export const statSafe = <T>(p: Promise<T>): Promise<T | null> =>
  p.catch((e: unknown) => (hasFsCode(e, 'ENOENT', 'ENOTDIR') ? null : Promise.reject(e)))

export const antigravityAnnotationPath = (storeDir: string, convId: string): string =>
  join(storeDir, 'annotations', `${convId}.pbtxt`)

export async function snapAntigravityDb(dir: string, id: string): Promise<string> {
  return (
    await Promise.all(
      ANTIGRAVITY_DB_SUFFIXES.map(async (s) => {
        const st = await statSafe(
          fs.lstat(join(dir, 'conversations', `${id}.db${s}`), { bigint: true })
        )
        return st?.isFile() ? `${s}:${st.size}:${st.mtimeNs}:${st.ino}` : `${s}:-`
      })
    )
  ).join('|')
}

export async function snapAntigravityFile(filePath: string): Promise<string | null> {
  const st = await statSafe(fs.lstat(filePath, { bigint: true }))
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    return null
  }
  return `f:${st.size}:${st.mtimeNs}:${st.ino}`
}

export async function snapAntigravityTree(
  dir: string,
  assertCurrent?: () => void
): Promise<string | null> {
  if (!(await statSafe(fs.lstat(dir)))?.isDirectory()) {
    return null
  }
  const lines: string[] = []
  const walk = async (cur: string, rel: string): Promise<void> => {
    assertCurrent?.()
    const entries = (await fs.readdir(cur, { withFileTypes: true }).catch(() => [])).sort((a, b) =>
      a.name.localeCompare(b.name)
    )
    for (const e of entries) {
      assertCurrent?.()
      const full = join(cur, e.name)
      const nextRel = rel ? `${rel}/${e.name}` : e.name
      const st = await statSafe(fs.lstat(full, { bigint: true }))
      if (!st || st.isSymbolicLink()) {
        continue
      }
      if (st.isDirectory()) {
        lines.push(`d:${nextRel}`)
        await walk(full, nextRel)
      } else if (st.isFile()) {
        lines.push(`f:${nextRel}:${st.size}:${st.mtimeNs}:${st.ino}`)
      }
    }
  }
  await walk(dir, '')
  return lines.join('\n')
}

export async function collectAntigravityChildBrainIds(
  brainRoot: string,
  convId: string
): Promise<string[]> {
  const childIds = new Set<string>()
  const subs = await fs
    .readdir(join(brainRoot, convId, '.system_generated', 'subagents'), { withFileTypes: true })
    .catch(() => [])
  for (const e of subs) {
    if (e.isFile() && e.name.endsWith('.json')) {
      childIds.add(e.name.slice(0, -5))
    }
  }
  const swarm = await readSwarmMembersFile(
    antigravitySwarmMembersPath(brainRoot, convId),
    { mtimeMs: -1, size: -1 },
    true
  ).catch(() => null)
  for (const m of swarm && 'members' in swarm ? swarm.members : []) {
    childIds.add(m.id)
  }
  return [...childIds].filter((id) => id !== convId && isSafeAntigravityConversationId(id))
}

export type StagedAntigravityMigrationMarker =
  | { version: 1; stage: 'staging' }
  | {
      version: 1
      stage: 'staged'
      destDbSnap: string
      destBrainSnap: string | null
      destAnnotationSnap: string | null
    }

export async function writeStagedAntigravityMarker(
  markerPath: string,
  marker: StagedAntigravityMigrationMarker,
  tag = `${process.pid}-${randomUUID()}.tmp`
): Promise<void> {
  const markerTmp = `${markerPath}.${tag}`
  await fs.writeFile(markerTmp, JSON.stringify(marker), { flag: 'wx', mode: 0o600 })
  await fs.rename(markerTmp, markerPath).catch(async (error) => {
    await fs.rm(markerTmp, { force: true }).catch(() => undefined)
    throw error
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export async function readStagedAntigravityMarker(
  markerPath: string
): Promise<StagedAntigravityMigrationMarker | null> {
  const raw = await fs.readFile(markerPath, 'utf8').catch(() => null)
  if (!raw) {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) {
      return null
    }
    if (parsed.version !== 1) {
      return null
    }
    if (parsed.stage === 'staging') {
      return { version: 1, stage: 'staging' }
    }
    if (
      parsed.stage === 'staged' &&
      typeof parsed.destDbSnap === 'string' &&
      (typeof parsed.destBrainSnap === 'string' || parsed.destBrainSnap === null) &&
      (typeof parsed.destAnnotationSnap === 'string' || parsed.destAnnotationSnap === null)
    ) {
      return {
        version: 1,
        stage: 'staged',
        destDbSnap: parsed.destDbSnap,
        destBrainSnap: parsed.destBrainSnap,
        destAnnotationSnap: parsed.destAnnotationSnap
      }
    }
    return null
  } catch {
    return null
  }
}

async function hashFileSha256(filePath: string): Promise<string | null> {
  const st = await statSafe(fs.lstat(filePath))
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    return null
  }
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', (error) => {
      if (hasFsCode(error, 'ENOENT', 'ENOTDIR')) {
        resolveHash(null)
        return
      }
      rejectHash(error)
    })
    stream.on('end', () => resolveHash(hash.digest('hex')))
  })
}

async function fingerprintDbFiles(dir: string, id: string): Promise<string> {
  return (
    await Promise.all(
      ANTIGRAVITY_DB_SUFFIXES.map(async (s) => {
        const full = join(dir, 'conversations', `${id}.db${s}`)
        const digest = await hashFileSha256(full)
        return digest ? `${s}:${digest}` : `${s}:-`
      })
    )
  ).join('|')
}

async function fingerprintTree(dir: string, assertCurrent?: () => void): Promise<string | null> {
  if (!(await statSafe(fs.lstat(dir)))?.isDirectory()) {
    return null
  }
  const lines: string[] = []
  const walk = async (cur: string, rel: string): Promise<void> => {
    assertCurrent?.()
    const entries = (await fs.readdir(cur, { withFileTypes: true }).catch(() => [])).sort((a, b) =>
      a.name.localeCompare(b.name)
    )
    for (const e of entries) {
      assertCurrent?.()
      const full = join(cur, e.name)
      const nextRel = rel ? `${rel}/${e.name}` : e.name
      const st = await statSafe(fs.lstat(full, { bigint: true }))
      if (!st || st.isSymbolicLink()) {
        continue
      }
      if (st.isDirectory()) {
        lines.push(`d:${nextRel}`)
        await walk(full, nextRel)
      } else if (st.isFile()) {
        const digest = await hashFileSha256(full)
        lines.push(`f:${nextRel}:${st.size}:${digest ?? '-'}`)
      }
    }
  }
  await walk(dir, '')
  return lines.join('\n')
}

export async function captureStagedSlotSnapshot(
  slotDir: string,
  convId: string,
  assertCurrent?: () => void
): Promise<Extract<StagedAntigravityMigrationMarker, { stage: 'staged' }>> {
  const [destDbSnap, destBrainSnap, destAnnotationSnap] = await Promise.all([
    fingerprintDbFiles(slotDir, convId),
    fingerprintTree(join(slotDir, 'brain', convId), assertCurrent),
    hashFileSha256(antigravityAnnotationPath(slotDir, convId))
  ])
  return { version: 1, stage: 'staged', destDbSnap, destBrainSnap, destAnnotationSnap }
}

/** True when a staged slot's DB, brain, or annotation changed after its recorded staging snapshot. */
export async function hasStagedAntigravitySlotDiverged(
  slotDir: string,
  convId: string,
  assertCurrent?: () => void
): Promise<boolean> {
  const marker = await readStagedAntigravityMarker(
    join(slotDir, 'conversations', `${convId}.db.migrating`)
  )
  if (!marker || marker.stage !== 'staged') {
    return false
  }
  const current = await captureStagedSlotSnapshot(slotDir, convId, assertCurrent)
  return (
    current.destDbSnap !== marker.destDbSnap ||
    current.destBrainSnap !== marker.destBrainSnap ||
    current.destAnnotationSnap !== marker.destAnnotationSnap
  )
}
