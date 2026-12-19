import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { buildEmptyAnchorResolutionResult } from './inline-chat-anchor-resolver-hooks'
import type { InlineChatEventBus } from './inline-chat-event-bus'
import type { InlineChatGitRenameTracker } from './inline-chat-git-rename-tracker'
import {
  toInlineChatRepoIdentitySummary,
  type InlineChatRepoIdentityResolver
} from './inline-chat-repo-identity'
import {
  projectResolvedInlineChatThread,
  readFreshInlineChatSessionLiveState,
  readInlineChatSessionMetadataBatch
} from './inline-chat-session-metadata'
import {
  emitUncommittedMutationEvents,
  reconcileRepoThreadsSafely,
  projectAnchorWithThreadsResult
} from './inline-chat-service-projections'
import type { InlineChatServiceRuntimeState } from './inline-chat-service-runtime-state'
import { createInlineChatTrunkKeepAliveHook } from './inline-chat-trunk-keep-alive'
import { createUncommittedInlineChatPromoter } from './inline-chat-uncommitted-promoter'
import type { z } from 'zod'
import type {
  InlineChatReanchorResult,
  ResolveInlineChatsForFileResult
} from '../../shared/inline-chat/inline-chat-types'
import type {
  InlineChatReanchorParams,
  InlineChatResolveForFileParams
} from '../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import {
  classifyInlineChatAnchorForCreate,
  resolveInlineChatAnchorsForFile,
  type ClassifiedInlineChatAnchor
} from './inline-chat-anchor-resolver'
import { InlineChatAnchorNotFoundError, InlineChatRepoUnavailableError } from './inline-chat-errors'
import { throwIfInlineChatAborted } from './inline-chat-git-error-classification'
import { resolveGitHeadSha } from './inline-chat-anchor-git-exec'
import type { InlineChatServiceMutationContext } from './inline-chat-service-create'
import {
  createInlineChatWorktreeBaseRefResolver,
  resolveInlineChatWorktreeContext,
  type ResolvedInlineChatWorktreeContext
} from './inline-chat-worktree-context'

export type InlineChatSelectionClassifyParams = Omit<
  z.output<typeof InlineChatReanchorParams>,
  'anchorId' | 'worktree'
>

export async function classifyInlineChatWorktreeSelection(
  ctx: Pick<InlineChatServiceMutationContext, 'repoIdentityResolver' | 'platform'>,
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
  const { viewTarget } = params
  if (
    repoIdentity.kind === 'git' &&
    (viewTarget.kind === 'index' || viewTarget.kind === 'working-tree') &&
    viewTarget.headSha !== null &&
    viewTarget.headSha !==
      (await resolveGitHeadSha(repoIdentity.repoRoot, {
        signal,
        wslDistro: repoIdentity.wslDistro ?? worktree.wslDistro
      }))
  ) {
    throw new Error('HEAD has changed. Select the text again and reopen Quick chat.')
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
      expectedIndexOid: params.expectedIndexOid,
      expectedContentSha256: params.expectedContentSha256,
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

export type InlineChatServiceResolveContext = {
  runtime: OrcaRuntimeService
  platform: NodeJS.Platform
  now: () => number
  eventBus: InlineChatEventBus
  repoIdentityResolver: InlineChatRepoIdentityResolver
  renameTracker: InlineChatGitRenameTracker
  runtimeState: InlineChatServiceRuntimeState
  forgetSession: (sessionId: string) => void
}

export async function resolveInlineChatServiceForFile(
  ctx: InlineChatServiceResolveContext,
  params: z.output<typeof InlineChatResolveForFileParams>,
  signal?: AbortSignal
): Promise<ResolveInlineChatsForFileResult> {
  if (!ctx.runtimeState.isSqliteAvailable()) {
    return buildEmptyAnchorResolutionResult({ kind: 'unavailable', reason: 'git-error' })
  }
  const worktree = await resolveInlineChatWorktreeContext(ctx.runtime, params.worktree)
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
  const identitySummary = toInlineChatRepoIdentitySummary(repoIdentity)
  if (repoIdentity.kind === 'unavailable') {
    return buildEmptyAnchorResolutionResult(identitySummary)
  }
  const db = await ctx.runtimeState.openDatabaseIfExists()
  if (!db) {
    return buildEmptyAnchorResolutionResult(identitySummary)
  }
  const initialItems = await db.listAnchorsForRepo(
    repoIdentity.repoCommonDirKey,
    repoIdentity.remoteKeys
  )
  if (initialItems.length === 0) {
    return buildEmptyAnchorResolutionResult(identitySummary)
  }

  const sameRuntimeHost = ctx.runtimeState.getSameRuntimeHost()
  ctx.runtimeState.scheduleOrphanSweepIfReady(sameRuntimeHost)
  const prunedCount = await reconcileRepoThreadsSafely({
    items: initialItems,
    sameRuntimeHost,
    maintenance: ctx.runtimeState.ensureMaintenance(db),
    eventBus: ctx.eventBus,
    domainDbPath: ctx.runtimeState.resolveDomainDbPath(),
    onSessionPruned: (sessionId) => ctx.forgetSession(sessionId)
  })
  const activeItems =
    prunedCount > 0
      ? await db.listAnchorsForRepo(repoIdentity.repoCommonDirKey, repoIdentity.remoteKeys)
      : initialItems
  if (activeItems.length === 0) {
    return buildEmptyAnchorResolutionResult(identitySummary)
  }

  const remainingThreads = activeItems.flatMap((item) => item.threads)
  const metadataBySession = await readInlineChatSessionMetadataBatch(
    remainingThreads.map((thread) => thread.sessionId),
    ctx.runtimeState.metadataContext()
  )
  return resolveInlineChatAnchorsForFile({
    db,
    workspaceRoot: worktree.workspaceRoot,
    filePath: params.filePath,
    viewTarget: params.viewTarget,
    currentWorktreeKey: worktree.worktreeIdentityKey,
    workingTreeOldPath: params.workingTreeOldPath,
    includeNonAncestorUnanchored: params.includeNonAncestorUnanchored,
    repoIdentity,
    gitOptions: {
      ...(worktree.wslDistro ? { wslDistro: worktree.wslDistro } : {}),
      ...(signal ? { signal } : {})
    },
    hooks: {
      discoverRenamedPaths: ctx.renameTracker.discoverRenamedPaths,
      keepAliveOnTrunk: createInlineChatTrunkKeepAliveHook({
        getWorktreeBaseRef: createInlineChatWorktreeBaseRefResolver(worktree, ctx.platform),
        now: ctx.now
      }),
      promoteUncommitted: createUncommittedInlineChatPromoter({
        onAnchorMutated: (event) => emitUncommittedMutationEvents(ctx.eventBus, event)
      })
    },
    projectThread: ({ thread, currentWorktreeIdentityKey }) => {
      const metadata = metadataBySession.get(thread.sessionId)
      const liveState = readFreshInlineChatSessionLiveState(
        thread.sessionId,
        ctx.runtimeState.metadataContext()
      )
      return projectResolvedInlineChatThread({
        thread,
        currentWorktreeIdentityKey,
        metadata: metadata ? { ...metadata, liveState } : undefined
      })
    }
  })
}
