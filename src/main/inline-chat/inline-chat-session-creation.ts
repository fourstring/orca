import type { AgentSessionMutationEnvelope } from '../../shared/agent-session/agent-session-wire'
import { AgentSessionRefusalError } from '../../shared/agent-session/failures/agent-session-wire-refusals'
import type { StructuredAgentSessionFirstMessage } from '../../shared/agent-session/lifecycle/operations/structured-agent-session-create'
import type { StructuredAgentId } from '../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import type { StructuredAgentSessionCaller } from '../native-chat/agent-session-wire/host/structured-agent-session-host-types'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import {
  commitStructuredAgentSessionCreate,
  prepareStructuredAgentSessionCreateForWorktree,
  structuredAgentSessionCreateIntentFingerprint
} from '../runtime/rpc/methods/structured-sessions/creation/structured-agent-session-create'
import { resolveUncommittedStructuredCreate } from '../runtime/rpc/methods/structured-sessions/creation/structured-agent-session-precommit-refusal'
import type { InlineChatDatabaseClient } from './db-worker/inline-chat-db-client-interface'
import type { InlineChatAnchorRecord, InlineChatThreadRecord } from './inline-chat-database-types'
import { throwIfInlineChatAborted } from './inline-chat-git-error-classification'
import {
  invalidateInlineChatBridgeIndex,
  lookupInlineChatThreadBySessionStrict,
  persistInlineChatOrRollback,
  rollbackNewlyCreatedSession,
  safeReadInlineChatThreadBySession,
  type InlineChatRollbackContext,
  type InlineChatSessionDeleteFence,
  type InlineChatThreadLookupResult
} from './inline-chat-session-rollback'

export {
  invalidateInlineChatBridgeIndex,
  lookupInlineChatThreadBySessionStrict,
  persistInlineChatOrRollback,
  rollbackNewlyCreatedSession,
  safeReadInlineChatThreadBySession
}
export type { InlineChatSessionDeleteFence, InlineChatThreadLookupResult }

export type InlineChatSessionCreationContext = InlineChatRollbackContext & {
  runtime: OrcaRuntimeService
  ensureHost: () => Promise<StructuredAgentSessionHost>
}

export function buildInlineChatCreateEnvelope(params: {
  sessionId: string
  clientOperationId: string
  worktree: string
  agent: StructuredAgentId
  forkFrom?: { sessionId: string; throughItemId: string }
  options?: Readonly<Record<string, string>>
  optionsMode?: 'replace-model-selection'
  firstMessage?: StructuredAgentSessionFirstMessage
  userConversationName?: string
}): AgentSessionMutationEnvelope {
  const baseEnvelope: AgentSessionMutationEnvelope = {
    sessionId: params.sessionId,
    clientOperationId: params.clientOperationId,
    expectedRuntimeFence: null,
    payloadFingerprint: ''
  }
  return {
    ...baseEnvelope,
    payloadFingerprint: structuredAgentSessionCreateIntentFingerprint({
      envelope: baseEnvelope,
      worktree: params.worktree,
      agent: params.agent,
      purpose: 'inline-chat',
      ...(params.forkFrom ? { forkFrom: params.forkFrom } : {}),
      ...(params.options ? { options: params.options } : {}),
      ...(params.optionsMode ? { optionsMode: params.optionsMode } : {}),
      ...(params.firstMessage ? { firstMessage: params.firstMessage } : {}),
      ...(params.userConversationName ? { userConversationName: params.userConversationName } : {})
    })
  }
}

export async function loadReplayedInlineChatThread(
  db: InlineChatDatabaseClient,
  sessionId: string
): Promise<{
  anchor: InlineChatAnchorRecord
  remoteKeys: string[]
  thread: InlineChatThreadRecord
} | null> {
  const thread = await db.getThreadBySessionId(sessionId)
  if (!thread) {
    return null
  }
  const anchor = await db.getAnchorById(thread.anchorId)
  if (!anchor) {
    return null
  }
  return { anchor, remoteKeys: await db.getAnchorRemotes(anchor.id), thread }
}

async function closePreparedForkSafely(
  preparedFork: { close: () => Promise<void> } | undefined,
  logger: Pick<Console, 'warn'>
): Promise<void> {
  if (!preparedFork) {
    return
  }
  try {
    await preparedFork.close()
  } catch (cleanupError) {
    logger.warn('[inline-chat] Failed to close prepared fork resources:', cleanupError)
  }
}

/** Runs a pre-commit step so cancellation always wins over a concurrent pre-commit refusal or error. */
export async function runInlineChatPreCommit<T>(
  signal: AbortSignal | undefined,
  work: () => Promise<T>
): Promise<T> {
  throwIfInlineChatAborted(signal)
  try {
    return await work()
  } catch (error) {
    throwIfInlineChatAborted(signal)
    throw error
  }
}

/** Create an at-rest `purpose: 'inline-chat'` session in the background set with `tab: null`. */
export async function createTablessInlineChatSession(
  ctx: InlineChatSessionCreationContext,
  params: {
    host: StructuredAgentSessionHost
    envelope: AgentSessionMutationEnvelope
    worktree: string
    agent: StructuredAgentId
    caller: StructuredAgentSessionCaller
    options?: Readonly<Record<string, string>>
    optionsMode?: 'replace-model-selection'
    firstMessage?: StructuredAgentSessionFirstMessage
    userConversationName?: string
    prepareBeforeDelivery?: () => void | Promise<void>
    beforeDelivery?: () => boolean
    signal?: AbortSignal
  }
): Promise<{ replayed: boolean }> {
  const prepared = await runInlineChatPreCommit(params.signal, () =>
    resolveUncommittedStructuredCreate(
      () =>
        prepareStructuredAgentSessionCreateForWorktree({
          runtime: ctx.runtime,
          ensureHost: () => Promise.resolve(params.host),
          envelope: params.envelope,
          worktree: params.worktree,
          agent: params.agent,
          caller: params.caller,
          purpose: 'inline-chat',
          atRest: true,
          ...(params.options ? { options: params.options } : {}),
          ...(params.optionsMode ? { optionsMode: params.optionsMode } : {}),
          ...(params.firstMessage ? { firstMessage: params.firstMessage } : {}),
          ...(params.userConversationName
            ? { userConversationName: params.userConversationName }
            : {}),
          ...(params.prepareBeforeDelivery
            ? { prepareBeforeDelivery: params.prepareBeforeDelivery }
            : {}),
          ...(params.beforeDelivery ? { beforeDelivery: params.beforeDelivery } : {})
        }),
      params.agent
    )
  )
  if ('refusal' in prepared) {
    throwIfInlineChatAborted(params.signal)
    throw new AgentSessionRefusalError(prepared.refusal)
  }
  // Last pre-commit abort check: release prepared resources safely without masking AbortError.
  if (params.signal?.aborted) {
    await closePreparedForkSafely(prepared.attachParams.fork?.prepared, ctx.logger)
    throwIfInlineChatAborted(params.signal)
  }
  let commitResult: Awaited<ReturnType<typeof commitStructuredAgentSessionCreate>>
  try {
    commitResult = await commitStructuredAgentSessionCreate({
      runtime: ctx.runtime,
      caller: params.caller,
      prepared: { ...prepared, tab: null },
      activate: false,
      person: 'no-one'
    })
  } finally {
    await closePreparedForkSafely(prepared.attachParams.fork?.prepared, ctx.logger)
  }
  if (!commitResult.ok) {
    throw new AgentSessionRefusalError(commitResult.refusal)
  }
  invalidateInlineChatBridgeIndex(ctx.domainDbPath, params.host)
  return { replayed: commitResult.replayed }
}

/** Prepare and commit a same-worktree native fork (`atRest: true`, `tab: null`, no options/resumeFrom). */
export async function commitTablessInlineChatFork(
  ctx: InlineChatSessionCreationContext,
  params: {
    host: StructuredAgentSessionHost
    envelope: AgentSessionMutationEnvelope
    worktree: string
    agent: StructuredAgentId
    caller: StructuredAgentSessionCaller
    forkFrom: { sessionId: string; throughItemId: string }
    userConversationName?: string
    signal?: AbortSignal
  }
): Promise<{ replayed: boolean }> {
  const prepared = await runInlineChatPreCommit(params.signal, () =>
    resolveUncommittedStructuredCreate(
      () =>
        prepareStructuredAgentSessionCreateForWorktree({
          runtime: ctx.runtime,
          ensureHost: () => Promise.resolve(params.host),
          envelope: params.envelope,
          worktree: params.worktree,
          agent: params.agent,
          caller: params.caller,
          forkFrom: params.forkFrom,
          purpose: 'inline-chat',
          atRest: true,
          ...(params.userConversationName
            ? { userConversationName: params.userConversationName }
            : {})
        }),
      params.agent
    )
  )
  if ('refusal' in prepared) {
    throwIfInlineChatAborted(params.signal)
    throw new AgentSessionRefusalError(prepared.refusal)
  }
  if (params.signal?.aborted) {
    await closePreparedForkSafely(prepared.attachParams.fork?.prepared, ctx.logger)
    throwIfInlineChatAborted(params.signal)
  }
  let commitResult: Awaited<ReturnType<typeof commitStructuredAgentSessionCreate>>
  try {
    commitResult = await commitStructuredAgentSessionCreate({
      runtime: ctx.runtime,
      caller: params.caller,
      prepared: { ...prepared, tab: null },
      activate: false,
      person: 'no-one'
    })
  } finally {
    await closePreparedForkSafely(prepared.attachParams.fork?.prepared, ctx.logger)
  }
  if (!commitResult.ok) {
    throw new AgentSessionRefusalError(commitResult.refusal)
  }
  invalidateInlineChatBridgeIndex(ctx.domainDbPath, params.host)
  return { replayed: commitResult.replayed }
}
