import { z } from 'zod'
import {
  canonicalExecutionHostId,
  isUnresolvedOwnerHostId,
  parseRoutableExecutionHostId,
  toRuntimeExecutionHostId,
  type ExecutionHostId
} from '../execution-host/execution-host'
import {
  hostAuthorityFromOperationRoute,
  parseHostAuthorityKey,
  type HostAuthority
} from '../execution-host/host-authority'
import type { DiffCommentDeliverySnapshot } from '../file-review/diff-comment-mutation'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import { measureUtf8ByteLength } from '../text/utf8-byte-limits'
import {
  normalizeWorkspaceSessionKeyToWorkspaceId,
  parseWorkspaceKey
} from '../workspace/identity/workspace-scope'
import { isWorktreeHostIdentity } from '../worktree/host-qualified-identity'
import { parseExactHostId } from './window-claim-codec'

export const OWNERSHIP_QUERY_NOTE_RESERVATIONS_CHANNEL = 'ownership:queryNoteReservations'
export const OWNERSHIP_RELEASE_UNCONFIRMED_NOTES_CHANNEL = 'ownership:releaseUnconfirmedNotes'
export const OWNERSHIP_CONFIRM_CLEANED_NOTES_CHANNEL = 'ownership:confirmCleanedNotes'
export const OWNERSHIP_NOTE_RESERVATIONS_CHANGED_CHANNEL = 'ownership:noteReservationsChanged'

const text = (length: number) =>
  z
    .string()
    .min(1)
    .max(length)
    .refine((value) => !value.includes('\0'))
const noteIdZ = () => text(512)
const releaseIdZ = () => text(128)
const resourceZ = () => text(8192)
const isCleanString = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0')

const reservationDisplayZ = () =>
  z.strictObject({
    hostId: z.custom<ExecutionHostId>(
      (v) => typeof v === 'string' && v.length <= 512 && parseExactHostId(v) !== null
    ),
    workspaceKey: resourceZ().refine((key) => !isWorktreeHostIdentity(key)),
    server: z
      .strictObject({
        pairingRevision: z.number().int().nonnegative(),
        runtimeId: noteIdZ(),
        epoch: noteIdZ().optional()
      })
      .optional()
  })

export type NoteReservationDisplay = z.infer<ReturnType<typeof reservationDisplayZ>>

export const noteSnapshotZ = () =>
  z
    .strictObject({
      id: noteIdZ(),
      filePath: resourceZ(),
      body: z.string().min(1).max(65536),
      lineNumber: z.number().int().nonnegative().max(2147483647),
      startLine: z.number().int().positive().max(2147483647).optional(),
      selectedText: z.string().max(65536).optional(),
      source: z.enum(['diff', 'markdown']).optional(),
      updatedAt: z.number().finite().nonnegative().optional()
    })
    .refine((entry) => entry.startLine === undefined || entry.startLine <= entry.lineNumber)

export const hasUniqueNoteSnapshotIds = (notes: readonly { readonly id: string }[]): boolean =>
  new Set(notes.map((n) => n.id)).size === notes.length

export const hasUniqueNoteReleaseIds = (
  releases: readonly { readonly releaseId: string }[]
): boolean => new Set(releases.map((e) => e.releaseId)).size === releases.length

function authorityMatchesDisplayHost(authority: HostAuthority, host: ExecutionHostId): boolean {
  const expected =
    authority.endpoint.kind === 'environment'
      ? toRuntimeExecutionHostId(authority.endpoint.environmentId)
      : canonicalExecutionHostId(authority.at)
  return expected === host
}

function folderTupleOk(exec: ExecutionHostId, env: string | null, host: ExecutionHostId): boolean {
  const parsed = parseRoutableExecutionHostId(exec)
  if (!parsed) {
    return false
  }
  if (parsed.kind === 'local') {
    return env === null && host === 'local'
  }
  if (parsed.kind === 'runtime') {
    return env === parsed.environmentId && host === exec
  }
  return host === (env === null ? exec : toRuntimeExecutionHostId(env))
}

function parseFolderEnvId(rawEnvId: unknown): string | null | undefined {
  if (rawEnvId === null) {
    return null
  }
  return isCleanString(rawEnvId, 512) && rawEnvId.trim() === rawEnvId ? rawEnvId : undefined
}

function verifyFolderOwnerKey(
  rawWorktreeId: string,
  rawExecHost: unknown,
  rawEnvId: unknown,
  displayHost: ExecutionHostId,
  workspaceKey: string
): string | null {
  const envId = parseFolderEnvId(rawEnvId)
  if (rawWorktreeId !== workspaceKey || typeof rawExecHost !== 'string' || envId === undefined) {
    return null
  }
  const execHost = canonicalExecutionHostId(rawExecHost)
  if (
    !execHost ||
    isUnresolvedOwnerHostId(execHost) ||
    !folderTupleOk(execHost, envId, displayHost)
  ) {
    return null
  }
  const authority = hostAuthorityFromOperationRoute({
    executionHostId: execHost,
    runtimeEnvironmentId: envId
  })
  if (
    !authority ||
    authority === 'contradictory' ||
    !authorityMatchesDisplayHost(authority, displayHost)
  ) {
    return null
  }
  return JSON.stringify([displayHost, rawWorktreeId])
}

/** Validate a Renderer diffCommentOwnerKey against display and return the canonical workspace lock key. */
export function resolveVerifiedNoteOwnerKey(
  ownerKey: string,
  display: Pick<NoteReservationDisplay, 'hostId' | 'workspaceKey'>
): string | null {
  const displayHost = canonicalExecutionHostId(display.hostId)
  if (
    !displayHost ||
    isUnresolvedOwnerHostId(displayHost) ||
    !isCleanString(display.workspaceKey, 8192) ||
    isWorktreeHostIdentity(display.workspaceKey) ||
    !isCleanString(ownerKey, 8192)
  ) {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(ownerKey)
  } catch {
    return null
  }
  if (
    !Array.isArray(parsed) ||
    (parsed.length !== 2 && parsed.length !== 3) ||
    !isCleanString(parsed[0], 8192) ||
    isWorktreeHostIdentity(parsed[0])
  ) {
    return null
  }
  const rawWorktreeId = parsed[0]
  const displayScope = parseWorkspaceKey(display.workspaceKey)
  const ownerScope = parseWorkspaceKey(rawWorktreeId)
  if (parsed.length === 3) {
    return ownerScope?.type === 'folder' && displayScope?.type === 'folder'
      ? verifyFolderOwnerKey(rawWorktreeId, parsed[1], parsed[2], displayHost, display.workspaceKey)
      : null
  }
  const wsId = normalizeWorkspaceSessionKeyToWorkspaceId(display.workspaceKey)
  if (
    ownerScope?.type === 'folder' ||
    displayScope?.type === 'folder' ||
    typeof parsed[1] !== 'string' ||
    display.workspaceKey !== wsId ||
    rawWorktreeId !== wsId
  ) {
    return null
  }
  const authority = parseHostAuthorityKey(parsed[1])
  return authority && authorityMatchesDisplayHost(authority, displayHost)
    ? JSON.stringify([displayHost, wsId])
    : null
}

function withinReservationBudget(value: unknown): boolean {
  return !measureUtf8ByteLength(JSON.stringify(value), { stopAfterBytes: 256 * 1024 }).exceededLimit
}

export const noteReservationStateZ = () => z.enum(['in_flight', 'unconfirmed', 'pending_cleanup'])
export const noteReservationStageZ = () => z.enum(['dispatched', 'pasted', 'submitted', 'recorded'])
export const noteReservationConflictZ = () =>
  z.enum(['in_flight', 'unconfirmed', 'pending_cleanup', 'already_cleaned', 'capacity'])

export const noteReservationRefusalReasonZ = () =>
  z.enum([
    'display_mismatch',
    'layout_unavailable',
    'stale_layout',
    'ambiguous_group',
    'ambiguous_tab',
    'missing_group',
    'missing_tab',
    'binding_changed',
    'owner_empty',
    'no_share',
    'window_unavailable',
    'moved',
    'unsupported',
    'forbidden',
    'invalid_request',
    'owner_mismatch',
    'not_found',
    'wrong_state',
    'version_mismatch'
  ])

const reservationRefusalResultZ = () =>
  z.strictObject({ ok: z.literal(false), reason: noteReservationRefusalReasonZ() })

const scopedRequestFields = () => ({
  v: z.literal(1),
  display: reservationDisplayZ(),
  ownerKey: resourceZ()
})

export const noteReservationQueryRequestSchema = lazyZodSchema(() =>
  z
    .strictObject({
      ...scopedRequestFields(),
      notes: z.array(noteSnapshotZ()).max(128).refine(hasUniqueNoteSnapshotIds).optional(),
      includePendingCleanupSnapshots: z.boolean().optional()
    })
    .refine(withinReservationBudget)
)

export const noteReservationItemZ = () =>
  z
    .strictObject({
      noteId: noteIdZ(),
      state: noteReservationStateZ(),
      stage: noteReservationStageZ().optional(),
      updatedAt: z.number().finite().nonnegative().optional(),
      matchesCallerNote: z.boolean().optional(),
      releaseId: releaseIdZ().optional(),
      cleanupSnapshot: noteSnapshotZ().optional()
    })
    .refine(
      (item) =>
        (item.cleanupSnapshot === undefined ||
          (item.state === 'pending_cleanup' && item.cleanupSnapshot.id === item.noteId)) &&
        (item.state === 'unconfirmed' ? item.releaseId !== undefined : item.releaseId === undefined)
    )

export const noteReservationQueryResultSchema = lazyZodSchema(() =>
  z
    .discriminatedUnion('ok', [
      z.strictObject({
        ok: z.literal(true),
        revision: z.number().int().nonnegative(),
        items: z.array(noteReservationItemZ()).max(1024),
        truncated: z.literal(true).optional()
      }),
      reservationRefusalResultZ()
    ])
    .refine(withinReservationBudget)
)

const releaseEntryZ = () => z.strictObject({ noteId: noteIdZ(), releaseId: releaseIdZ() })

export const noteReservationReleaseRequestSchema = lazyZodSchema(() =>
  z
    .strictObject({
      ...scopedRequestFields(),
      releases: z.array(releaseEntryZ()).min(1).max(128).refine(hasUniqueNoteReleaseIds)
    })
    .refine(withinReservationBudget)
)

export const noteReservationMutationRequestSchema = lazyZodSchema(() =>
  z
    .strictObject({
      ...scopedRequestFields(),
      notes: z.array(noteSnapshotZ()).min(1).max(128).refine(hasUniqueNoteSnapshotIds)
    })
    .refine(withinReservationBudget)
)

export const noteReservationMutationResultSchema = lazyZodSchema(() =>
  z.discriminatedUnion('ok', [
    z.strictObject({ ok: z.literal(true), revision: z.number().int().nonnegative() }),
    reservationRefusalResultZ()
  ])
)

export const noteReservationsChangedNoticeSchema = lazyZodSchema(() =>
  z.strictObject({
    v: z.literal(1),
    display: reservationDisplayZ(),
    revision: z.number().int().nonnegative()
  })
)

export type NoteSnapshot = DiffCommentDeliverySnapshot
export type NoteReservationState = z.infer<ReturnType<typeof noteReservationStateZ>>
export type NoteReservationStage = z.infer<ReturnType<typeof noteReservationStageZ>>
export type NoteReservationConflict = z.infer<ReturnType<typeof noteReservationConflictZ>>
export type NoteReservationRefusalReason = z.infer<ReturnType<typeof noteReservationRefusalReasonZ>>
export type NoteReservationItem = z.infer<ReturnType<typeof noteReservationItemZ>>
export type NoteReservationQueryRequest = z.infer<typeof noteReservationQueryRequestSchema>
export type NoteReservationQueryResult = z.infer<typeof noteReservationQueryResultSchema>
export type NoteReservationReleaseEntry = z.infer<ReturnType<typeof releaseEntryZ>>
export type NoteReservationReleaseRequest = z.infer<typeof noteReservationReleaseRequestSchema>
export type NoteReservationMutationRequest = z.infer<typeof noteReservationMutationRequestSchema>
export type NoteReservationMutationResult = z.infer<typeof noteReservationMutationResultSchema>
export type NoteReservationsChangedNotice = z.infer<typeof noteReservationsChangedNoticeSchema>
