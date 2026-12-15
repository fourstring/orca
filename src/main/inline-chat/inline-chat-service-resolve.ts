import type { z } from 'zod'
import type { ResolveInlineChatsForFileResult } from '../../shared/inline-chat/inline-chat-types'
import type { InlineChatResolveForFileParams } from '../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { resolveInlineChatAnchorsForFile } from './inline-chat-anchor-resolver'
import { buildEmptyAnchorResolutionResult } from './inline-chat-anchor-resolver-hooks'
import type { InlineChatEventBus } from './inline-chat-event-bus'
import type { InlineChatGitRenameTracker } from './inline-chat-git-rename-tracker'
import {
  toInlineChatRepoIdentitySummary,
  type InlineChatRepoIdentityResolver
} from './inline-chat-repo-identity'
import {
  projectResolvedInlineChatThread,
  readInlineChatSessionMetadataBatch
} from './inline-chat-session-metadata'
import {
  emitUncommittedMutationEvents,
  reconcileRepoThreadsSafely
} from './inline-chat-service-projections'
import type { InlineChatServiceRuntimeState } from './inline-chat-service-runtime-state'
import { createInlineChatTrunkKeepAliveHook } from './inline-chat-trunk-keep-alive'
import { createUncommittedInlineChatPromoter } from './inline-chat-uncommitted-promoter'
import {
  createInlineChatWorktreeBaseRefResolver,
  resolveInlineChatWorktreeContext
} from './inline-chat-worktree-context'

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
    projectThread: ({ thread, currentWorktreeIdentityKey }) =>
      projectResolvedInlineChatThread({
        thread,
        currentWorktreeIdentityKey,
        metadata: metadataBySession.get(thread.sessionId)
      })
  })
}
