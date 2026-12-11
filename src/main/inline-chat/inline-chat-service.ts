import type { z } from 'zod'
import type { OrcaChatDeleteResult } from '../../shared/agent-session/chat-deletion/orca-chat-delete'
import type * as Types from '../../shared/inline-chat/inline-chat-types'
import type * as RpcParams from '../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import type { StructuredAgentSessionCaller } from '../native-chat/agent-session-wire/host/structured-agent-session-host-types'
import type { StructuredAgentSessionTurnContext } from '../native-chat/agent-session-wire/structured-agent-session-turn-context'
import { peekOpenedAgentSessionRecordStore } from '../runtime/agent-session/records/agent-session-record-store-slot'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { resolveInlineChatAnchorsForFile } from './inline-chat-anchor-resolver'
import { buildEmptyAnchorResolutionResult } from './inline-chat-anchor-resolver-hooks'
import {
  InlineChatEventBus,
  type InlineChatEventListener,
  type InlineChatSubscribeOptions
} from './inline-chat-event-bus'
import {
  createInlineChatGitRenameTracker,
  type InlineChatGitRenameTracker
} from './inline-chat-git-rename-tracker'
import type { InlineChatObservedHost } from './inline-chat-host-observer'
import {
  createInlineChatRepoIdentityResolver,
  toInlineChatRepoIdentitySummary,
  type InlineChatRepoIdentityResolver
} from './inline-chat-repo-identity'
import {
  projectResolvedInlineChatThread,
  readInlineChatSessionMetadataBatch
} from './inline-chat-session-metadata'
import {
  branchInlineChatServiceThread,
  deleteInlineChatServiceAnchor,
  deleteInlineChatServiceThread,
  forkInlineChatServiceThread,
  renameInlineChatServiceThread
} from './inline-chat-service-branch-delete'
import {
  createInlineChatAnchorOrThread,
  type InlineChatServiceMutationContext
} from './inline-chat-service-create'
import {
  emitUncommittedMutationEvents,
  reconcileRepoThreadsSafely
} from './inline-chat-service-projections'
import { reanchorInlineChatServiceAnchor } from './inline-chat-service-reanchor'
import {
  INLINE_CHAT_DATABASE_FILENAME,
  InlineChatServiceRuntimeState
} from './inline-chat-service-runtime-state'
import { createInlineChatTrunkKeepAliveHook } from './inline-chat-trunk-keep-alive'
import { InlineChatTurnContextController } from './inline-chat-turn-context-wiring'
import { createUncommittedInlineChatPromoter } from './inline-chat-uncommitted-promoter'
import {
  createInlineChatWorktreeBaseRefResolver,
  resolveInlineChatWorktreeContext
} from './inline-chat-worktree-context'

export { INLINE_CHAT_DATABASE_FILENAME }

export type InlineChatServiceDeps = {
  runtime: OrcaRuntimeService
  dbPath?: string
  domainDbPath?: string | null
  isSqliteAvailable?: () => boolean
  getHost?: () => InlineChatObservedHost | null
  ensureHost?: () => Promise<StructuredAgentSessionHost>
  deleteOrcaChat?: (sessionId: string) => Promise<OrcaChatDeleteResult>
  subscribeHostChanged?: (listener: () => void) => () => void
  repoIdentityResolver?: InlineChatRepoIdentityResolver
  approvalTimeoutMs?: number
  orphanMinAgeMs?: number
  platform?: NodeJS.Platform
  now?: () => number
  logger?: Pick<Console, 'warn'>
}

export type InlineChatOperationOptions = {
  signal?: AbortSignal
}

/** Top-level per-runtime orchestrator for inline chat persistence, Git anchoring, sessions, and events. */
export class InlineChatService {
  private readonly platform: NodeJS.Platform
  private readonly now: () => number
  private readonly eventBus: InlineChatEventBus
  private readonly repoIdentityResolver: InlineChatRepoIdentityResolver
  private readonly renameTracker: InlineChatGitRenameTracker
  private readonly runtimeState: InlineChatServiceRuntimeState
  private readonly turnContextController: InlineChatTurnContextController

  constructor(private readonly deps: InlineChatServiceDeps) {
    this.platform = deps.platform ?? process.platform
    this.now = deps.now ?? Date.now
    const logger = deps.logger ?? console
    this.eventBus = new InlineChatEventBus(logger)
    this.repoIdentityResolver =
      deps.repoIdentityResolver ?? createInlineChatRepoIdentityResolver({ platform: this.platform })
    this.renameTracker = createInlineChatGitRenameTracker({
      now: this.now,
      registerInvalidation: true
    })
    this.runtimeState = new InlineChatServiceRuntimeState({
      runtime: deps.runtime,
      eventBus: this.eventBus,
      dbPath: deps.dbPath,
      domainDbPath: deps.domainDbPath,
      isSqliteAvailable: deps.isSqliteAvailable,
      getHost: deps.getHost,
      ensureHost: deps.ensureHost,
      deleteOrcaChat: deps.deleteOrcaChat,
      subscribeHostChanged: deps.subscribeHostChanged,
      approvalTimeoutMs: deps.approvalTimeoutMs,
      orphanMinAgeMs: deps.orphanMinAgeMs,
      platform: this.platform,
      now: this.now,
      logger
    })
    this.turnContextController = new InlineChatTurnContextController({
      getRecord: (sessionId) =>
        (
          this.runtimeState.getSameRuntimeHost()?.deps.store ?? peekOpenedAgentSessionRecordStore()
        )?.getRecord(sessionId) ?? null,
      getDatabaseIfAvailable: () => this.runtimeState.openDatabaseIfExists(),
      emitEvent: (event) => this.eventBus.emit(event),
      onTurnEnded: (sessionId) => this.runtimeState.emitThreadMessageCountUpdate(sessionId),
      logger,
      now: this.now
    })
  }

  capabilities(): Types.InlineChatCapabilities {
    return this.runtimeState.isSqliteAvailable()
      ? { supported: true }
      : { supported: false, reason: 'sqlite-unavailable' }
  }

  getTurnContext(): StructuredAgentSessionTurnContext {
    return this.turnContextController.turnContext
  }

  subscribe(listener: InlineChatEventListener, options?: InlineChatSubscribeOptions): () => void {
    return this.eventBus.subscribe(listener, options)
  }

  async resolveForFile(
    params: z.output<typeof RpcParams.InlineChatResolveForFileParams>,
    options: InlineChatOperationOptions = {}
  ): Promise<Types.ResolveInlineChatsForFileResult> {
    if (!this.runtimeState.isSqliteAvailable()) {
      return buildEmptyAnchorResolutionResult({ kind: 'unavailable', reason: 'git-error' })
    }
    const worktree = await resolveInlineChatWorktreeContext(this.deps.runtime, params.worktree)
    const repoIdentity = await this.repoIdentityResolver.resolve(
      worktree.workspaceRoot,
      params.filePath,
      {
        workspaceKind: worktree.workspaceKind,
        worktreeBaseRef: worktree.worktreeBaseRef,
        ...(worktree.wslDistro ? { wslDistro: worktree.wslDistro } : {}),
        ...(options.signal ? { signal: options.signal } : {})
      }
    )
    const identitySummary = toInlineChatRepoIdentitySummary(repoIdentity)
    if (repoIdentity.kind === 'unavailable') {
      return buildEmptyAnchorResolutionResult(identitySummary)
    }
    const db = this.runtimeState.openDatabaseIfExists()
    if (
      !db ||
      db.countAnchorsForRepo(repoIdentity.repoCommonDirKey, repoIdentity.remoteKeys) === 0
    ) {
      return buildEmptyAnchorResolutionResult(identitySummary)
    }

    const sameRuntimeHost = this.runtimeState.getSameRuntimeHost()
    this.runtimeState.scheduleOrphanSweepIfReady(sameRuntimeHost)
    reconcileRepoThreadsSafely({
      items: db.listAnchorsForRepo(repoIdentity.repoCommonDirKey, repoIdentity.remoteKeys),
      sameRuntimeHost,
      maintenance: this.runtimeState.ensureMaintenance(db),
      eventBus: this.eventBus,
      domainDbPath: this.runtimeState.resolveDomainDbPath(),
      onSessionPruned: (sessionId) => this.forgetSession(sessionId)
    })
    if (db.countAnchorsForRepo(repoIdentity.repoCommonDirKey, repoIdentity.remoteKeys) === 0) {
      return buildEmptyAnchorResolutionResult(identitySummary)
    }

    const remainingThreads = db
      .listAnchorsForRepo(repoIdentity.repoCommonDirKey, repoIdentity.remoteKeys)
      .flatMap((item) => item.threads)
    const metadataBySession = readInlineChatSessionMetadataBatch(
      remainingThreads.map((thread) => thread.sessionId),
      this.runtimeState.metadataContext()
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
        ...(options.signal ? { signal: options.signal } : {})
      },
      hooks: {
        discoverRenamedPaths: this.renameTracker.discoverRenamedPaths,
        keepAliveOnTrunk: createInlineChatTrunkKeepAliveHook({
          getWorktreeBaseRef: createInlineChatWorktreeBaseRefResolver(worktree, this.platform),
          now: this.now
        }),
        promoteUncommitted: createUncommittedInlineChatPromoter({
          onAnchorMutated: (event) => emitUncommittedMutationEvents(this.eventBus, event)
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

  create(
    params: z.output<typeof RpcParams.InlineChatCreateParams>,
    caller?: StructuredAgentSessionCaller,
    options: InlineChatOperationOptions = {}
  ): Promise<Types.InlineChatCreateResult> {
    return createInlineChatAnchorOrThread(this.mutationContext(), params, caller, options.signal)
  }

  fork(
    params: z.output<typeof RpcParams.InlineChatForkParams>,
    caller?: StructuredAgentSessionCaller,
    options: InlineChatOperationOptions = {}
  ): Promise<Types.InlineChatForkResult> {
    return forkInlineChatServiceThread(this.mutationContext(), params, caller, options.signal)
  }

  branchInWorkspace(
    params: z.output<typeof RpcParams.InlineChatBranchInWorkspaceParams>,
    caller?: StructuredAgentSessionCaller,
    options: InlineChatOperationOptions = {}
  ): Promise<Types.InlineChatForkResult> {
    return branchInlineChatServiceThread(this.mutationContext(), params, caller, options.signal)
  }

  reanchor(
    params: z.output<typeof RpcParams.InlineChatReanchorParams>,
    options: InlineChatOperationOptions = {}
  ): Promise<Types.InlineChatReanchorResult> {
    return reanchorInlineChatServiceAnchor(this.mutationContext(), params, options.signal)
  }

  renameThread(params: z.output<typeof RpcParams.InlineChatRenameThreadParams>): {
    thread: Types.ResolvedInlineChatThread
  } {
    return renameInlineChatServiceThread(this.mutationContext(), params)
  }

  deleteThread(
    params: z.output<typeof RpcParams.InlineChatDeleteThreadParams>
  ): Promise<Types.InlineChatDeleteResult> {
    return deleteInlineChatServiceThread(this.mutationContext(), params)
  }

  deleteAnchor(
    params: z.output<typeof RpcParams.InlineChatDeleteAnchorParams>
  ): Promise<Types.InlineChatDeleteResult> {
    return deleteInlineChatServiceAnchor(this.mutationContext(), params)
  }

  dispose(): void {
    this.runtimeState.dispose()
    this.turnContextController.clear()
    this.renameTracker.dispose()
    this.repoIdentityResolver.invalidate()
    this.eventBus.clear()
  }

  private forgetSession(sessionId: string): void {
    this.runtimeState.hostObserver.forgetSession(sessionId)
    this.turnContextController.forgetSession(sessionId)
  }

  private mutationContext(): InlineChatServiceMutationContext {
    return {
      runtime: this.deps.runtime,
      platform: this.platform,
      repoIdentityResolver: this.repoIdentityResolver,
      eventBus: this.eventBus,
      turnContextController: this.turnContextController,
      requireWritableDb: (options) => this.runtimeState.requireWritableDatabase(options),
      ensureSessionBridge: (db) => this.runtimeState.ensureSessionBridge(db),
      metadataContext: () => this.runtimeState.metadataContext(),
      forgetSession: (sessionId) => this.forgetSession(sessionId)
    }
  }
}

export function createInlineChatService(deps: InlineChatServiceDeps): InlineChatService {
  return new InlineChatService(deps)
}
