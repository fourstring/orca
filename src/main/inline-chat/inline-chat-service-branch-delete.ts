import type { z } from 'zod'
import type {
  InlineChatDeleteResult,
  InlineChatForkResult,
  ResolvedInlineChatThread
} from '../../shared/inline-chat/inline-chat-types'
import type {
  InlineChatBranchInWorkspaceParams,
  InlineChatDeleteAnchorParams,
  InlineChatDeleteThreadParams,
  InlineChatForkParams,
  InlineChatRenameThreadParams
} from '../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import type { StructuredAgentSessionCaller } from '../native-chat/agent-session-wire/host/structured-agent-session-host-types'
import { throwIfInlineChatAborted } from './inline-chat-git-error-classification'
import { InlineChatThreadNotFoundError } from './inline-chat-session-bridge'
import {
  deriveInlineChatOperationSessionId,
  readBestEffortWorktreeRemoteKeys,
  type InlineChatServiceMutationContext
} from './inline-chat-service-create'
import {
  emitThreadCreatedEvent,
  projectSingleThreadResult
} from './inline-chat-service-projections'
import { computeInlineChatAnchorInstructionsKey } from './inline-chat-turn-context'
import { resolveInlineChatWorktreeContext } from './inline-chat-worktree-context'

async function assertSourceThreadAgentAllowed(
  ctx: InlineChatServiceMutationContext,
  sourceSessionId: string,
  explicitAgent: string | undefined,
  assertAgentAllowed: ((agent: string) => void) | undefined
): Promise<void> {
  if (!assertAgentAllowed) {
    return
  }
  if (explicitAgent) {
    assertAgentAllowed(explicitAgent)
    return
  }
  const host = await ctx.ensureHost()
  const sourceAgent =
    host.deps.store.getRecord(sourceSessionId)?.provider ??
    host.deps.store.getConversation(sourceSessionId)?.provider
  if (sourceAgent) {
    assertAgentAllowed(sourceAgent)
  }
}

export async function forkInlineChatServiceThread(
  ctx: InlineChatServiceMutationContext,
  params: z.output<typeof InlineChatForkParams>,
  caller?: StructuredAgentSessionCaller,
  signal?: AbortSignal,
  assertAgentAllowed?: (agent: string) => void
): Promise<InlineChatForkResult> {
  throwIfInlineChatAborted(signal)
  const db = await ctx.requireWritableDb({ createIfMissing: false })
  throwIfInlineChatAborted(signal)
  const sourceThread = db ? await db.getThreadById(params.sourceThreadId) : null
  throwIfInlineChatAborted(signal)
  if (!db || !sourceThread) {
    throw new InlineChatThreadNotFoundError(params.sourceThreadId)
  }
  await assertSourceThreadAgentAllowed(ctx, sourceThread.sessionId, undefined, assertAgentAllowed)
  throwIfInlineChatAborted(signal)
  const worktree = await resolveInlineChatWorktreeContext(ctx.runtime, params.worktree)
  throwIfInlineChatAborted(signal)
  const sourceAnchor = await db.getAnchorById(sourceThread.anchorId)
  throwIfInlineChatAborted(signal)
  const expectedInstructionsKey = sourceAnchor
    ? computeInlineChatAnchorInstructionsKey(sourceAnchor, sourceThread)
    : undefined
  const remoteKeys = sourceAnchor
    ? await readBestEffortWorktreeRemoteKeys(ctx, worktree, sourceAnchor.anchorFilePath, signal)
    : []
  throwIfInlineChatAborted(signal)
  const sessionId = deriveInlineChatOperationSessionId('fork', caller, params.clientOperationId)
  const forked = await ctx.ensureSessionBridge(db).forkThread({
    sessionId,
    worktree: params.worktree,
    currentWorkspaceId: worktree.workspaceId,
    currentWorktreeIdentityKey: worktree.worktreeIdentityKey,
    sourceThreadId: params.sourceThreadId,
    throughItemId: params.throughItemId,
    caller,
    title: params.title,
    remoteKeys,
    expectedInstructionsKey,
    clientOperationId: params.clientOperationId
  })
  if (!forked.replayed) {
    emitThreadCreatedEvent(ctx.eventBus, {
      repoCommonDirKey: forked.anchor.repoCommonDirKey,
      remoteKeys: forked.remoteKeys,
      anchor: forked.anchor,
      thread: forked.thread
    })
  }
  return {
    thread: await projectSingleThreadResult({
      thread: forked.thread,
      currentWorktreeIdentityKey: worktree.worktreeIdentityKey,
      ctx: ctx.metadataContext(),
      agentIdOverride: forked.agentId,
      supportsPermissionModeOverride: forked.supportsPermissionMode
    })
  }
}

export async function branchInlineChatServiceThread(
  ctx: InlineChatServiceMutationContext,
  params: z.output<typeof InlineChatBranchInWorkspaceParams>,
  caller?: StructuredAgentSessionCaller,
  signal?: AbortSignal,
  assertAgentAllowed?: (agent: string) => void
): Promise<InlineChatForkResult> {
  throwIfInlineChatAborted(signal)
  const db = await ctx.requireWritableDb({ createIfMissing: false })
  throwIfInlineChatAborted(signal)
  const sourceThread = db ? await db.getThreadById(params.sourceThreadId) : null
  throwIfInlineChatAborted(signal)
  if (!db || !sourceThread) {
    throw new InlineChatThreadNotFoundError(params.sourceThreadId)
  }
  await assertSourceThreadAgentAllowed(
    ctx,
    sourceThread.sessionId,
    params.agent,
    assertAgentAllowed
  )
  throwIfInlineChatAborted(signal)
  const worktree = await resolveInlineChatWorktreeContext(ctx.runtime, params.worktree)
  throwIfInlineChatAborted(signal)
  const sourceAnchor = await db.getAnchorById(sourceThread.anchorId)
  throwIfInlineChatAborted(signal)
  const remoteKeys = sourceAnchor
    ? await readBestEffortWorktreeRemoteKeys(ctx, worktree, sourceAnchor.anchorFilePath, signal)
    : []
  throwIfInlineChatAborted(signal)
  const sessionId = deriveInlineChatOperationSessionId('branch', caller, params.clientOperationId)
  const branched = await ctx.ensureSessionBridge(db).branchInWorkspace({
    sessionId,
    worktree: params.worktree,
    currentWorkspaceId: worktree.workspaceId,
    currentWorktreeIdentityKey: worktree.worktreeIdentityKey,
    sourceThreadId: params.sourceThreadId,
    throughItemId: params.throughItemId,
    agent: params.agent,
    caller,
    permissionMode: params.permissionMode,
    options: params.options,
    selection: params.selection,
    title: params.title,
    remoteKeys,
    clientOperationId: params.clientOperationId
  })
  if (!branched.replayed) {
    emitThreadCreatedEvent(ctx.eventBus, {
      repoCommonDirKey: branched.anchor.repoCommonDirKey,
      remoteKeys: branched.remoteKeys,
      anchor: branched.anchor,
      thread: branched.thread
    })
  }
  return {
    thread: await projectSingleThreadResult({
      thread: branched.thread,
      currentWorktreeIdentityKey: worktree.worktreeIdentityKey,
      ctx: ctx.metadataContext(),
      agentIdOverride: branched.agentId,
      supportsPermissionModeOverride: branched.supportsPermissionMode
    })
  }
}

export async function deleteInlineChatServiceThread(
  ctx: InlineChatServiceMutationContext,
  params: z.output<typeof InlineChatDeleteThreadParams>
): Promise<InlineChatDeleteResult> {
  const db = await ctx.requireWritableDb({ createIfMissing: false })
  if (!db) {
    return { outcome: 'deleted' }
  }
  const result = await ctx.ensureSessionBridge(db).deleteThread(params.threadId)
  if (result.outcome === 'refused') {
    return { outcome: 'refused', reason: result.reason }
  }
  const removed = result.deletedThread
  if (removed?.deleted && removed.anchorId && removed.sessionId && removed.repoCommonDirKey) {
    ctx.forgetSession(removed.sessionId)
    ctx.eventBus.emit({
      type: 'threadDeleted',
      repoCommonDirKey: removed.repoCommonDirKey,
      remoteKeys: removed.remoteKeys,
      anchorId: removed.anchorId,
      threadId: params.threadId,
      sessionId: removed.sessionId,
      anchorDeleted: removed.anchorDeleted
    })
    if (removed.anchorDeleted && removed.anchorFilePath) {
      ctx.eventBus.emit({
        type: 'anchorDeleted',
        repoCommonDirKey: removed.repoCommonDirKey,
        remoteKeys: removed.remoteKeys,
        anchorId: removed.anchorId,
        anchorFilePath: removed.anchorFilePath
      })
    }
  }
  return {
    outcome: 'deleted',
    ...(result.deletedAnchorId ? { deletedAnchorId: result.deletedAnchorId } : {})
  }
}

export async function deleteInlineChatServiceAnchor(
  ctx: InlineChatServiceMutationContext,
  params: z.output<typeof InlineChatDeleteAnchorParams>
): Promise<InlineChatDeleteResult> {
  const db = await ctx.requireWritableDb({ createIfMissing: false })
  if (!db) {
    return { outcome: 'deleted' }
  }
  const preThreads = await db.listThreadsForAnchor(params.anchorId)
  const threadIdBySession = new Map(preThreads.map((thread) => [thread.sessionId, thread.id]))
  const result = await ctx.ensureSessionBridge(db).deleteAnchor(params.anchorId)
  if (result.outcome === 'refused') {
    for (const removed of result.partiallyDeletedThreads) {
      if (removed.deleted && removed.anchorId && removed.sessionId && removed.repoCommonDirKey) {
        ctx.forgetSession(removed.sessionId)
        ctx.eventBus.emit({
          type: 'threadDeleted',
          repoCommonDirKey: removed.repoCommonDirKey,
          remoteKeys: removed.remoteKeys,
          anchorId: removed.anchorId,
          threadId: threadIdBySession.get(removed.sessionId) ?? removed.sessionId,
          sessionId: removed.sessionId,
          anchorDeleted: removed.anchorDeleted
        })
        if (removed.anchorDeleted && removed.anchorFilePath) {
          ctx.eventBus.emit({
            type: 'anchorDeleted',
            repoCommonDirKey: removed.repoCommonDirKey,
            remoteKeys: removed.remoteKeys,
            anchorId: removed.anchorId,
            anchorFilePath: removed.anchorFilePath
          })
        }
      }
    }
    return { outcome: 'refused', reason: result.reason }
  }
  const deletedAnchor = result.deletedAnchor
  if (deletedAnchor?.deleted && deletedAnchor.repoCommonDirKey && deletedAnchor.anchorFilePath) {
    for (const sessionId of deletedAnchor.deletedSessionIds) {
      ctx.forgetSession(sessionId)
    }
    ctx.eventBus.emit({
      type: 'anchorDeleted',
      repoCommonDirKey: deletedAnchor.repoCommonDirKey,
      remoteKeys: deletedAnchor.remoteKeys,
      anchorId: params.anchorId,
      anchorFilePath: deletedAnchor.anchorFilePath
    })
  }
  return {
    outcome: 'deleted',
    ...(result.deletedAnchorId ? { deletedAnchorId: result.deletedAnchorId } : {})
  }
}

export async function renameInlineChatServiceThread(
  ctx: InlineChatServiceMutationContext,
  params: z.output<typeof InlineChatRenameThreadParams>
): Promise<{ thread: ResolvedInlineChatThread }> {
  const db = await ctx.requireWritableDb({ createIfMissing: false })
  const updated = db ? await db.renameThread(params.threadId, params.title.trim()) : null
  if (!db || !updated) {
    throw new InlineChatThreadNotFoundError(params.threadId)
  }
  const anchor = await db.getAnchorById(updated.anchorId)
  if (anchor) {
    ctx.eventBus.emit({
      type: 'threadUpdated',
      repoCommonDirKey: anchor.repoCommonDirKey,
      remoteKeys: await db.getAnchorRemotes(anchor.id),
      anchorId: updated.anchorId,
      threadId: updated.id,
      sessionId: updated.sessionId,
      title: updated.title,
      updatedAt: updated.updatedAt
    })
  }
  return {
    thread: await projectSingleThreadResult({
      thread: updated,
      currentWorktreeIdentityKey: null,
      ctx: ctx.metadataContext()
    })
  }
}
