import type { z } from 'zod'
import type { OrcaChatDeleteResult } from '../../shared/agent-session/chat-deletion/orca-chat-delete'
import type * as Types from '../../shared/inline-chat/inline-chat-types'
import type * as RpcParams from '../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import type { StructuredAgentSessionCaller } from '../native-chat/agent-session-wire/host/structured-agent-session-host-types'
import type { StructuredAgentSessionTurnContext } from '../native-chat/agent-session-wire/structured-agent-session-turn-context'
import { peekOpenedAgentSessionRecordStore } from '../runtime/agent-session/records/agent-session-record-store-slot'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { registerInlineChatAnchorCacheInvalidationListener } from './inline-chat-anchor-cache'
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
  type InlineChatRepoIdentityResolver
} from './inline-chat-repo-identity'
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
  reanchorInlineChatServiceAnchor,
  resolveInlineChatServiceForFile
} from './inline-chat-service-reanchor'
import type { InlineChatDbWorkerClient } from './db-worker/inline-chat-db-worker-client'
import { InlineChatDatabaseReplacedError } from './inline-chat-database-types'
import {
  INLINE_CHAT_DATABASE_FILENAME,
  InlineChatServiceRuntimeState
} from './inline-chat-service-runtime-state'
import { InlineChatTurnContextController } from './inline-chat-turn-context-wiring'

export { INLINE_CHAT_DATABASE_FILENAME }

export type InlineChatServiceDeps = {
  runtime: OrcaRuntimeService
  dbPath?: string
  domainDbPath?: string | null
  dbWorkerClient?: InlineChatDbWorkerClient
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
  assertAgentAllowed?: (agent: string) => void
}

/** Top-level per-runtime orchestrator for inline chat persistence, Git anchoring, sessions, and events. */
export class InlineChatService {
  private readonly platform: NodeJS.Platform
  private readonly now: () => number
  private readonly eventBus: InlineChatEventBus
  private readonly repoIdentityResolver: InlineChatRepoIdentityResolver
  private readonly stopRepoIdentityInvalidation: () => void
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
    this.stopRepoIdentityInvalidation = registerInlineChatAnchorCacheInvalidationListener(
      (worktreePaths) => {
        if (!worktreePaths || worktreePaths.length === 0) {
          this.repoIdentityResolver.invalidate()
          return
        }
        for (const worktreePath of worktreePaths) {
          this.repoIdentityResolver.invalidate(worktreePath)
        }
      }
    )
    this.renameTracker = createInlineChatGitRenameTracker({
      now: this.now,
      registerInvalidation: true
    })
    this.runtimeState = new InlineChatServiceRuntimeState({
      runtime: deps.runtime,
      eventBus: this.eventBus,
      dbPath: deps.dbPath,
      domainDbPath: deps.domainDbPath,
      dbWorkerClient: deps.dbWorkerClient,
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
      peekDatabase: () => this.runtimeState.peekOpenDatabase(),
      emitEvent: (event) => this.eventBus.emit(event),
      onTurnEnded: (sessionId, turnId) =>
        this.runtimeState.emitThreadMessageCountUpdate(sessionId, turnId),
      logger,
      now: this.now
    })
  }

  capabilities(): Types.InlineChatCapabilities {
    return this.runtimeState.isSqliteAvailable()
      ? { supported: true, supportsIndexProof: true, supportsContentProof: true }
      : { supported: false, reason: 'sqlite-unavailable' }
  }

  getTurnContext(): StructuredAgentSessionTurnContext {
    return this.turnContextController.turnContext
  }

  subscribe(listener: InlineChatEventListener, options?: InlineChatSubscribeOptions): () => void {
    return this.eventBus.subscribe(listener, options)
  }

  resolveForFile(
    params: z.output<typeof RpcParams.InlineChatResolveForFileParams>,
    options: InlineChatOperationOptions = {}
  ): Promise<Types.ResolveInlineChatsForFileResult> {
    return resolveInlineChatServiceForFile(
      {
        runtime: this.deps.runtime,
        platform: this.platform,
        now: this.now,
        eventBus: this.eventBus,
        repoIdentityResolver: this.repoIdentityResolver,
        renameTracker: this.renameTracker,
        runtimeState: this.runtimeState,
        forgetSession: (sessionId) => this.forgetSession(sessionId)
      },
      params,
      options.signal
    )
  }

  create(
    params: z.output<typeof RpcParams.InlineChatCreateParams>,
    caller?: StructuredAgentSessionCaller,
    options: InlineChatOperationOptions = {}
  ): Promise<Types.InlineChatCreateResult> {
    return this.runMutation(() =>
      createInlineChatAnchorOrThread(this.mutationContext(), params, caller, options.signal)
    )
  }

  fork(
    params: z.output<typeof RpcParams.InlineChatForkParams>,
    caller?: StructuredAgentSessionCaller,
    options: InlineChatOperationOptions = {}
  ): Promise<Types.InlineChatForkResult> {
    return this.runMutation(() =>
      forkInlineChatServiceThread(
        this.mutationContext(),
        params,
        caller,
        options.signal,
        options.assertAgentAllowed
      )
    )
  }

  branchInWorkspace(
    params: z.output<typeof RpcParams.InlineChatBranchInWorkspaceParams>,
    caller?: StructuredAgentSessionCaller,
    options: InlineChatOperationOptions = {}
  ): Promise<Types.InlineChatForkResult> {
    return this.runMutation(() =>
      branchInlineChatServiceThread(
        this.mutationContext(),
        params,
        caller,
        options.signal,
        options.assertAgentAllowed
      )
    )
  }

  reanchor(
    params: z.output<typeof RpcParams.InlineChatReanchorParams>,
    options: InlineChatOperationOptions = {}
  ): Promise<Types.InlineChatReanchorResult> {
    return this.runMutation(() =>
      reanchorInlineChatServiceAnchor(this.mutationContext(), params, options.signal)
    )
  }

  renameThread(params: z.output<typeof RpcParams.InlineChatRenameThreadParams>): Promise<{
    thread: Types.ResolvedInlineChatThread
  }> {
    return this.runMutation(() => renameInlineChatServiceThread(this.mutationContext(), params))
  }

  deleteThread(
    params: z.output<typeof RpcParams.InlineChatDeleteThreadParams>
  ): Promise<Types.InlineChatDeleteResult> {
    return this.runMutation(() => deleteInlineChatServiceThread(this.mutationContext(), params))
  }

  deleteAnchor(
    params: z.output<typeof RpcParams.InlineChatDeleteAnchorParams>
  ): Promise<Types.InlineChatDeleteResult> {
    return this.runMutation(() => deleteInlineChatServiceAnchor(this.mutationContext(), params))
  }

  dispose(): Promise<void> {
    this.stopRepoIdentityInvalidation()
    const disposed = this.runtimeState.dispose()
    this.turnContextController.clear()
    this.renameTracker.dispose()
    this.repoIdentityResolver.invalidate()
    this.eventBus.clear()
    return disposed
  }

  private async runMutation<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action()
    } catch (error) {
      if (error instanceof InlineChatDatabaseReplacedError) {
        await this.runtimeState.dropReplacedDatabase()
      }
      throw error
    }
  }

  private forgetSession(sessionId: string): void {
    this.runtimeState.forgetSession(sessionId)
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
      ensureHost: () => this.runtimeState.ensureHost(),
      ensureSessionBridge: (db) => this.runtimeState.ensureSessionBridge(db),
      metadataContext: () => this.runtimeState.metadataContext(),
      forgetSession: (sessionId) => this.forgetSession(sessionId)
    }
  }
}

export function createInlineChatService(deps: InlineChatServiceDeps): InlineChatService {
  return new InlineChatService(deps)
}
