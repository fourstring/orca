// Staged `.db.migrating` marker serialization and three-state (`unchanged` | `changed` | `unknown`) classification.

import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import { isSafeAntigravityConversationId } from './antigravity-brain-paths'
import {
  ANTIGRAVITY_DB_SUFFIXES,
  type AntigravityChildBrainOwnershipDirs,
  antigravityAnnotationPath,
  fingerprintAntigravityChildBrainsStrict,
  fingerprintAntigravityDbFiles,
  fingerprintAntigravityTreeStrict,
  hasFsCode,
  hashAntigravityFileSha256
} from './antigravity-session-migration-snapshots'

export type StagedAntigravityMigrationMarker =
  | { version: 1; stage: 'staging' }
  | {
      version: 1
      stage: 'staged'
      destDbSnap: string
      destBrainSnap: string | null
      destAnnotationSnap: string | null
      destChildBrainSnaps?: Record<string, string | null>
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

function parseChildBrainSnaps(value: unknown): Record<string, string | null> | undefined | null {
  if (value === undefined) {
    return undefined
  }
  if (!isRecord(value)) {
    return null
  }
  const out: Record<string, string | null> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (!isSafeAntigravityConversationId(key) || (typeof entry !== 'string' && entry !== null)) {
      return null
    }
    out[key] = entry
  }
  return out
}

export type ReadStagedMarkerResult =
  | { kind: 'missing' }
  | { kind: 'valid'; marker: StagedAntigravityMigrationMarker }
  | { kind: 'unreadable'; reason: string }
  | { kind: 'malformed'; reason: string }

export async function readStagedAntigravityMarkerStrict(
  markerPath: string
): Promise<ReadStagedMarkerResult> {
  let raw: string
  try {
    raw = await fs.readFile(markerPath, 'utf8')
  } catch (error) {
    if (hasFsCode(error, 'ENOENT', 'ENOTDIR')) {
      return { kind: 'missing' }
    }
    const code =
      typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'IO'
    return { kind: 'unreadable', reason: `marker-read-failed:${code}` }
  }
  if (!raw.trim()) {
    return { kind: 'malformed', reason: 'marker-empty' }
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed) || parsed.version !== 1) {
      return { kind: 'malformed', reason: 'marker-invalid-version' }
    }
    if (parsed.stage === 'staging') {
      return { kind: 'valid', marker: { version: 1, stage: 'staging' } }
    }
    const childSnaps = parseChildBrainSnaps(parsed.destChildBrainSnaps)
    if (
      parsed.stage === 'staged' &&
      typeof parsed.destDbSnap === 'string' &&
      (typeof parsed.destBrainSnap === 'string' || parsed.destBrainSnap === null) &&
      (typeof parsed.destAnnotationSnap === 'string' || parsed.destAnnotationSnap === null) &&
      childSnaps !== null
    ) {
      return {
        kind: 'valid',
        marker: {
          version: 1,
          stage: 'staged',
          destDbSnap: parsed.destDbSnap,
          destBrainSnap: parsed.destBrainSnap,
          destAnnotationSnap: parsed.destAnnotationSnap,
          ...(childSnaps !== undefined ? { destChildBrainSnaps: childSnaps } : {})
        }
      }
    }
    return { kind: 'malformed', reason: 'marker-invalid-schema' }
  } catch {
    return { kind: 'malformed', reason: 'marker-invalid-json' }
  }
}

export async function captureStagedSlotSnapshot(
  slotDir: string,
  convId: string,
  assertCurrent?: () => void,
  explicitChildIds: readonly string[] = [],
  ownershipDirs?: AntigravityChildBrainOwnershipDirs
): Promise<
  Extract<StagedAntigravityMigrationMarker, { stage: 'staged' }> & {
    destChildBrainSnaps: Record<string, string | null>
  }
> {
  const [destDbSnap, destBrainSnap, destAnnotationSnap, destChildBrainSnaps] = await Promise.all([
    fingerprintAntigravityDbFiles(slotDir, convId, ANTIGRAVITY_DB_SUFFIXES),
    fingerprintAntigravityTreeStrict(join(slotDir, 'brain', convId), assertCurrent),
    hashAntigravityFileSha256(antigravityAnnotationPath(slotDir, convId)),
    fingerprintAntigravityChildBrainsStrict(
      slotDir,
      convId,
      assertCurrent,
      explicitChildIds,
      ownershipDirs
    )
  ])
  return {
    version: 1,
    stage: 'staged',
    destDbSnap,
    destBrainSnap,
    destAnnotationSnap,
    destChildBrainSnaps
  }
}

export type StagedAntigravitySlotStatus =
  | { state: 'unchanged'; childBrainIds: readonly string[] }
  | { state: 'changed'; reason: string }
  | { state: 'unknown'; reason: string; incompleteStaging?: boolean }

/** Classifies a staged slot as unchanged, changed, or unknown; never treats unreadable/malformed evidence as unchanged. */
export async function classifyStagedAntigravitySlot(
  slotDir: string,
  convId: string,
  assertCurrent?: () => void,
  ownershipDirs?: AntigravityChildBrainOwnershipDirs
): Promise<StagedAntigravitySlotStatus> {
  assertCurrent?.()
  const markerResult = await readStagedAntigravityMarkerStrict(
    join(slotDir, 'conversations', `${convId}.db.migrating`)
  )
  if (markerResult.kind === 'missing') {
    return { state: 'unknown', reason: 'marker-missing' }
  }
  if (markerResult.kind === 'unreadable' || markerResult.kind === 'malformed') {
    return { state: 'unknown', reason: markerResult.reason }
  }
  const { marker } = markerResult
  if (marker.stage === 'staging') {
    return { state: 'unknown', reason: 'incomplete-staging', incompleteStaging: true }
  }
  const recordedChildIds = Object.keys(marker.destChildBrainSnaps ?? {})
  let current: Awaited<ReturnType<typeof captureStagedSlotSnapshot>>
  try {
    current = await captureStagedSlotSnapshot(
      slotDir,
      convId,
      assertCurrent,
      recordedChildIds,
      ownershipDirs
    )
  } catch (error) {
    // Propagate explicit caller cancellation; classify filesystem read/enumeration failures as unknown.
    assertCurrent?.()
    const code =
      typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'IO'
    return { state: 'unknown', reason: `snapshot-unreadable:${code}` }
  }
  if (current.destDbSnap !== marker.destDbSnap) {
    return { state: 'changed', reason: 'db-changed' }
  }
  if (current.destBrainSnap !== marker.destBrainSnap) {
    return { state: 'changed', reason: 'brain-changed' }
  }
  if (current.destAnnotationSnap !== marker.destAnnotationSnap) {
    return { state: 'changed', reason: 'annotation-changed' }
  }
  const currentChildIds = Object.keys(current.destChildBrainSnaps)
  if (marker.destChildBrainSnaps === undefined) {
    if (currentChildIds.length > 0) {
      return { state: 'unknown', reason: 'child-brains-unrecorded' }
    }
    return { state: 'unchanged', childBrainIds: [] }
  }
  const allChildIds = new Set([...recordedChildIds, ...currentChildIds])
  for (const childId of allChildIds) {
    if (
      (marker.destChildBrainSnaps[childId] ?? null) !==
      (current.destChildBrainSnaps[childId] ?? null)
    ) {
      return { state: 'changed', reason: `child-brain-changed:${childId}` }
    }
  }
  return { state: 'unchanged', childBrainIds: [...allChildIds].sort() }
}
