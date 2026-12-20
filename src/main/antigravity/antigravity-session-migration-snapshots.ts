// Snapshot statting, SHA-256 content fingerprinting, and child-brain discovery for Antigravity migrations.

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import {
  antigravitySwarmMembersPath,
  isSafeAntigravityConversationId
} from './antigravity-brain-paths'
import type { AntigravityContentFingerprint } from './antigravity-slot-origin-manifest'
import { ANTIGRAVITY_DOWNGRADE_HANDOFFS_DIR } from './antigravity-slot-handoff-manifest'
import { readSwarmMembersFile } from './antigravity-swarm-members'

export type AntigravityChildBrainOwnershipDirs = {
  srcDir?: string
  slotDir?: string
}

export const ANTIGRAVITY_DB_SUFFIXES = ['', '-wal', '-shm', '-journal'] as const
export const ANTIGRAVITY_CONTENT_DB_SUFFIXES = ['', '-wal', '-journal'] as const

const compareCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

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
    const entries = (await fs.readdir(cur, { withFileTypes: true })).sort((a, b) =>
      compareCodePoint(a.name, b.name)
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

export async function collectAntigravityChildBrainIdsStrict(
  brainRoot: string,
  convId: string
): Promise<string[]> {
  const childIds = new Set<string>()
  const subagentsDir = join(brainRoot, convId, '.system_generated', 'subagents')
  const subs = await fs
    .readdir(subagentsDir, { withFileTypes: true })
    .catch((error: unknown) => (hasFsCode(error, 'ENOENT', 'ENOTDIR') ? [] : Promise.reject(error)))
  for (const e of subs) {
    if (e.isFile() && e.name.endsWith('.json')) {
      childIds.add(e.name.slice(0, -5))
    }
  }
  const swarmPath = antigravitySwarmMembersPath(brainRoot, convId)
  const swarmStat = await statSafe(fs.lstat(swarmPath))
  if (swarmStat && !swarmStat.isSymbolicLink() && swarmStat.isFile()) {
    const swarm = await readSwarmMembersFile(swarmPath, { mtimeMs: -1, size: -1 }, true)
    if (!swarm || !('members' in swarm)) {
      throw new Error(`Unreadable Antigravity swarm members file at ${swarmPath}`)
    }
    for (const m of swarm.members) {
      childIds.add(m.id)
    }
  }
  return [...childIds].filter((id) => id !== convId && isSafeAntigravityConversationId(id)).sort()
}

export async function collectAntigravityChildBrainIds(
  brainRoot: string,
  convId: string
): Promise<string[]> {
  return collectAntigravityChildBrainIdsStrict(brainRoot, convId)
}

/** Excludes child brain IDs that belong to an independent conversation DB or downgrade handoff. */
export async function filterOwnedAntigravityChildBrainIds(
  childIds: readonly string[],
  dirs: AntigravityChildBrainOwnershipDirs
): Promise<string[]> {
  const owned: string[] = []
  for (const childId of childIds) {
    const probes: string[] = []
    if (dirs.srcDir) {
      probes.push(join(dirs.srcDir, 'conversations', `${childId}.db`))
    }
    if (dirs.slotDir) {
      probes.push(
        join(dirs.slotDir, 'conversations', `${childId}.db`),
        join(dirs.slotDir, ANTIGRAVITY_DOWNGRADE_HANDOFFS_DIR, `${childId}.json`)
      )
    }
    let independent = false
    for (const probePath of probes) {
      if (await statSafe(fs.lstat(probePath))) {
        independent = true
        break
      }
    }
    if (!independent) {
      owned.push(childId)
    }
  }
  return owned
}

export async function hashAntigravityFileSha256(filePath: string): Promise<string | null> {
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

export async function fingerprintAntigravityDbFiles(
  dir: string,
  id: string,
  suffixes: readonly string[] = ANTIGRAVITY_DB_SUFFIXES
): Promise<string> {
  return (
    await Promise.all(
      suffixes.map(async (s) => {
        const full = join(dir, 'conversations', `${id}.db${s}`)
        const digest = await hashAntigravityFileSha256(full)
        return digest ? `${s}:${digest}` : `${s}:-`
      })
    )
  ).join('|')
}

export async function fingerprintAntigravityTreeStrict(
  dir: string,
  assertCurrent?: () => void
): Promise<string | null> {
  const topStat = await statSafe(fs.lstat(dir))
  if (!topStat || topStat.isSymbolicLink() || !topStat.isDirectory()) {
    return null
  }
  const lines: string[] = []
  const walk = async (cur: string, rel: string): Promise<void> => {
    assertCurrent?.()
    const entries = (await fs.readdir(cur, { withFileTypes: true })).sort((a, b) =>
      compareCodePoint(a.name, b.name)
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
        const digest = await hashAntigravityFileSha256(full)
        lines.push(`f:${nextRel}:${st.size}:${digest ?? '-'}`)
      }
    }
  }
  await walk(dir, '')
  return lines.join('\n')
}

export async function fingerprintAntigravityChildBrainsStrict(
  storeDir: string,
  convId: string,
  assertCurrent?: () => void,
  explicitChildIds: readonly string[] = [],
  ownershipDirs?: AntigravityChildBrainOwnershipDirs
): Promise<Record<string, string | null>> {
  const discovered = await collectAntigravityChildBrainIdsStrict(join(storeDir, 'brain'), convId)
  const combined = [...new Set([...discovered, ...explicitChildIds])].sort()
  const allChildIds = await filterOwnedAntigravityChildBrainIds(
    combined,
    ownershipDirs ?? { srcDir: storeDir, slotDir: storeDir }
  )
  const result: Record<string, string | null> = {}
  for (const childId of allChildIds) {
    assertCurrent?.()
    result[childId] = await fingerprintAntigravityTreeStrict(
      join(storeDir, 'brain', childId),
      assertCurrent
    )
  }
  return result
}

export async function captureAntigravityContentFingerprint(
  storeDir: string,
  convId: string,
  assertCurrent?: () => void,
  explicitChildIds: readonly string[] = [],
  ownershipDirs?: AntigravityChildBrainOwnershipDirs
): Promise<AntigravityContentFingerprint> {
  const [dbSnap, brainSnap, annotationSnap, childBrainSnaps] = await Promise.all([
    fingerprintAntigravityDbFiles(storeDir, convId, ANTIGRAVITY_CONTENT_DB_SUFFIXES),
    fingerprintAntigravityTreeStrict(join(storeDir, 'brain', convId), assertCurrent),
    hashAntigravityFileSha256(antigravityAnnotationPath(storeDir, convId)),
    fingerprintAntigravityChildBrainsStrict(
      storeDir,
      convId,
      assertCurrent,
      explicitChildIds,
      ownershipDirs
    )
  ])
  return { dbSnap, brainSnap, childBrainSnaps, annotationSnap }
}

export function antigravityContentFingerprintsEqual(
  a: AntigravityContentFingerprint,
  b: AntigravityContentFingerprint
): boolean {
  if (
    a.dbSnap !== b.dbSnap ||
    a.brainSnap !== b.brainSnap ||
    a.annotationSnap !== b.annotationSnap
  ) {
    return false
  }
  const childIds = new Set([...Object.keys(a.childBrainSnaps), ...Object.keys(b.childBrainSnaps)])
  for (const childId of childIds) {
    if ((a.childBrainSnaps[childId] ?? null) !== (b.childBrainSnaps[childId] ?? null)) {
      return false
    }
  }
  return true
}
