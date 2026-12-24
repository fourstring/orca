import { z } from 'zod'
import type { ExecutionHostId } from '../execution-host/execution-host'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import { parseExactHostId } from '../window-ownership/window-claim-codec'
import type { WorkspaceIdentity } from '../window-ownership/window-claims'

const s = () => z.string().min(1)
const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0
const hostZ = () => z.custom<ExecutionHostId>((value) => parseExactHostId(value) !== null)
const wsZ = () => z.custom<WorkspaceIdentity>(str)

export const releaseDraftDirtyZ = () =>
  z.object({
    kind: z.literal('dirty'),
    authority: z.enum(['local', 'server', 'legacyMirror']),
    workspaceIdentity: wsZ(),
    worktreeId: s(),
    environmentId: z.string().min(1).nullable(),
    executionHostId: hostZ(),
    externalSshTargetId: z.string().min(1).nullable().optional(),
    filePath: s(),
    relativePath: z.string(),
    language: z.string(),
    mode: z.enum(['edit', 'diff']),
    tabIds: z.array(s()).min(1),
    dirtyDraftContent: z.string(),
    lastKnownDiskSignature: z.string().optional(),
    isPreview: z.boolean().optional()
  })

export const releaseDraftCleanZ = () =>
  z.object({
    kind: z.literal('clean'),
    authority: z.enum(['local', 'server', 'legacyMirror']),
    workspaceIdentity: wsZ(),
    worktreeId: s(),
    environmentId: z.string().min(1).nullable(),
    executionHostId: hostZ(),
    externalSshTargetId: z.string().min(1).nullable().optional(),
    filePath: s(),
    mode: z.enum(['edit', 'diff']),
    tabIds: z.array(s()).min(1)
  })

export const confirmDraftAdoptionZ = () =>
  z.object({
    token: s(),
    worktreeId: s(),
    filePath: s(),
    environmentId: z.string().min(1).nullable(),
    executionHostId: hostZ(),
    mode: z.enum(['edit', 'diff']),
    disposition: z.enum(['adopted', 'superseded-edit', 'saved', 'discarded'])
  })

export const releaseSettledNoticeZ = () =>
  z.object({
    transferId: s(),
    outcome: z.enum(['committed', 'aborted', 'unconfirmed']),
    movedTabIds: z.array(s()).optional(),
    unmovedTabIds: z.array(s()).optional()
  })

export const AcceptReleaseDraftsRequestSchema = lazyZodSchema(() =>
  z.object({
    transferId: s(),
    entries: z.array(z.discriminatedUnion('kind', [releaseDraftDirtyZ(), releaseDraftCleanZ()]))
  })
)

export const ConfirmDraftAdoptionEntriesSchema = lazyZodSchema(() =>
  z.array(confirmDraftAdoptionZ())
)

export const ConfirmDraftAdoptionResultSchema = lazyZodSchema(() =>
  z.discriminatedUnion('ok', [
    z.object({ ok: z.literal(true), confirmedTokens: z.array(s()) }),
    z.object({ ok: z.literal(false), reason: z.string() })
  ])
)

export const QueryOrCancelReleaseRequestSchema = lazyZodSchema(() =>
  z.object({
    transferId: s(),
    cancelIfStuck: z.boolean().optional()
  })
)

export const ReleaseHoldQueryResultSchema = lazyZodSchema(() =>
  z.discriminatedUnion('status', [
    z.object({ status: z.literal('in-progress') }),
    z.object({
      status: z.literal('committed'),
      movedTabIds: z.array(s()).optional(),
      unmovedTabIds: z.array(s()).optional()
    }),
    z.object({ status: z.literal('aborted') }),
    z.object({ status: z.literal('unconfirmed') })
  ])
)
