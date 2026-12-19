import { randomUUID } from 'node:crypto'
import { agentSessionRefusalError } from '../../shared/agent-session/failures/agent-session-wire-refusals'
import type { AgentSessionRecord } from '../../shared/agent-session/lifecycle/agent-session-record'
import type { StructuredAgentSessionCaller } from '../native-chat/agent-session-wire/host/structured-agent-session-host-types'
import { mintAgentSessionOperationId } from '../runtime/orchestration/mailbox/structured-pointer/structured-pointer-operation-id'
import {
  hasPriorTruncationNotice,
  parseInlineChatSeedContext,
  readInlineChatBranchSeed
} from './inline-chat-branch-seed'
import { throwIfInlineChatAborted } from './inline-chat-git-error-classification'
import type {
  BranchInlineChatInWorkspaceInput,
  ForkInlineChatThreadInput,
  InlineChatBranchedThreadResult,
  InlineChatForkedThreadResult
} from './inline-chat-session-bridge-types'
import {
  buildInlineChatCreateEnvelope,
  commitTablessInlineChatFork,
  createTablessInlineChatSession,
  loadReplayedInlineChatThread,
  persistInlineChatOrRollback,
  runInlineChatPreCommit,
  type InlineChatSessionCreationContext
} from './inline-chat-session-creation'
import {
  buildInlineChatCreateOptions,
  InlineChatCrossWorktreeForkError,
  InlineChatThreadNotFoundError,
  isDeliveredInstructionsContextFreshForRecord,
  supportsInlineChatPermissionMode
} from './inline-chat-session-policy'
import { reserveInlineChatSessionLinkage } from './inline-chat-session-deletion'

export type InlineChatBranchingContext = InlineChatSessionCreationContext & {
  defaultCaller: StructuredAgentSessionCaller
  formatDeliveredInstructionsContext: (record: AgentSessionRecord) => string
  now: () => number
}

/** Same-worktree native fork: serialized via `serializeCreateIntent`, `tab: null`, inherits `delivered_instructions_key`. */
export async function forkInlineChatThread(
  ctx: InlineChatBranchingContext,
  input: ForkInlineChatThreadInput
): Promise<InlineChatForkedThreadResult> {
  throwIfInlineChatAborted(input.signal)
  const sourceThread = await ctx.db.getThreadById(input.sourceThreadId)
  throwIfInlineChatAborted(input.signal)
  if (!sourceThread) {
    throw new InlineChatThreadNotFoundError(input.sourceThreadId)
  }
  if (sourceThread.originWorktreeIdentityKey !== input.currentWorktreeIdentityKey) {
    throw new InlineChatCrossWorktreeForkError(
      sourceThread.id,
      sourceThread.originWorktreeIdentityKey,
      input.currentWorktreeIdentityKey
    )
  }
  const host = await runInlineChatPreCommit(input.signal, () => ctx.ensureHost())
  throwIfInlineChatAborted(input.signal)
  const sourceRecord = host.deps.store.getRecord(sourceThread.sessionId)
  if (!sourceRecord) {
    throw agentSessionRefusalError(
      'agent_session_identity_required',
      { reason: 'recordMissing' },
      `Source inline chat session ${sourceThread.sessionId} is missing.`
    )
  }
  const agent = sourceRecord.provider
  const caller = input.caller ?? ctx.defaultCaller
  const sessionId = input.sessionId ?? randomUUID()
  const clientOperationId = input.clientOperationId ?? mintAgentSessionOperationId(ctx.now())
  const title = input.title?.trim() || sourceThread.title
  const forkFrom = { sessionId: sourceThread.sessionId, throughItemId: input.throughItemId }
  const envelope = buildInlineChatCreateEnvelope({
    sessionId,
    clientOperationId,
    worktree: input.worktree,
    agent,
    forkFrom,
    ...(title ? { userConversationName: title } : {})
  })
  const linkage = await reserveInlineChatSessionLinkage(sessionId, () =>
    throwIfInlineChatAborted(input.signal)
  )
  try {
    return await host.serializeCreateIntent(caller.callerKey, envelope, async () => {
      throwIfInlineChatAborted(input.signal)
      const { replayed } = await commitTablessInlineChatFork(ctx, {
        host,
        envelope,
        worktree: input.worktree,
        agent,
        caller,
        forkFrom,
        userConversationName: title || undefined,
        ...(input.signal ? { signal: input.signal } : {})
      })
      if (replayed) {
        const existing = await loadReplayedInlineChatThread(ctx.db, sessionId)
        if (existing) {
          return {
            ...existing,
            sessionId,
            agentId: agent,
            supportsPermissionMode: supportsInlineChatPermissionMode(agent),
            replayed: true
          }
        }
      }
      const latestSourceRecord = host.deps.store.getRecord(sourceThread.sessionId) ?? sourceRecord
      const forkedRecord = host.deps.store.getRecord(sessionId)
      const shouldInherit =
        input.inheritDeliveredInstructions !== false &&
        sourceThread.deliveredInstructionsKey !== null &&
        (input.expectedInstructionsKey === undefined ||
          sourceThread.deliveredInstructionsKey === input.expectedInstructionsKey) &&
        isDeliveredInstructionsContextFreshForRecord(
          sourceThread.deliveredInstructionsContext,
          latestSourceRecord
        ) &&
        forkedRecord !== null
      const deliveredInstructionsKey = shouldInherit ? sourceThread.deliveredInstructionsKey : null
      const deliveredInstructionsContext = shouldInherit
        ? ctx.formatDeliveredInstructionsContext(forkedRecord)
        : null
      const persisted = await persistInlineChatOrRollback(
        ctx,
        sessionId,
        host,
        replayed,
        () =>
          ctx.db.createThreadOnAnchor(
            sourceThread.anchorId,
            {
              id: input.threadId,
              sessionId,
              parentThreadId: sourceThread.id,
              forkSourceItemId: input.throughItemId,
              forkKind: 'native-fork',
              originWorkspaceId: input.currentWorkspaceId,
              originWorktreeIdentityKey: input.currentWorktreeIdentityKey,
              title,
              seedContextJson: null,
              deliveredInstructionsKey,
              deliveredInstructionsContext
            },
            input.remoteKeys ?? []
          ),
        linkage
      )
      return {
        ...persisted,
        sessionId,
        agentId: agent,
        supportsPermissionMode: supportsInlineChatPermissionMode(agent),
        replayed
      }
    })
  } finally {
    linkage.release()
  }
}

/** Cross-worktree branch/continuation: reads source transcript through `throughItemId` and opens a fresh `tab: null` session. */
export async function branchInlineChatInWorkspace(
  ctx: InlineChatBranchingContext,
  input: BranchInlineChatInWorkspaceInput
): Promise<InlineChatBranchedThreadResult> {
  throwIfInlineChatAborted(input.signal)
  const sourceThread = await ctx.db.getThreadById(input.sourceThreadId)
  throwIfInlineChatAborted(input.signal)
  if (!sourceThread) {
    throw new InlineChatThreadNotFoundError(input.sourceThreadId)
  }
  const host = await runInlineChatPreCommit(input.signal, () => ctx.ensureHost())
  throwIfInlineChatAborted(input.signal)
  const agent =
    input.agent ??
    host.deps.store.getRecord(sourceThread.sessionId)?.provider ??
    host.deps.store.getConversation(sourceThread.sessionId)?.provider
  if (!agent) {
    throw agentSessionRefusalError(
      'agent_session_identity_required',
      { reason: 'recordMissing' },
      `Source inline chat session ${sourceThread.sessionId} is missing.`
    )
  }
  const caller = input.caller ?? ctx.defaultCaller
  const sessionId = input.sessionId ?? randomUUID()
  const clientOperationId = input.clientOperationId ?? mintAgentSessionOperationId(ctx.now())
  const title = input.title?.trim() || sourceThread.title
  const optionConfig = buildInlineChatCreateOptions({
    agent,
    permissionMode: input.permissionMode,
    options: input.options,
    selection: input.selection
  })
  const envelope = buildInlineChatCreateEnvelope({
    sessionId,
    clientOperationId,
    worktree: input.worktree,
    agent,
    options: optionConfig.options,
    optionsMode: input.optionsMode,
    ...(title ? { userConversationName: title } : {})
  })
  const linkage = await reserveInlineChatSessionLinkage(sessionId, () =>
    throwIfInlineChatAborted(input.signal)
  )
  try {
    return await host.serializeCreateIntent(caller.callerKey, envelope, async () => {
      throwIfInlineChatAborted(input.signal)
      const seed = await runInlineChatPreCommit(input.signal, () =>
        readInlineChatBranchSeed({
          host,
          sourceThread,
          throughItemId: input.throughItemId,
          maxBytes: input.maxPriorConversationBytes,
          ...(input.signal ? { signal: input.signal } : {})
        })
      )
      throwIfInlineChatAborted(input.signal)
      const { replayed } = await createTablessInlineChatSession(ctx, {
        host,
        envelope,
        worktree: input.worktree,
        agent,
        caller,
        options: optionConfig.options,
        optionsMode: input.optionsMode,
        userConversationName: title || undefined,
        ...(input.signal ? { signal: input.signal } : {})
      })
      if (replayed) {
        const existing = await loadReplayedInlineChatThread(ctx.db, sessionId)
        if (existing) {
          const persistedSeed = parseInlineChatSeedContext(existing.thread.seedContextJson)
          return {
            ...existing,
            sessionId,
            agentId: agent,
            supportsPermissionMode: optionConfig.supportsPermissionMode,
            permissionMode: optionConfig.permissionMode,
            seedContext: persistedSeed ?? seed.seedContext,
            seedTruncated: persistedSeed
              ? hasPriorTruncationNotice(persistedSeed.turns)
              : seed.truncated,
            replayed: true
          }
        }
      }
      const persisted = await persistInlineChatOrRollback(
        ctx,
        sessionId,
        host,
        replayed,
        () =>
          ctx.db.createThreadOnAnchor(
            sourceThread.anchorId,
            {
              id: input.threadId,
              sessionId,
              parentThreadId: sourceThread.id,
              forkSourceItemId: input.throughItemId ?? null,
              forkKind: 'cross-worktree-branch',
              originWorkspaceId: input.currentWorkspaceId,
              originWorktreeIdentityKey: input.currentWorktreeIdentityKey,
              title,
              seedContextJson: seed.seedContextJson,
              deliveredInstructionsKey: null,
              deliveredInstructionsContext: null
            },
            input.remoteKeys ?? []
          ),
        linkage
      )
      return {
        ...persisted,
        sessionId,
        agentId: agent,
        supportsPermissionMode: optionConfig.supportsPermissionMode,
        permissionMode: optionConfig.permissionMode,
        seedContext: seed.seedContext,
        seedTruncated: seed.truncated,
        replayed
      }
    })
  } finally {
    linkage.release()
  }
}
