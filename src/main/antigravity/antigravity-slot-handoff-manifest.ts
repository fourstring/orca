// Offline downgrade-handoff manifests and non-destructive unknown-state quarantine for Antigravity slots.

import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { copyPath } from '../../shared/copy-path'
import {
  type AntigravityContentFingerprint,
  writeAntigravityJsonAtomic
} from './antigravity-slot-origin-manifest'

export const ANTIGRAVITY_DOWNGRADE_HANDOFFS_DIR = '.orca-downgrade-handoffs'
export const ANTIGRAVITY_RETIRED_HANDOFFS_DIR = '.orca-retired-handoffs'
export const ANTIGRAVITY_MIGRATION_QUARANTINE_DIR = 'quarantine'

export type AntigravityDowngradeHandoffState = 'handed-off-to-canonical' | 'superseded-by-sibling'

export type AntigravityDowngradeHandoffManifest = {
  version: 1
  state: AntigravityDowngradeHandoffState
  conversationId: string
  canonicalAppDataDir: string
  slotDir: string
  handedOffAt: string
  retiredArchiveDir: string
  exportedFingerprint: AntigravityContentFingerprint
  handoffGroupId?: string
  primarySlotDir?: string
  relatedSlotDirs?: string[]
  consumedAt?: string
  consumedBySlotDir?: string
  transactionId?: string
  supersedesJournalIds?: string[]
}

const SAFE_JOURNAL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/
const isSafeJournalId = (value: unknown): value is string =>
  typeof value === 'string' && SAFE_JOURNAL_ID.test(value) && !value.includes('..')

const hasFsCode = (error: unknown, ...codes: readonly string[]): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  codes.includes(String(error.code))

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const antigravityDowngradeHandoffPath = (slotDir: string, convId: string): string =>
  join(slotDir, ANTIGRAVITY_DOWNGRADE_HANDOFFS_DIR, `${convId}.json`)

function parseStringRecordOrNull(value: unknown): Record<string, string | null> | null {
  if (!isRecord(value)) {
    return null
  }
  const out: Record<string, string | null> = {}
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== 'string' && v !== null) {
      return null
    }
    out[k] = v
  }
  return out
}

function parseContentFingerprint(value: unknown): AntigravityContentFingerprint | null {
  if (!isRecord(value)) {
    return null
  }
  if (
    typeof value.dbSnap !== 'string' ||
    (typeof value.brainSnap !== 'string' && value.brainSnap !== null) ||
    (typeof value.annotationSnap !== 'string' && value.annotationSnap !== null)
  ) {
    return null
  }
  const childBrainSnaps = parseStringRecordOrNull(value.childBrainSnaps)
  if (childBrainSnaps === null) {
    return null
  }
  return {
    dbSnap: value.dbSnap,
    brainSnap: value.brainSnap,
    childBrainSnaps,
    annotationSnap: value.annotationSnap
  }
}

export const sameAntigravityResolvedPath = (
  a: string,
  b: string,
  plat: NodeJS.Platform = process.platform
): boolean =>
  plat === 'win32'
    ? resolve(a).toLowerCase() === resolve(b).toLowerCase()
    : resolve(a) === resolve(b)

function parseOptionalNonEmptyString(value: unknown): string | undefined | null {
  if (value === undefined) {
    return undefined
  }
  return typeof value === 'string' && value.length > 0 ? value : null
}

function parseOptionalSlotDirList(value: unknown): string[] | undefined | null {
  if (value === undefined) {
    return undefined
  }
  if (
    !Array.isArray(value) ||
    !value.every((entry): entry is string => typeof entry === 'string' && entry.length > 0)
  ) {
    return null
  }
  return value.map((entry) => resolve(entry))
}

function parseOptionalSafeJournalId(value: unknown): string | undefined | null {
  if (value === undefined) {
    return undefined
  }
  return isSafeJournalId(value) ? value : null
}

function parseOptionalJournalIdList(value: unknown): string[] | undefined | null {
  if (value === undefined) {
    return undefined
  }
  if (!Array.isArray(value) || !value.every((entry): entry is string => isSafeJournalId(entry))) {
    return null
  }
  return [...new Set(value)].sort()
}

export async function readAntigravityDowngradeHandoffStrict(
  slotDir: string,
  convId: string
): Promise<AntigravityDowngradeHandoffManifest | null> {
  const filePath = antigravityDowngradeHandoffPath(slotDir, convId)
  let raw: string
  try {
    raw = await fs.readFile(filePath, 'utf8')
  } catch (error) {
    if (hasFsCode(error, 'ENOENT', 'ENOTDIR')) {
      return null
    }
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`Malformed Antigravity downgrade handoff manifest at ${filePath}`, {
      cause: error
    })
  }
  const fingerprint = isRecord(parsed) ? parseContentFingerprint(parsed.exportedFingerprint) : null
  const state =
    isRecord(parsed) &&
    (parsed.state === 'handed-off-to-canonical' || parsed.state === 'superseded-by-sibling')
      ? parsed.state
      : null
  const handoffGroupId = isRecord(parsed)
    ? parseOptionalNonEmptyString(parsed.handoffGroupId)
    : null
  const primarySlotDir = isRecord(parsed)
    ? parseOptionalNonEmptyString(parsed.primarySlotDir)
    : null
  const relatedSlotDirs = isRecord(parsed) ? parseOptionalSlotDirList(parsed.relatedSlotDirs) : null
  const consumedAt = isRecord(parsed) ? parseOptionalNonEmptyString(parsed.consumedAt) : null
  const consumedBySlotDir = isRecord(parsed)
    ? parseOptionalNonEmptyString(parsed.consumedBySlotDir)
    : null
  const transactionId = isRecord(parsed) ? parseOptionalSafeJournalId(parsed.transactionId) : null
  const supersedesJournalIds = isRecord(parsed)
    ? parseOptionalJournalIdList(parsed.supersedesJournalIds)
    : null
  if (
    !isRecord(parsed) ||
    parsed.version !== 1 ||
    !state ||
    parsed.conversationId !== convId ||
    typeof parsed.canonicalAppDataDir !== 'string' ||
    !parsed.canonicalAppDataDir ||
    typeof parsed.slotDir !== 'string' ||
    !parsed.slotDir ||
    typeof parsed.handedOffAt !== 'string' ||
    typeof parsed.retiredArchiveDir !== 'string' ||
    !fingerprint ||
    handoffGroupId === null ||
    primarySlotDir === null ||
    relatedSlotDirs === null ||
    consumedAt === null ||
    consumedBySlotDir === null ||
    transactionId === null ||
    supersedesJournalIds === null
  ) {
    throw new Error(`Malformed Antigravity downgrade handoff manifest at ${filePath}`)
  }
  const resolvedSlotDir = resolve(parsed.slotDir)
  if (state === 'superseded-by-sibling') {
    if (
      !handoffGroupId ||
      !consumedAt ||
      !consumedBySlotDir ||
      !relatedSlotDirs ||
      relatedSlotDirs.length < 2 ||
      sameAntigravityResolvedPath(consumedBySlotDir, resolvedSlotDir) ||
      !relatedSlotDirs.some((dir) => sameAntigravityResolvedPath(dir, resolvedSlotDir)) ||
      !relatedSlotDirs.some((dir) => sameAntigravityResolvedPath(dir, consumedBySlotDir))
    ) {
      throw new Error(`Malformed Antigravity downgrade handoff manifest at ${filePath}`)
    }
  }
  return {
    version: 1,
    state,
    conversationId: convId,
    canonicalAppDataDir: parsed.canonicalAppDataDir,
    slotDir: parsed.slotDir,
    handedOffAt: parsed.handedOffAt,
    retiredArchiveDir: parsed.retiredArchiveDir,
    exportedFingerprint: fingerprint,
    ...(handoffGroupId !== undefined ? { handoffGroupId } : {}),
    ...(primarySlotDir !== undefined ? { primarySlotDir: resolve(primarySlotDir) } : {}),
    ...(relatedSlotDirs !== undefined ? { relatedSlotDirs } : {}),
    ...(consumedAt !== undefined ? { consumedAt } : {}),
    ...(consumedBySlotDir !== undefined ? { consumedBySlotDir: resolve(consumedBySlotDir) } : {}),
    ...(transactionId !== undefined ? { transactionId } : {}),
    ...(supersedesJournalIds !== undefined ? { supersedesJournalIds } : {})
  }
}

export async function removeAntigravityDowngradeHandoff(
  slotDir: string,
  convId: string
): Promise<void> {
  const filePath = antigravityDowngradeHandoffPath(slotDir, convId)
  await fs.rm(filePath, { force: true })
  const remaining = await fs
    .lstat(filePath)
    .catch((error: unknown) =>
      hasFsCode(error, 'ENOENT', 'ENOTDIR') ? null : Promise.reject(error)
    )
  if (remaining) {
    throw new Error(`Failed to remove Antigravity downgrade handoff manifest at ${filePath}`)
  }
}

/** Non-destructively archives ambiguous/unknown staged artifacts under `slotDir/quarantine/` for inspection. */
export async function quarantineAntigravitySlotEvidence(
  slotDir: string,
  convId: string,
  details: { reason: string; incompleteStaging?: boolean }
): Promise<string> {
  const tag = `${Date.now()}-${randomUUID().slice(0, 8)}`
  const quarantineDir = join(slotDir, ANTIGRAVITY_MIGRATION_QUARANTINE_DIR, `${convId}-${tag}`)
  await fs.mkdir(quarantineDir, { recursive: true, mode: 0o700 })
  const copied: string[] = []
  const copyOptionalFile = async (src: string, rel: string) => {
    const st = await fs.lstat(src).catch(() => null)
    if (!st || st.isSymbolicLink() || !st.isFile()) {
      return
    }
    const dst = join(quarantineDir, rel)
    await fs.mkdir(dirname(dst), { recursive: true, mode: 0o700 })
    await fs.copyFile(src, dst).then(
      () => copied.push(rel),
      () => undefined
    )
  }
  for (const sfx of ['', '-wal', '-shm', '-journal', '.migrating']) {
    await copyOptionalFile(
      join(slotDir, 'conversations', `${convId}.db${sfx}`),
      join('conversations', `${convId}.db${sfx}`)
    )
  }
  await copyOptionalFile(
    join(slotDir, 'annotations', `${convId}.pbtxt`),
    join('annotations', `${convId}.pbtxt`)
  )
  const brainSrc = join(slotDir, 'brain', convId)
  const brainStat = await fs.lstat(brainSrc).catch(() => null)
  if (brainStat && !brainStat.isSymbolicLink() && brainStat.isDirectory()) {
    const dstBrain = join(quarantineDir, 'brain', convId)
    await copyPath(brainSrc, dstBrain, {
      recursive: true,
      force: true,
      filter: async (p) => !(await fs.lstat(p).catch(() => null))?.isSymbolicLink()
    }).then(
      () => copied.push(join('brain', convId)),
      () => undefined
    )
  }
  await writeAntigravityJsonAtomic(join(quarantineDir, 'manifest.json'), {
    version: 1,
    conversationId: convId,
    slotDir,
    reason: details.reason,
    ...(details.incompleteStaging ? { incompleteStaging: true } : {}),
    quarantinedAt: new Date().toISOString(),
    copied
  })
  return quarantineDir
}
