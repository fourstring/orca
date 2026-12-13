import type { z } from 'zod'
import type { InlineChatReanchorResult } from '../../shared/inline-chat/inline-chat-types'
import type { InlineChatReanchorParams } from '../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import {
  classifyInlineChatAnchorForCreate,
  type ClassifiedInlineChatAnchor
} from './inline-chat-anchor-resolver'
import { InlineChatAnchorNotFoundError, InlineChatRepoUnavailableError } from './inline-chat-errors'
import { throwIfInlineChatAborted } from './inline-chat-git-error-classification'
import type { InlineChatServiceMutationContext } from './inline-chat-service-create'
import { projectAnchorWithThreadsResult } from './inline-chat-service-projections'
import {
  resolveInlineChatWorktreeContext,
  type ResolvedInlineChatWorktreeContext
} from './inline-chat-worktree-context'

export type InlineChatSelectionClassifyParams = Pick<
  z.output<typeof InlineChatReanchorParams>,
  | 'filePath'
  | 'viewTarget'
  | 'range'
  | 'selectedRawText'
  | 'selectedVisibleText'
  | 'visibleTextOccurrence'
  | 'mdBlockStartLine'
  | 'mdBlockEndLine'
  | 'dirtyBuffer'
>

export async function classifyInlineChatWorktreeSelection(
  ctx: InlineChatServiceMutationContext,
  worktree: ResolvedInlineChatWorktreeContext,
  params: InlineChatSelectionClassifyParams,
  signal?: AbortSignal
): Promise<{ classified: ClassifiedInlineChatAnchor; repoRoot: string }> {
  throwIfInlineChatAborted(signal)
  const repoIdentity = await ctx.repoIdentityResolver.resolve(
    worktree.workspaceRoot,
    params.filePath,
    {
      workspaceKind: worktree.workspaceKind,
      worktreeBaseRef: worktree.worktreeBaseRef,
      ...(worktree.wslDistro ? { wslDistro: worktree.wslDistro } : {}),
      ...(signal ? { signal } : {})
    }
  )
  throwIfInlineChatAborted(signal)
  if (repoIdentity.kind === 'unavailable') {
    throw new InlineChatRepoUnavailableError(repoIdentity.reason)
  }
  const classified = await classifyInlineChatAnchorForCreate(
    {
      repoIdentity,
      workspaceRoot: worktree.workspaceRoot,
      filePath: params.filePath,
      viewTarget: params.viewTarget,
      range: params.range,
      selectedRawText: params.selectedRawText,
      selectedVisibleText: params.selectedVisibleText,
      visibleTextOccurrence: params.visibleTextOccurrence,
      mdBlockStartLine: params.mdBlockStartLine,
      mdBlockEndLine: params.mdBlockEndLine,
      dirtyBuffer: params.dirtyBuffer,
      ownerWorktreeKey: worktree.worktreeIdentityKey,
      platform: ctx.platform
    },
    {
      ...(worktree.wslDistro ? { wslDistro: worktree.wslDistro } : {}),
      ...(signal ? { signal } : {})
    }
  )
  throwIfInlineChatAborted(signal)
  return { classified, repoRoot: repoIdentity.repoRoot }
}

export async function reanchorInlineChatServiceAnchor(
  ctx: InlineChatServiceMutationContext,
  params: z.output<typeof InlineChatReanchorParams>,
  signal?: AbortSignal
): Promise<InlineChatReanchorResult> {
  throwIfInlineChatAborted(signal)
  const db = await ctx.requireWritableDb({ createIfMissing: false })
  throwIfInlineChatAborted(signal)
  const previousAnchor = db ? await db.getAnchorById(params.anchorId) : null
  throwIfInlineChatAborted(signal)
  if (!db || !previousAnchor) {
    throw new InlineChatAnchorNotFoundError(params.anchorId)
  }
  const preThreads = await db.listThreadsForAnchor(params.anchorId)
  throwIfInlineChatAborted(signal)
  const worktree = await resolveInlineChatWorktreeContext(ctx.runtime, params.worktree)
  throwIfInlineChatAborted(signal)
  const { classified } = await classifyInlineChatWorktreeSelection(ctx, worktree, params, signal)
  throwIfInlineChatAborted(signal)
  const mutated = await db.reanchorAnchor({
    anchorId: params.anchorId,
    repoCommonDirKey: classified.repoCommonDirKey,
    remoteKeys: classified.remoteKeys,
    anchorKind: classified.anchorKind,
    uncommittedSource: classified.uncommittedSource,
    originCommitSha: classified.originCommitSha,
    originCommitSubject: classified.originCommitSubject,
    originCommitTimestamp: classified.originCommitTimestamp,
    baseCommitSha: classified.baseCommitSha,
    ownerWorktreeKey: classified.ownerWorktreeKey,
    anchorFilePath: classified.anchorFilePath,
    startLine: classified.startLine,
    startCol: classified.startCol,
    endLine: classified.endLine,
    endCol: classified.endCol,
    selectedRawText: classified.selectedRawText,
    selectedVisibleText: classified.selectedVisibleText,
    visibleTextOccurrence: classified.visibleTextOccurrence,
    mdBlockStartLine: classified.mdBlockStartLine,
    mdBlockEndLine: classified.mdBlockEndLine,
    selectedLinesSha256: classified.selectedLinesSha256,
    contextBefore: classified.contextBefore,
    contextAfter: classified.contextAfter
  })
  if (!mutated) {
    throw new InlineChatAnchorNotFoundError(params.anchorId)
  }
  for (const thread of preThreads) {
    ctx.turnContextController.forgetSession(thread.sessionId)
  }
  ctx.eventBus.emit({
    type: 'anchorUpdated',
    repoCommonDirKey: mutated.anchor.repoCommonDirKey,
    remoteKeys: mutated.remoteKeys,
    anchorId: mutated.anchor.id,
    anchorFilePath: mutated.anchor.anchorFilePath,
    ...(previousAnchor.anchorFilePath !== mutated.anchor.anchorFilePath
      ? { previousAnchorFilePath: previousAnchor.anchorFilePath }
      : {}),
    ...(mutated.mergedFromAnchorId ? { mergedFromAnchorId: mutated.mergedFromAnchorId } : {})
  })
  if (mutated.mergedFromAnchorId) {
    ctx.eventBus.emit({
      type: 'anchorDeleted',
      repoCommonDirKey: previousAnchor.repoCommonDirKey,
      remoteKeys: mutated.remoteKeys,
      anchorId: mutated.mergedFromAnchorId,
      anchorFilePath: previousAnchor.anchorFilePath
    })
  }
  const anchor = await projectAnchorWithThreadsResult({
    db,
    anchor: mutated.anchor,
    resolution: {
      kind: 'anchored',
      currentStartLine: params.range.startLine,
      currentStartCol: params.range.startCol,
      currentEndLine: params.range.endLine,
      currentEndCol: params.range.endCol
    },
    isFromHistoricalCommit: false,
    isAncestorCommit: true,
    currentWorktreeIdentityKey: worktree.worktreeIdentityKey,
    ctx: ctx.metadataContext()
  })
  return { anchor, mergedFromAnchorId: mutated.mergedFromAnchorId }
}
