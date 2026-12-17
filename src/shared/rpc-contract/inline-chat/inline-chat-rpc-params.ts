import * as z from 'zod'
import { AGENT_CHAT_PERMISSION_MODES } from '../../agent-launch/permissions/agent-chat-permission-mode'
import { AgentSessionSelectionSchema } from '../../agent-session/options/protocol/agent-session-execution-options'
import {
  isValidGitCommitSha,
  validateInlineChatRelativePath
} from '../../inline-chat/inline-chat-path-validation'
import { lazyZodSchema } from '../../schema/lazy-zod-schema'
import { isUtf8ByteLengthWithinLimit, measureUtf8ByteLength } from '../../text/utf8-byte-limits'
import { StructuredAgent } from '../structured-agent-session/structured-agent-session-core-params'
import { Identifier } from '../structured-agent-session/structured-agent-session-identifiers'
import {
  AgentSessionOptions,
  SendBody
} from '../structured-agent-session/structured-agent-session-message-params'

export const MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES = 1024 * 1024
export const MAX_INLINE_CHAT_DIRTY_HUNKS = 50_000
export const MAX_INLINE_CHAT_SELECTED_LINES = 50_000
export const MAX_INLINE_CHAT_CONTEXT_BYTES = 64 * 1024
export const MAX_INLINE_CHAT_TITLE_LENGTH = 200

const WORKTREE_SELECTOR_MAX_LENGTH = 4096

function utf8BoundedString(maxBytes: number, message: string, minLength = 0) {
  const base = minLength > 0 ? z.string().min(minLength) : z.string()
  return base.refine((value) => isUtf8ByteLengthWithinLimit(value, maxBytes), message)
}

function areSelectedLinesWithinUtf8Limit(lines: readonly string[], maxBytes: number): boolean {
  let totalBytes = 0
  for (let index = 0; index < lines.length; index += 1) {
    if (index > 0) {
      totalBytes += 1
      if (totalBytes > maxBytes) {
        return false
      }
    }
    const measured = measureUtf8ByteLength(lines[index], { stopAfterBytes: maxBytes - totalBytes })
    if (measured.exceededLimit) {
      return false
    }
    totalBytes += measured.byteLength
  }
  return true
}

const InlineChatEntityId = lazyZodSchema(() => Identifier('Invalid inline chat identifier'))

const InlineChatWorktreeSelector = lazyZodSchema(() =>
  Identifier('Invalid worktree selector', WORKTREE_SELECTOR_MAX_LENGTH)
)

const InlineChatPermissionChoiceSchema = lazyZodSchema(() =>
  z.enum(['own', ...AGENT_CHAT_PERMISSION_MODES])
)

const InlineChatThreadTitleSchema = lazyZodSchema(() =>
  z
    .string()
    .trim()
    .min(1, 'Thread title must not be empty')
    .max(MAX_INLINE_CHAT_TITLE_LENGTH, `Thread title exceeds ${MAX_INLINE_CHAT_TITLE_LENGTH} chars`)
)

export const InlineChatRelativePathSchema = lazyZodSchema(() =>
  z.string().superRefine((value, ctx) => {
    const result = validateInlineChatRelativePath(value)
    if (!result.ok) {
      ctx.addIssue({ code: 'custom', message: result.message })
    }
  })
)

export const InlineChatCommitShaSchema = lazyZodSchema(() =>
  z.string().refine(isValidGitCommitSha, 'Commit SHA must be 40 to 64 lowercase hex characters')
)

export const InlineChatViewTargetSchema = lazyZodSchema(() =>
  z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('commit'), commitSha: InlineChatCommitShaSchema }),
    z.strictObject({ kind: z.literal('index'), headSha: InlineChatCommitShaSchema.nullable() }),
    z.strictObject({
      kind: z.literal('working-tree'),
      headSha: InlineChatCommitShaSchema.nullable()
    }),
    z.strictObject({ kind: z.literal('folder') })
  ])
)

export const InlineChatLineRangeSchema = lazyZodSchema(() =>
  z
    .strictObject({
      startLine: z.number().int().min(1),
      startCol: z.number().int().min(1),
      endLine: z.number().int().min(1),
      endCol: z.number().int().min(1)
    })
    .refine(
      (range) =>
        range.endLine > range.startLine ||
        (range.endLine === range.startLine && range.endCol >= range.startCol),
      'Selection end must not precede start'
    )
)

const InlineChatLineDiffHunkSchema = lazyZodSchema(() =>
  z.strictObject({
    oldStart: z.number().int().min(0),
    oldCount: z.number().int().min(0),
    newStart: z.number().int().min(0),
    newCount: z.number().int().min(0)
  })
)

export const InlineChatDirtyBufferPayloadSchema = lazyZodSchema(() =>
  z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('full'),
      content: utf8BoundedString(
        MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES,
        'Unsaved buffer exceeds 1 MiB limit; send compact hunks instead'
      )
    }),
    z.strictObject({
      kind: z.literal('hunks'),
      hunks: z.array(InlineChatLineDiffHunkSchema).max(MAX_INLINE_CHAT_DIRTY_HUNKS),
      selectedLines: z
        .array(z.string())
        .min(1)
        .max(MAX_INLINE_CHAT_SELECTED_LINES)
        .refine(
          (lines) => areSelectedLinesWithinUtf8Limit(lines, MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES),
          'Selected lines exceed 1 MiB limit'
        ),
      contextBefore: utf8BoundedString(
        MAX_INLINE_CHAT_CONTEXT_BYTES,
        'Context before exceeds limit'
      ),
      contextAfter: utf8BoundedString(MAX_INLINE_CHAT_CONTEXT_BYTES, 'Context after exceeds limit')
    })
  ])
)

function buildAnchorSelectionFields() {
  const selectedText = (message: string) =>
    utf8BoundedString(MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES, message, 1)
  return {
    filePath: InlineChatRelativePathSchema,
    viewTarget: InlineChatViewTargetSchema,
    expectedIndexOid: z.string().regex(INDEX_OID).optional(),
    expectedContentSha256: z.string().regex(SHA256).optional(),
    range: InlineChatLineRangeSchema,
    selectedRawText: selectedText('Selected text exceeds 1 MiB limit'),
    selectedVisibleText: selectedText('Selected visible text exceeds 1 MiB limit')
      .nullable()
      .optional(),
    visibleTextOccurrence: z.number().int().nonnegative().nullable().optional(),
    mdBlockStartLine: z.number().int().min(1).nullable().optional(),
    mdBlockEndLine: z.number().int().min(1).nullable().optional(),
    dirtyBuffer: InlineChatDirtyBufferPayloadSchema.optional()
  }
}

function buildSharedCreateThreadFields() {
  return {
    worktree: InlineChatWorktreeSelector,
    agent: StructuredAgent,
    permissionMode: InlineChatPermissionChoiceSchema.optional(),
    options: AgentSessionOptions.optional(),
    selection: AgentSessionSelectionSchema.optional(),
    title: InlineChatThreadTitleSchema.optional(),
    firstMessage: z
      .strictObject({
        clientMessageId: Identifier('Invalid client message id'),
        body: SendBody,
        selection: AgentSessionSelectionSchema.optional()
      })
      .optional(),
    clientOperationId: Identifier('Invalid client operation id').optional()
  }
}

function validateOptionsOrSelection(
  params: { options?: unknown; selection?: unknown },
  ctx: z.RefinementCtx
): void {
  if (params.options !== undefined && params.selection !== undefined) {
    ctx.addIssue({ code: 'custom', message: 'Choose options or selection' })
  }
}

const INDEX_OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const SHA256 = /^[a-f0-9]{64}$/

function validateAnchorSelectionInvariants(
  params: z.output<z.ZodObject<ReturnType<typeof buildAnchorSelectionFields>>>,
  ctx: z.RefinementCtx
): void {
  if (params.expectedContentSha256 && params.dirtyBuffer) {
    ctx.addIssue({ code: 'custom', message: 'Content proof requires a clean selection' })
  }
  if (params.expectedIndexOid !== undefined && params.viewTarget.kind !== 'index') {
    ctx.addIssue({ code: 'custom', message: 'Index proof requires an index target' })
  }
  if (
    params.mdBlockStartLine != null &&
    params.mdBlockEndLine != null &&
    params.mdBlockEndLine < params.mdBlockStartLine
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['mdBlockEndLine'],
      message: 'Markdown block end line must be greater than or equal to start line'
    })
  }
  if (
    params.dirtyBuffer?.kind === 'hunks' &&
    params.dirtyBuffer.selectedLines.length !== params.range.endLine - params.range.startLine + 1
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['dirtyBuffer', 'selectedLines'],
      message: 'selectedLines length must match the inclusive line count of range'
    })
  }
}

export const InlineChatCapabilitiesParams = lazyZodSchema(() => z.strictObject({}))

export const InlineChatResolveForFileParams = lazyZodSchema(() =>
  z.strictObject({
    worktree: InlineChatWorktreeSelector,
    filePath: InlineChatRelativePathSchema,
    viewTarget: InlineChatViewTargetSchema,
    workingTreeOldPath: InlineChatRelativePathSchema.optional(),
    includeNonAncestorUnanchored: z.boolean().optional()
  })
)

export const InlineChatCreateNewAnchorParams = lazyZodSchema(() =>
  z
    .strictObject({
      ...buildSharedCreateThreadFields(),
      ...buildAnchorSelectionFields(),
      languageId: z.string().max(128).nullable().optional(),
      isDiffOriginalSide: z.boolean().optional()
    })
    .superRefine((params, ctx) => {
      validateAnchorSelectionInvariants(params, ctx)
      validateOptionsOrSelection(params, ctx)
    })
)

export const InlineChatCreateOnAnchorParams = lazyZodSchema(() =>
  z
    .strictObject({
      ...buildSharedCreateThreadFields(),
      anchorId: InlineChatEntityId
    })
    .superRefine(validateOptionsOrSelection)
)

export const InlineChatCreateParams = lazyZodSchema(() =>
  z.union([InlineChatCreateNewAnchorParams, InlineChatCreateOnAnchorParams])
)

export const InlineChatForkParams = lazyZodSchema(() =>
  z.strictObject({
    worktree: InlineChatWorktreeSelector,
    sourceThreadId: InlineChatEntityId,
    throughItemId: Identifier('Invalid fork item id', 4096),
    title: InlineChatThreadTitleSchema.optional(),
    clientOperationId: Identifier('Invalid client operation id').optional()
  })
)

export const InlineChatBranchInWorkspaceParams = lazyZodSchema(() =>
  z
    .strictObject({
      worktree: InlineChatWorktreeSelector,
      sourceThreadId: InlineChatEntityId,
      throughItemId: Identifier('Invalid fork item id', 4096).optional(),
      agent: StructuredAgent.optional(),
      permissionMode: InlineChatPermissionChoiceSchema.optional(),
      options: AgentSessionOptions.optional(),
      selection: AgentSessionSelectionSchema.optional(),
      title: InlineChatThreadTitleSchema.optional(),
      clientOperationId: Identifier('Invalid client operation id').optional()
    })
    .superRefine(validateOptionsOrSelection)
)

export const InlineChatReanchorParams = lazyZodSchema(() =>
  z
    .strictObject({
      worktree: InlineChatWorktreeSelector,
      anchorId: InlineChatEntityId,
      ...buildAnchorSelectionFields()
    })
    .superRefine(validateAnchorSelectionInvariants)
)

export const InlineChatRenameThreadParams = lazyZodSchema(() =>
  z.strictObject({ threadId: InlineChatEntityId, title: InlineChatThreadTitleSchema })
)

export const InlineChatDeleteThreadParams = lazyZodSchema(() =>
  z.strictObject({ threadId: InlineChatEntityId })
)

export const InlineChatDeleteAnchorParams = lazyZodSchema(() =>
  z.strictObject({ anchorId: InlineChatEntityId })
)

export const InlineChatSubscribeParams = lazyZodSchema(() =>
  z.strictObject({
    repoCommonDirKeys: z
      .array(Identifier('Invalid repo key', WORKTREE_SELECTOR_MAX_LENGTH))
      .max(256)
      .optional()
  })
)

export const InlineChatUnsubscribeParams = lazyZodSchema(() =>
  z.strictObject({ subscriptionId: Identifier('Missing subscriptionId') })
)
