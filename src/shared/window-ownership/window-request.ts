import { z } from 'zod'
import type { AgentListStatus } from '../agent-status/presentation/agent-list-status'
import type { ExecutionHostId } from '../execution-host/execution-host'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import { measureUtf8ByteLength } from '../text/utf8-byte-limits'
import { isTerminalLeafId } from '../workspace-layout/stable-pane-id'
import { isWorktreeHostIdentity } from '../worktree/host-qualified-identity'
import { parseExactHostId } from './window-claim-codec'
import {
  hasUniqueNoteSnapshotIds,
  noteSnapshotZ,
  resolveVerifiedNoteOwnerKey,
  type NoteReservationConflict
} from './window-note-reservation'

export const windowOperationSchema = lazyZodSchema(() =>
  z.enum(['openFile', 'listNoteTargets', 'deliverNotes'])
)

const text = (length: number) =>
  z
    .string()
    .min(1)
    .max(length)
    .refine((value) => !value.includes('\0'))
export const windowIdZ = () => text(512)
const resource = () => text(8192)
const coordinate = () => z.number().int().positive().max(2147483647)

export const windowDisplayZ = () =>
  z.strictObject({
    hostId: z.custom<ExecutionHostId>(
      (value) =>
        typeof value === 'string' && value.length <= 512 && parseExactHostId(value) !== null
    ),
    workspaceKey: resource().refine((key) => !isWorktreeHostIdentity(key)),
    server: z
      .strictObject({
        pairingRevision: z.number().int().nonnegative(),
        runtimeId: windowIdZ(),
        epoch: windowIdZ().optional()
      })
      .optional()
  })

export const noteTargetZ = () =>
  z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('agent-session'), entityId: windowIdZ() }),
    z.strictObject({
      kind: z.literal('terminal'),
      leafId: windowIdZ().refine(isTerminalLeafId),
      ptyId: windowIdZ(),
      handle: windowIdZ(),
      incarnationId: windowIdZ()
    })
  ])

const note = () => noteSnapshotZ()

const excerptText = () => text(16384)

const CANDIDATE_STATES = [
  'working',
  'monitoring',
  'blocked',
  'waiting',
  'interrupted',
  'failed',
  'done',
  'idle',
  'unverifiable',
  'unconfirmed',
  'permission'
] as const satisfies readonly AgentListStatus[]

function validDeliverNotesPayload(entry: {
  display: { hostId: ExecutionHostId; workspaceKey: string }
  ownerKey: string
  notes: readonly { id: string; source?: 'diff' | 'markdown'; selectedText?: string }[]
  format?: 'diff' | 'markdown'
  fallbackExcerpts?: Record<string, string>
}): boolean {
  if (
    !hasUniqueNoteSnapshotIds(entry.notes) ||
    resolveVerifiedNoteOwnerKey(entry.ownerKey, entry.display) === null
  ) {
    return false
  }
  if (entry.format === 'markdown' && !entry.notes.every((item) => item.source === 'markdown')) {
    return false
  }
  const excerpts = entry.fallbackExcerpts
  if (!excerpts) {
    return true
  }
  if (entry.format !== 'markdown') {
    return false
  }
  const keys = Object.keys(excerpts)
  if (keys.length > entry.notes.length) {
    return false
  }
  const noteById = new Map(entry.notes.map((item) => [item.id, item] as const))
  return keys.every((key) => {
    if (!Object.hasOwn(excerpts, key)) {
      return false
    }
    const matched = noteById.get(key)
    return Boolean(matched && matched.source === 'markdown' && !matched.selectedText?.trim())
  })
}

export const windowViewZ = () => z.strictObject({ tabId: windowIdZ(), entityId: resource() })

function withinBudget(value: unknown): boolean {
  return !measureUtf8ByteLength(JSON.stringify(value), { stopAfterBytes: 256 * 1024 }).exceededLimit
}

export const windowRequestSchema = lazyZodSchema(() => {
  const base = {
    v: z.literal(1),
    id: z.number().int().positive(),
    budgetMs: z.number().int().positive().max(30000),
    display: windowDisplayZ()
  }
  return z
    .discriminatedUnion('op', [
      z.strictObject({
        ...base,
        op: z.literal('openFile'),
        windowKey: windowIdZ(),
        action: z.discriminatedUnion('kind', [
          z.strictObject({ kind: z.literal('placement') }),
          z.strictObject({
            kind: z.literal('navigate'),
            view: windowViewZ(),
            position: z.strictObject({ line: coordinate(), column: coordinate() }).optional()
          })
        ])
      }),
      z.strictObject({ ...base, op: z.literal('listNoteTargets') }),
      z
        .strictObject({
          ...base,
          op: z.literal('deliverNotes'),
          target: noteTargetZ(),
          ownerKey: resource(),
          notes: z.array(note()).min(1).max(128),
          format: z.enum(['diff', 'markdown']).optional(),
          fallbackExcerpts: z.record(windowIdZ(), excerptText()).optional()
        })
        .refine(validDeliverNotesPayload)
    ])
    .refine(withinBudget)
})

export const routeRefusalZ = () =>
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
    'unsupported'
  ])

const refusal = () =>
  z.strictObject({
    status: z.literal('notExecuted'),
    reason: z.union([
      routeRefusalZ(),
      z.enum(['invalid_request', 'forbidden', 'busy', 'cancelled', 'timeout', 'id_conflict'])
    ])
  })

const uncertain = () =>
  z.strictObject({
    status: z.literal('unknown'),
    stage: z.enum(['dispatched', 'pasted', 'submitted', 'expired']),
    reason: z.enum(['timeout', 'cancelled', 'lost', 'unconfirmed'])
  })

const candidate = () =>
  z.strictObject({
    tabId: windowIdZ(),
    target: noteTargetZ(),
    name: text(256),
    disabledReason: text(256).optional(),
    agentType: text(64).optional(),
    state: z.enum(CANDIDATE_STATES).optional(),
    subtitle: text(256).optional(),
    lastActivityAt: z.number().finite().nonnegative().optional()
  })

export const windowReplySchema = lazyZodSchema(() =>
  z
    .strictObject({
      v: z.literal(1),
      attempt: z.uuid(),
      op: windowOperationSchema,
      result: z.union([
        refusal(),
        uncertain(),
        z.strictObject({ status: z.literal('selection'), activeGroupId: windowIdZ().nullable() }),
        z.strictObject({ status: z.literal('targets'), items: z.array(candidate()).max(64) }),
        z.strictObject({
          status: z.literal('completed'),
          stage: z.enum(['navigated', 'recorded', 'submitted']),
          tabId: windowIdZ()
        })
      ])
    })
    .refine(withinBudget)
)

export type WindowRequest = z.infer<typeof windowRequestSchema>
export type WindowReply = z.infer<typeof windowReplySchema>
export type WindowOperation = WindowRequest['op']
export type WindowReplyRefusal = Extract<WindowReply['result'], { status: 'notExecuted' }>
export type WindowRefusal = WindowReplyRefusal & {
  readonly noteConflict?: NoteReservationConflict
}
export type WindowUnknown = Extract<WindowReply['result'], { status: 'unknown' }>
export type NoteCandidate = z.infer<ReturnType<typeof candidate>>
export type WindowReceipt =
  | WindowRefusal
  | WindowUnknown
  | { status: 'placement'; windowKey: string; groupId: string }
  | { status: 'targets'; items: (NoteCandidate & { windowKey: string })[]; partial: boolean }
  | (Extract<WindowReply['result'], { status: 'completed' }> & { windowKey: string })

export type WindowDelivery = {
  attempt: string
  expiresAt: number
  groupId?: string
  tabId?: string
  readonly sameWindow?: boolean
  request: WindowRequest
}

export type WindowRequestHandlers = {
  [Operation in WindowOperation]?: (
    delivery: WindowDelivery & { request: Extract<WindowRequest, { op: Operation }> }
  ) => Promise<WindowReply['result']>
}
