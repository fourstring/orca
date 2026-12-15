import { randomUUID } from 'node:crypto'
import type { OrcaChatDeleteResult } from '../../shared/agent-session/chat-deletion/orca-chat-delete'
import type { AgentSessionRecord } from '../../shared/agent-session/lifecycle/agent-session-record'
import type { StructuredAgentSessionCaller } from '../native-chat/agent-session-wire/host/structured-agent-session-host-types'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { deleteOrcaChat } from '../native-chat/chat-deletion/orca-chat-delete'
import { mintAgentSessionOperationId } from '../runtime/orchestration/mailbox/structured-pointer/structured-pointer-operation-id'
import { InlineChatBranchSourceItemNotFoundError } from './inline-chat-branch-seed'
import { throwIfInlineChatAborted } from './inline-chat-git-error-classification'
import {
  branchInlineChatInWorkspace,
  forkInlineChatThread,
  type InlineChatBranchingContext
} from './inline-chat-session-branching'
import type {
  BranchInlineChatInWorkspaceInput,
  CreateInlineChatRootThreadInput,
  CreateInlineChatRootThreadTarget,
  ForkInlineChatThreadInput,
  InlineChatBranchedThreadResult,
  InlineChatBridgeDeleteAnchorResult,
  InlineChatBridgeDeleteThreadResult,
  InlineChatCreatedThreadResult,
  InlineChatForkedThreadResult,
  InlineChatSessionBridgeDeps
} from './inline-chat-session-bridge-types'
import {
  buildInlineChatCreateEnvelope,
  createTablessInlineChatSession,
  invalidateInlineChatBridgeIndex,
  loadReplayedInlineChatThread,
  persistInlineChatOrRollback,
  rollbackNewlyCreatedSession,
  runInlineChatPreCommit,
  type InlineChatSessionCreationContext,
  type InlineChatSessionDeleteFence
} from './inline-chat-session-creation'
import {
  deleteInlineChatAnchorAcrossDbs,
  deleteInlineChatThreadAcrossDbs,
  reserveInlineChatSessionLinkage
} from './inline-chat-session-deletion'
import {
  buildInlineChatCreateOptions,
  deriveInlineChatInitialTitle,
  InlineChatCrossWorktreeForkError,
  InlineChatThreadNotFoundError,
  resolveInlineChatPermissionConfig,
  serializeInlineChatDeliveredInstructionsContext,
  supportsInlineChatPermissionMode
} from './inline-chat-session-policy'

export {
  InlineChatBranchSourceItemNotFoundError,
  InlineChatCrossWorktreeForkError,
  InlineChatThreadNotFoundError,
  resolveInlineChatPermissionConfig,
  serializeInlineChatDeliveredInstructionsContext,
  supportsInlineChatPermissionMode
}
export type {
  BranchInlineChatInWorkspaceInput,
  CreateInlineChatRootThreadInput,
  CreateInlineChatRootThreadTarget,
  ForkInlineChatThreadInput,
  InlineChatBranchedThreadResult,
  InlineChatBridgeDeleteAnchorResult,
  InlineChatBridgeDeleteThreadResult,
  InlineChatCreatedThreadResult,
  InlineChatForkedThreadResult,
  InlineChatSessionBridgeDeps
}

const DEFAULT_INLINE_CHAT_CALLER: StructuredAgentSessionCaller = { callerKey: 'inline-chat:host' }

export class InlineChatSessionBridge {
  private readonly now: () => number
  private readonly logger: Pick<Console, 'warn'>
  private readonly formatDeliveredInstructionsContext: (record: AgentSessionRecord) => string

  constructor(private readonly deps: InlineChatSessionBridgeDeps) {
    this.now = deps.now ?? Date.now
    this.logger = deps.logger ?? console
    this.formatDeliveredInstructionsContext =
      deps.formatDeliveredInstructionsContext ?? serializeInlineChatDeliveredInstructionsContext
  }

  async createRootThread(
    input: CreateInlineChatRootThreadInput
  ): Promise<InlineChatCreatedThreadResult> {
    throwIfInlineChatAborted(input.signal)
    const caller = input.caller ?? DEFAULT_INLINE_CHAT_CALLER
    const sessionId = input.sessionId ?? randomUUID()
    const clientOperationId = input.clientOperationId ?? mintAgentSessionOperationId(this.now())
    const title = deriveInlineChatInitialTitle(input.firstMessage, input.title)
    const optionConfig = buildInlineChatCreateOptions({
      agent: input.agent,
      permissionMode: input.permissionMode,
      options: input.options,
      selection: input.selection
    })
    const ctx = this.creationContext()
    const linkage = await reserveInlineChatSessionLinkage(sessionId, () =>
      throwIfInlineChatAborted(input.signal)
    )
    try {
      const host = await runInlineChatPreCommit(input.signal, () => this.deps.ensureHost())
      throwIfInlineChatAborted(input.signal)
      const envelope = buildInlineChatCreateEnvelope({
        sessionId,
        clientOperationId,
        worktree: input.worktree,
        agent: input.agent,
        options: optionConfig.options,
        optionsMode: input.optionsMode,
        firstMessage: input.firstMessage,
        ...(title ? { userConversationName: title } : {})
      })
      const writeRootThread = async () => {
        const threadInput = {
          id: input.threadId,
          sessionId,
          forkKind: 'root' as const,
          originWorkspaceId: input.currentWorkspaceId,
          originWorktreeIdentityKey: input.currentWorktreeIdentityKey,
          title
        }
        if (input.target.kind === 'new-anchor') {
          return this.deps.db.createAnchorAndThread(input.target.anchor, threadInput)
        }
        const created = await this.deps.db.createThreadOnAnchor(
          input.target.anchorId,
          threadInput,
          input.target.remoteKeys ?? []
        )
        return { ...created, reusedAnchor: true }
      }
      return await host.serializeCreateIntent(caller.callerKey, envelope, async () => {
        throwIfInlineChatAborted(input.signal)
        let persistedInBeforeDelivery: Awaited<ReturnType<typeof writeRootThread>> | undefined
        let hasBeforeDeliveryError = false
        let beforeDeliveryError: unknown
        // Persist to inline-chats.db before opening-message delivery wakes so TurnContext sees the thread immediately, or withdraw firstMessage on failure.
        const prepareBeforeDelivery = input.firstMessage
          ? async (): Promise<void> => {
              try {
                persistedInBeforeDelivery = await writeRootThread()
              } catch (error) {
                hasBeforeDeliveryError = true
                beforeDeliveryError = error
              }
            }
          : undefined
        const beforeDelivery = input.firstMessage
          ? (): boolean => !hasBeforeDeliveryError
          : undefined
        const { replayed } = await createTablessInlineChatSession(ctx, {
          host,
          envelope,
          worktree: input.worktree,
          agent: input.agent,
          caller,
          options: optionConfig.options,
          optionsMode: input.optionsMode,
          firstMessage: input.firstMessage,
          userConversationName: title || undefined,
          prepareBeforeDelivery,
          beforeDelivery,
          ...(input.signal ? { signal: input.signal } : {})
        })
        if (hasBeforeDeliveryError) {
          if (!replayed) {
            await rollbackNewlyCreatedSession(ctx, sessionId, host, linkage)
          }
          throw beforeDeliveryError
        }
        if (persistedInBeforeDelivery !== undefined) {
          return {
            ...persistedInBeforeDelivery,
            sessionId,
            agentId: input.agent,
            supportsPermissionMode: optionConfig.supportsPermissionMode,
            permissionMode: optionConfig.permissionMode,
            replayed
          }
        }
        if (replayed) {
          const existing = await loadReplayedInlineChatThread(this.deps.db, sessionId)
          if (existing) {
            return {
              ...existing,
              reusedAnchor: true,
              sessionId,
              agentId: input.agent,
              supportsPermissionMode: optionConfig.supportsPermissionMode,
              permissionMode: optionConfig.permissionMode,
              replayed: true
            }
          }
        }
        const persisted = await persistInlineChatOrRollback(
          ctx,
          sessionId,
          host,
          replayed,
          writeRootThread,
          linkage
        )
        return {
          ...persisted,
          sessionId,
          agentId: input.agent,
          supportsPermissionMode: optionConfig.supportsPermissionMode,
          permissionMode: optionConfig.permissionMode,
          replayed
        }
      })
    } finally {
      linkage.release()
    }
  }

  forkThread(input: ForkInlineChatThreadInput): Promise<InlineChatForkedThreadResult> {
    return forkInlineChatThread(this.branchingContext(), input)
  }

  branchInWorkspace(
    input: BranchInlineChatInWorkspaceInput
  ): Promise<InlineChatBranchedThreadResult> {
    return branchInlineChatInWorkspace(this.branchingContext(), input)
  }

  deleteThread(threadId: string): Promise<InlineChatBridgeDeleteThreadResult> {
    return deleteInlineChatThreadAcrossDbs(this.deletionDeps(), threadId)
  }

  deleteAnchor(anchorId: string): Promise<InlineChatBridgeDeleteAnchorResult> {
    return deleteInlineChatAnchorAcrossDbs(this.deletionDeps(), anchorId)
  }

  async deleteSession(
    sessionId: string,
    fence?: InlineChatSessionDeleteFence
  ): Promise<OrcaChatDeleteResult> {
    if (fence?.isDisposed?.() || fence?.isStillEligibleSync?.() === false) {
      return { outcome: 'refused', reason: 'unavailable' }
    }
    const result = this.deps.deleteOrcaChat
      ? await this.deps.deleteOrcaChat(sessionId, fence)
      : await deleteOrcaChat(this.deps.runtime, sessionId, fence)
    if (result.outcome === 'deleted') {
      invalidateInlineChatBridgeIndex(this.deps.domainDbPath)
    }
    return result
  }

  private creationContext(): InlineChatSessionCreationContext {
    return {
      db: this.deps.db,
      runtime: this.deps.runtime,
      ensureHost: this.deps.ensureHost,
      deleteSession: (sessionId: string, fence?: InlineChatSessionDeleteFence) =>
        this.deleteSession(sessionId, fence),
      domainDbPath: this.deps.domainDbPath,
      logger: this.logger
    }
  }

  private branchingContext(): InlineChatBranchingContext {
    return {
      ...this.creationContext(),
      defaultCaller: DEFAULT_INLINE_CHAT_CALLER,
      formatDeliveredInstructionsContext: this.formatDeliveredInstructionsContext,
      now: this.now
    }
  }

  private deletionDeps() {
    const getHost = () =>
      this.deps.getHost ? this.deps.getHost() : getStructuredAgentSessionHost()
    const requireHost = this.deps.deleteOrcaChat === undefined
    return {
      db: this.deps.db,
      deleteSession: (sessionId: string, fence?: InlineChatSessionDeleteFence) =>
        this.deleteSession(sessionId, fence),
      getHost,
      resolveHost: async () => {
        const current = getHost()
        if (current || !requireHost) {
          return current
        }
        await this.deps.runtime.ensureStructuredAgentSessionHost()
        return getHost()
      },
      requireHost,
      isDisposed: this.deps.isDisposed,
      invalidateIndex: () => invalidateInlineChatBridgeIndex(this.deps.domainDbPath),
      logger: this.logger
    }
  }
}

export function createInlineChatSessionBridge(
  deps: InlineChatSessionBridgeDeps
): InlineChatSessionBridge {
  return new InlineChatSessionBridge(deps)
}
