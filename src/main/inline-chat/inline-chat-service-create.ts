import { createHash, randomUUID } from 'node:crypto'
import type { z } from 'zod'
import { agentSessionExecutionOptionsRecord } from '../../shared/agent-session/options/protocol/agent-session-execution-options'
import type {
  InlineChatCreateResult,
  ResolvedInlineAnchorStatus
} from '../../shared/inline-chat/inline-chat-types'
import type { InlineChatCreateParams } from '../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import type { StructuredAgentSessionCaller } from '../native-chat/agent-session-wire/host/structured-agent-session-host-types'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { resolveGitHeadSha } from './inline-chat-anchor-git-exec'
import type { InlineChatDatabaseClient } from './db-worker/inline-chat-db-client-interface'
import { InlineChatAnchorNotFoundError } from './inline-chat-errors'
import { isAbortError, throwIfInlineChatAborted } from './inline-chat-git-error-classification'
import type { InlineChatEventBus } from './inline-chat-event-bus'
import type { InlineChatRepoIdentityResolver } from './inline-chat-repo-identity'
import type { InlineChatSessionBridge } from './inline-chat-session-bridge'
import { safeReadInlineChatThreadBySession } from './inline-chat-session-creation'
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
  requireWritableDb: (options?: {
    createIfMissing?: boolean
  }) => Promise<InlineChatDatabaseClient | null>
  ensureHost: () => Promise<StructuredAgentSessionHost>
  ensureSessionBridge: (db: InlineChatDatabaseClient) => InlineChatSessionBridge
  metadataContext: () => MetadataReadContext
  forgetSession: (sessionId: string) => void
}

const DEFAULT_INLINE_CHAT_OPERATION_CALLER_KEY = 'inline-chat:host'

/** Derive a deterministic RFC-4122 UUID when `clientOperationId` is supplied so RPC retries replay identically. */
export function deriveInlineChatOperationSessionId(
  operationKind: 'create' | 'fork' | 'branch',
  caller: StructuredAgentSessionCaller | undefined,
  clientOperationId: string | undefined
): string {
  if (!clientOperationId) {
    return randomUUID()
  }
  const callerKey = caller?.callerKey ?? DEFAULT_INLINE_CHAT_OPERATION_CALLER_KEY
  const digest = createHash('sha256')
    .update(JSON.stringify(['inline-chat-op-session', operationKind, callerKey, clientOperationId]))
    .digest()
  const bytes = Uint8Array.from(digest.subarray(0, 16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Buffer.from(bytes).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

async function resolveBestEffortCommitHeadSha(
  repoRoot: string,
  wslDistro: string | undefined,
  signal: AbortSignal | undefined
): Promise<string | null> {
  throwIfInlineChatAborted(signal)
  try {
    const sha = await resolveGitHeadSha(repoRoot, {
      ...(wslDistro ? { wslDistro } : {}),
      ...(signal ? { signal } : {})
    })
    throwIfInlineChatAborted(signal)
    return sha
  } catch (error) {
    if (isAbortError(error, signal)) {
      throw error
    }
    return null
  }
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
  throwIfInlineChatAborted(signal)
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
    throwIfInlineChatAborted(signal)
    return identity.kind === 'git' ? identity.remoteKeys : []
  } catch (error) {
    if (isAbortError(error, signal)) {
      throw error
    }
    return []
  }
}

export async function createInlineChatAnchorOrThread(
  ctx: InlineChatServiceMutationContext,
  params: z.output<typeof InlineChatCreateParams>,
  caller?: StructuredAgentSessionCaller,
  signal?: AbortSignal
): Promise<InlineChatCreateResult> {
  throwIfInlineChatAborted(signal)
  const isOnExistingAnchor = 'anchorId' in params
  const db = await ctx.requireWritableDb({ createIfMissing: !isOnExistingAnchor })
  throwIfInlineChatAborted(signal)
  if (!db) {
    throw new InlineChatAnchorNotFoundError(isOnExistingAnchor ? params.anchorId : '')
  }
  const worktree = await resolveInlineChatWorktreeContext(ctx.runtime, params.worktree)
  throwIfInlineChatAborted(signal)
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
  const sessionId = deriveInlineChatOperationSessionId('create', caller, params.clientOperationId)
  const alreadyExistsInDb = Boolean(
    params.clientOperationId && (await db.getThreadBySessionId(sessionId))
  )
  throwIfInlineChatAborted(signal)
  const bridge = ctx.ensureSessionBridge(db)

  let target: Parameters<InlineChatSessionBridge['createRootThread']>[0]['target']
  let resolution: ResolvedInlineAnchorStatus
  const anchorIsFromHistoricalCommit = false

  if (isOnExistingAnchor) {
    const existing = await db.getAnchorById(params.anchorId)
    throwIfInlineChatAborted(signal)
    if (!existing) {
      throw new InlineChatAnchorNotFoundError(params.anchorId)
    }
    const remoteKeys = await readBestEffortWorktreeRemoteKeys(
      ctx,
      worktree,
      existing.anchorFilePath,
      signal
    )
    throwIfInlineChatAborted(signal)
    target = { kind: 'existing-anchor', anchorId: params.anchorId, remoteKeys }
    resolution = defaultInlineChatAnchorResolution(existing)
  } else {
    const { classified, repoRoot } = await classifyInlineChatWorktreeSelection(
      ctx,
      worktree,
      params,
      signal
    )
    resolution = {
      kind: 'anchored',
      currentStartLine: params.range.startLine,
      currentStartCol: params.range.startCol,
      currentEndLine: params.range.endLine,
      currentEndCol: params.range.endCol
    }
    const currentHeadSha =
      params.viewTarget.kind === 'commit'
        ? await resolveBestEffortCommitHeadSha(repoRoot, worktree.wslDistro, signal)
        : params.viewTarget.kind === 'index' || params.viewTarget.kind === 'working-tree'
          ? params.viewTarget.headSha
          : null
    throwIfInlineChatAborted(signal)
    const promptIsFromHistoricalCommit =
      params.viewTarget.kind === 'commit'
        ? currentHeadSha !== null
          ? classified.originCommitSha !== currentHeadSha
          : true
        : false
    if (!alreadyExistsInDb) {
      ctx.turnContextController.rememberSessionHint(sessionId, {
        anchorFilePath: classified.anchorFilePath,
        selectedLinesSha256: classified.selectedLinesSha256,
        reanchorEpoch: 0,
        languageId: params.languageId ?? null,
        viewTarget: params.viewTarget,
        isDiffOriginalSide: params.isDiffOriginalSide,
        currentHeadSha,
        isFromHistoricalCommit: promptIsFromHistoricalCommit,
        resolution
      })
    }
    target = { kind: 'new-anchor', anchor: classified }
  }

  throwIfInlineChatAborted(signal)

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
      clientOperationId: params.clientOperationId,
      ...(signal ? { signal } : {})
    })
  } catch (error) {
    if (!alreadyExistsInDb && !(await safeReadInlineChatThreadBySession(db, sessionId))) {
      ctx.turnContextController.forgetSession(sessionId)
    }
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
  const anchor = await projectAnchorWithThreadsResult({
    db,
    anchor: created.anchor,
    resolution,
    isFromHistoricalCommit: anchorIsFromHistoricalCommit,
    isAncestorCommit: true,
    currentWorktreeIdentityKey: worktree.worktreeIdentityKey,
    ctx: metadataCtx,
    threadOverrides
  })
  const thread =
    anchor.threads.find((entry) => entry.threadId === created.thread.id) ??
    (await projectSingleThreadResult({
      thread: created.thread,
      currentWorktreeIdentityKey: worktree.worktreeIdentityKey,
      ctx: metadataCtx,
      agentIdOverride: created.agentId,
      supportsPermissionModeOverride: created.supportsPermissionMode,
      messageCountFloor: firstMessage ? 1 : 0
    }))
  return { anchor, thread }
}
