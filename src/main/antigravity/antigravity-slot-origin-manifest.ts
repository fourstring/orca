// Per-slot canonical origin and copy-in-progress manifests for Antigravity isolated sessions.

import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

export const ANTIGRAVITY_SLOT_ORIGIN_FILE = '.orca-slot-origin.json'
export const ANTIGRAVITY_COPY_IN_PROGRESS_FILE = '.orca-copy-in-progress.json'

export type AntigravitySlotHomeKind = 'google-canonical' | 'orca-owned'

export type AntigravitySlotOriginManifest = {
  version: 1
  canonicalAppDataDir: string
  geminiDir: string
  homeKind: AntigravitySlotHomeKind
  isOrcaOwnedHome: boolean
  sessionId?: string
  temporaryCopySlot?: boolean
  committedConversationIds: string[]
  updatedAt: string
}

export type AntigravityContentFingerprint = {
  dbSnap: string
  brainSnap: string | null
  childBrainSnaps: Record<string, string | null>
  annotationSnap: string | null
}

const hasFsCode = (error: unknown, ...codes: readonly string[]): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  codes.includes(String(error.code))

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export async function writeAntigravityJsonAtomic(
  filePath: string,
  payload: unknown
): Promise<void> {
  await fs.mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.${process.pid}-${randomUUID()}.tmp`
  try {
    await fs.writeFile(tmpPath, JSON.stringify(payload, null, 2), {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600
    })
    await fs.rename(tmpPath, filePath)
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined)
    throw error
  }
}

export const antigravitySlotOriginPath = (slotDir: string): string =>
  join(slotDir, ANTIGRAVITY_SLOT_ORIGIN_FILE)

export const antigravityCopyInProgressPath = (slotDir: string): string =>
  join(slotDir, ANTIGRAVITY_COPY_IN_PROGRESS_FILE)

export async function readAntigravitySlotOriginManifestStrict(
  slotDir: string
): Promise<AntigravitySlotOriginManifest | null> {
  const filePath = antigravitySlotOriginPath(slotDir)
  let raw: string
  try {
    raw = await fs.readFile(filePath, 'utf8')
  } catch (error) {
    if (hasFsCode(error, 'ENOENT', 'ENOTDIR')) {
      return null
    }
    throw error
  }
  const parsed: unknown = JSON.parse(raw)
  if (
    !isRecord(parsed) ||
    parsed.version !== 1 ||
    typeof parsed.canonicalAppDataDir !== 'string' ||
    !parsed.canonicalAppDataDir ||
    typeof parsed.geminiDir !== 'string' ||
    !parsed.geminiDir ||
    (parsed.homeKind !== 'google-canonical' && parsed.homeKind !== 'orca-owned') ||
    typeof parsed.isOrcaOwnedHome !== 'boolean' ||
    !Array.isArray(parsed.committedConversationIds) ||
    !parsed.committedConversationIds.every((id): id is string => typeof id === 'string') ||
    typeof parsed.updatedAt !== 'string'
  ) {
    throw new Error(`Malformed Antigravity slot origin manifest at ${filePath}`)
  }
  return {
    version: 1,
    canonicalAppDataDir: parsed.canonicalAppDataDir,
    geminiDir: parsed.geminiDir,
    homeKind: parsed.homeKind,
    isOrcaOwnedHome: parsed.isOrcaOwnedHome,
    ...(typeof parsed.sessionId === 'string' ? { sessionId: parsed.sessionId } : {}),
    ...(typeof parsed.temporaryCopySlot === 'boolean'
      ? { temporaryCopySlot: parsed.temporaryCopySlot }
      : {}),
    committedConversationIds: [...new Set(parsed.committedConversationIds)].sort(),
    updatedAt: parsed.updatedAt
  }
}

export async function writeAntigravitySlotOriginManifest(
  slotDir: string,
  update: {
    canonicalAppDataDir: string
    geminiDir: string
    isOrcaOwnedHome: boolean
    sessionId?: string
    temporaryCopySlot?: boolean
    addCommittedConversationId?: string
  }
): Promise<void> {
  const existing = await readAntigravitySlotOriginManifestStrict(slotDir).catch(() => null)
  const committed = new Set(existing?.committedConversationIds ?? [])
  if (update.addCommittedConversationId) {
    committed.add(update.addCommittedConversationId)
  }
  const manifest: AntigravitySlotOriginManifest = {
    version: 1,
    canonicalAppDataDir: resolve(update.canonicalAppDataDir),
    geminiDir: resolve(update.geminiDir),
    homeKind: update.isOrcaOwnedHome ? 'orca-owned' : 'google-canonical',
    isOrcaOwnedHome: update.isOrcaOwnedHome,
    ...((update.sessionId ?? existing?.sessionId)
      ? { sessionId: update.sessionId ?? existing?.sessionId }
      : {}),
    ...(update.temporaryCopySlot !== undefined
      ? { temporaryCopySlot: update.temporaryCopySlot }
      : existing?.temporaryCopySlot !== undefined
        ? { temporaryCopySlot: existing.temporaryCopySlot }
        : {}),
    committedConversationIds: [...committed].sort(),
    updatedAt: new Date().toISOString()
  }
  await writeAntigravityJsonAtomic(antigravitySlotOriginPath(slotDir), manifest)
}

export async function recordCommittedConversationInSlotOrigin(
  slotDir: string,
  convId: string,
  fallback?: { canonicalAppDataDir: string; geminiDir?: string; isOrcaOwnedHome?: boolean }
): Promise<void> {
  const existing = await readAntigravitySlotOriginManifestStrict(slotDir).catch(() => null)
  if (!existing && !fallback) {
    return
  }
  const canonicalAppDataDir = existing?.canonicalAppDataDir ?? fallback!.canonicalAppDataDir
  const geminiDir = existing?.geminiDir ?? fallback?.geminiDir ?? dirname(canonicalAppDataDir)
  const isOrcaOwnedHome = existing?.isOrcaOwnedHome ?? fallback?.isOrcaOwnedHome ?? false
  await writeAntigravitySlotOriginManifest(slotDir, {
    canonicalAppDataDir,
    geminiDir,
    isOrcaOwnedHome,
    sessionId: existing?.sessionId,
    temporaryCopySlot: existing?.temporaryCopySlot,
    addCommittedConversationId: convId
  })
}

export async function writeAntigravityCopyInProgressMarker(
  slotDir: string,
  sourceConversationId: string
): Promise<void> {
  await writeAntigravityJsonAtomic(antigravityCopyInProgressPath(slotDir), {
    version: 1,
    sourceConversationId,
    startedAt: new Date().toISOString()
  })
}

export async function removeAntigravityCopyInProgressMarker(slotDir: string): Promise<void> {
  const filePath = antigravityCopyInProgressPath(slotDir)
  await fs.rm(filePath, { force: true })
  const remaining = await fs
    .lstat(filePath)
    .catch((error: unknown) =>
      hasFsCode(error, 'ENOENT', 'ENOTDIR') ? null : Promise.reject(error)
    )
  if (remaining) {
    throw new Error(`Failed to remove Antigravity copy-in-progress marker at ${filePath}`)
  }
}
