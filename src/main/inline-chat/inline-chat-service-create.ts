import { randomUUID } from 'node:crypto'
import type { z } from 'zod'
import { agentSessionExecutionOptionsRecord } from '../../shared/agent-session/options/protocol/agent-session-execution-options'
import type {
  InlineChatCreateResult,
  ResolvedInlineAnchorStatus
} from '../../shared/inline-chat/inline-chat-types'
import type { InlineChatCreateParams } from '../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import type { StructuredAgentSessionCaller } from '../native-chat/agent-session-wire/host/structured-agent-session-host-types'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import type { InlineChatDatabase } from './inline-chat-database'
import { InlineChatAnchorNotFoundError } from './inline-chat-errors'
import type { InlineChatEventBus } from './inline-chat-event-bus'
import type { InlineChatRepoIdentityResolver } from './inline-chat-repo-identity'
import type { InlineChatSessionBridge } from './inline-chat-session-bridge'
import { deriveInlineChatTitleFromFirstMessage } from './inline-chat-session-metadata'
import {
  emitThreadCreatedEvent,
  projectAnchorWithThreadsResult,
  projectSingleThreadResult,
  type MetadataReadContext
} from './inline-chat-service-projections'
import { classifyInlineChatWorktreeSelection } from './inline-chat-service-reanchor'
import { defaultInlineChatAnchorResolution } from './inline-chat-turn-context'
import type { InlineChatTurnContextController } from './inline-chat-turn-context-wiring'
import {
  resolveInlineChatWorktreeContext,
  type ResolvedInlineChatWorktreeContext
} from './inline-chat-worktree-context'

export type InlineChatServiceMutationContext = {
  runtime: OrcaRuntimeService
  platform: NodeJS.Platform
  repoIdentityResolver: InlineChatRepoIdentityResolver
  eventBus: InlineChatEventBus
  turnContextController: InlineChatTurnContextController
  requireWritableDb: (options?: { createIfMissing?: boolean }) => InlineChatDatabase | null
  ensureSessionBridge: (db: InlineChatDatabase) => InlineChatSessionBridge
  metadataContext: () => MetadataReadContext
  forgetSession: (sessionId: string) => void
}

export async function readBestEffortWorktreeRemoteKeys(
  ctx: InlineChatServiceMutationContext,
  worktree: Pick<
    ResolvedInlineChatWorktreeContext,
    'workspaceRoot' | 'workspaceKind' | 'worktreeBaseRef' | 'wslDistro'
  >,
  anchorFilePath: string,
  signal?: AbortSignal
): Promise<string[]> {
  try {
    const identity = await ctx.repoIdentityResolver.resolve(
      worktree.workspaceRoot,
      anchorFilePath,
      {
        workspaceKind: worktree.workspaceKind,
        worktreeBaseRef: worktree.worktreeBaseRef,
        ...(worktree.wslDistro ? { wslDistro: worktree.wslDistro } : {}),
        ...(signal ? { signal } : {})
      }
    )
    return identity.kind === 'git' ? identity.remoteKeys : []
  } catch {
    return []
  }
}

export async function createInlineChatAnchorOrThread(
  ctx: InlineChatServiceMutationContext,
  params: z.output<typeof InlineChatCreateParams>,
  caller?: StructuredAgentSessionCaller,
  signal?: AbortSignal
): Promise<InlineChatCreateResult> {
  const isOnExistingAnchor = 'anchorId' in params
  const db = ctx.requireWritableDb({ createIfMissing: !isOnExistingAnchor })
  if (!db) {
    throw new InlineChatAnchorNotFoundError(isOnExistingAnchor ? params.anchorId : '')
  }
  const worktree = await resolveInlineChatWorktreeContext(ctx.runtime, params.worktree)
  const firstMessage = params.firstMessage
    ? {
        clientMessageId: params.firstMessage.clientMessageId,
        body: params.firstMessage.body,
        ...(params.firstMessage.selection
          ? { selection: agentSessionExecutionOptionsRecord(params.firstMessage.selection) }
          : {})
      }
    : undefined
  const derivedTitle = deriveInlineChatTitleFromFirstMessage(firstMessage, params.title)
  const sessionId = randomUUID()
  const bridge = ctx.ensureSessionBridge(db)

  let target: Parameters<InlineChatSessionBridge['createRootThread']>[0]['target']
  let resolution: ResolvedInlineAnchorStatus
  let isFromHistoricalCommit = false

  if (isOnExistingAnchor) {
    const existing = db.getAnchorById(params.anchorId)
    if (!existing) {
      throw new InlineChatAnchorNotFoundError(params.anchorId)
    }
    const remoteKeys = await readBestEffortWorktreeRemoteKeys(
      ctx,
      worktree,
      existing.anchorFilePath,
      signal
    )
    target = { kind: 'existing-anchor', anchorId: params.anchorId, remoteKeys }
    resolution = defaultInlineChatAnchorResolution(existing)
  } else {
    const classified = await classifyInlineChatWorktreeSelection(ctx, worktree, params, signal)
    resolution = {
      kind: 'anchored',
      currentStartLine: params.range.startLine,
      currentStartCol: params.range.startCol,
      currentEndLine: params.range.endLine,
      currentEndCol: params.range.endCol
    }
    isFromHistoricalCommit =
      params.viewTarget.kind === 'commit' &&
      classified.originCommitSha !== null &&
      params.viewTarget.commitSha !== classified.originCommitSha
    const currentHeadSha =
      params.viewTarget.kind === 'index' || params.viewTarget.kind === 'working-tree'
        ? params.viewTarget.headSha
        : null
    ctx.turnContextController.rememberSessionHint(sessionId, {
      anchorFilePath: classified.anchorFilePath,
      selectedLinesSha256: classified.selectedLinesSha256,
      reanchorEpoch: 0,
      languageId: params.languageId ?? null,
      viewTarget: params.viewTarget,
      isDiffOriginalSide: params.isDiffOriginalSide,
      currentHeadSha,
      isFromHistoricalCommit,
      resolution
    })
    target = { kind: 'new-anchor', anchor: classified }
  }

  let created: Awaited<ReturnType<InlineChatSessionBridge['createRootThread']>>
  try {
    created = await bridge.createRootThread({
      sessionId,
      target,
      worktree: params.worktree,
      currentWorkspaceId: worktree.workspaceId,
      currentWorktreeIdentityKey: worktree.worktreeIdentityKey,
      agent: params.agent,
      caller,
      permissionMode: params.permissionMode,
      options: params.options,
      selection: params.selection,
      firstMessage,
      ...(derivedTitle ? { title: derivedTitle } : {}),
      clientOperationId: params.clientOperationId
    })
  } catch (error) {
    ctx.turnContextController.forgetSession(sessionId)
    throw error
  }

  if (!created.replayed) {
    if (!created.reusedAnchor) {
      ctx.eventBus.emit({
        type: 'anchorCreated',
        repoCommonDirKey: created.anchor.repoCommonDirKey,
        remoteKeys: created.remoteKeys,
        anchorId: created.anchor.id,
        anchorFilePath: created.anchor.anchorFilePath,
        anchorKind: created.anchor.anchorKind
      })
    }
    emitThreadCreatedEvent(ctx.eventBus, {
      repoCommonDirKey: created.anchor.repoCommonDirKey,
      remoteKeys: created.remoteKeys,
      anchor: created.anchor,
      thread: created.thread
    })
  }

  const threadOverrides = new Map([
    [
      created.thread.id,
      {
        agentId: created.agentId,
        supportsPermissionMode: created.supportsPermissionMode,
        messageCountFloor: firstMessage ? 1 : 0
      }
    ]
  ])
  const metadataCtx = ctx.metadataContext()
  const anchor = projectAnchorWithThreadsResult({
    db,
    anchor: created.anchor,
    resolution,
    isFromHistoricalCommit,
    isAncestorCommit: true,
    currentWorktreeIdentityKey: worktree.worktreeIdentityKey,
    ctx: metadataCtx,
    threadOverrides
  })
  const thread =
    anchor.threads.find((entry) => entry.threadId === created.thread.id) ??
    projectSingleThreadResult({
      thread: created.thread,
      currentWorktreeIdentityKey: worktree.worktreeIdentityKey,
      ctx: metadataCtx,
      agentIdOverride: created.agentId,
      supportsPermissionModeOverride: created.supportsPermissionMode,
      messageCountFloor: firstMessage ? 1 : 0
    })
  return { anchor, thread }
}
