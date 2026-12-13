import type { AgentSessionMutationEnvelope } from '../../shared/agent-session/agent-session-wire'
import type { OrcaChatDeleteResult } from '../../shared/agent-session/chat-deletion/orca-chat-delete'
import { AgentSessionRefusalError } from '../../shared/agent-session/failures/agent-session-wire-refusals'
import type { StructuredAgentSessionFirstMessage } from '../../shared/agent-session/lifecycle/operations/structured-agent-session-create'
import type { StructuredAgentId } from '../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle'
import { journalDomainDatabasePath } from '../native-chat/agent-session-journal/database/journal-host-database'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import type { StructuredAgentSessionCaller } from '../native-chat/agent-session-wire/host/structured-agent-session-host-types'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import {
  commitStructuredAgentSessionCreate,
  prepareStructuredAgentSessionCreateForWorktree,
  structuredAgentSessionCreateIntentFingerprint
} from '../runtime/rpc/methods/structured-sessions/creation/structured-agent-session-create'
import { resolveUncommittedStructuredCreate } from '../runtime/rpc/methods/structured-sessions/creation/structured-agent-session-precommit-refusal'
import type { InlineChatDatabaseClient } from './db-worker/inline-chat-db-client-interface'
import type { InlineChatAnchorRecord, InlineChatThreadRecord } from './inline-chat-database-types'
import { invalidateInlineChatProviderHandleIndex } from './inline-chat-provider-handle-index'

export type InlineChatSessionCreationContext = {
  db: InlineChatDatabaseClient
  runtime: OrcaRuntimeService
  ensureHost: () => Promise<StructuredAgentSessionHost>
  deleteSession: (sessionId: string) => Promise<OrcaChatDeleteResult>
  domainDbPath?: string
  logger: Pick<Console, 'warn'>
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

export function invalidateInlineChatBridgeIndex(
  domainDbPath: string | undefined,
  host?: StructuredAgentSessionHost
): void {
  const activeHost = host ?? getStructuredAgentSessionHost()
  const resolvedPath =
    domainDbPath ??
    (activeHost
      ? journalDomainDatabasePath(activeHost.deps.journalDatabase.stateDirectory)
      : undefined)
  invalidateInlineChatProviderHandleIndex(resolvedPath)
}

export async function safeReadInlineChatThreadBySession(
  db: InlineChatDatabaseClient,
  sessionId: string
): Promise<InlineChatThreadRecord | null> {
  try {
    return db.isOpen() ? await db.getThreadBySessionId(sessionId) : null
  } catch {
    return null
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
  }
): Promise<{ replayed: boolean }> {
  const prepared = await resolveUncommittedStructuredCreate(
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
  if ('refusal' in prepared) {
    throw new AgentSessionRefusalError(prepared.refusal)
  }
  const commitResult = await commitStructuredAgentSessionCreate({
    runtime: ctx.runtime,
    caller: params.caller,
    prepared: { ...prepared, tab: null },
    activate: false
  })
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
  }
): Promise<{ replayed: boolean }> {
  const prepared = await resolveUncommittedStructuredCreate(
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
  if ('refusal' in prepared) {
    throw new AgentSessionRefusalError(prepared.refusal)
  }
  let commitResult: Awaited<ReturnType<typeof commitStructuredAgentSessionCreate>>
  try {
    commitResult = await commitStructuredAgentSessionCreate({
      runtime: ctx.runtime,
      caller: params.caller,
      prepared: { ...prepared, tab: null },
      activate: false
    })
  } finally {
    await prepared.attachParams.fork?.prepared.close()
  }
  if (!commitResult.ok) {
    throw new AgentSessionRefusalError(commitResult.refusal)
  }
  invalidateInlineChatBridgeIndex(ctx.domainDbPath, params.host)
  return { replayed: commitResult.replayed }
}

/** Roll back a newly created Orca session when `inline-chats.db` failed to record it. */
export async function rollbackNewlyCreatedSession(
  ctx: InlineChatSessionCreationContext,
  sessionId: string,
  host: StructuredAgentSessionHost
): Promise<void> {
  if (await safeReadInlineChatThreadBySession(ctx.db, sessionId)) {
    return
  }
  try {
    const outcome = await ctx.deleteSession(sessionId)
    if (outcome.outcome === 'refused' && outcome.reason !== 'not-found') {
      ctx.logger.warn(
        `[inline-chat] Rollback deleteOrcaChat refused for orphan session ${sessionId}: ${outcome.reason}`
      )
    }
  } catch (rollbackError) {
    ctx.logger.warn(
      `[inline-chat] Rollback deleteOrcaChat threw for orphan session ${sessionId}:`,
      rollbackError
    )
  } finally {
    invalidateInlineChatBridgeIndex(ctx.domainDbPath, host)
  }
}

/** Persist to `inline-chats.db` or immediately roll back a newly created (non-replayed) Orca session via `deleteOrcaChat`. */
export async function persistInlineChatOrRollback<T>(
  ctx: InlineChatSessionCreationContext,
  sessionId: string,
  host: StructuredAgentSessionHost,
  replayed: boolean,
  write: () => Promise<T>
): Promise<T> {
  try {
    return await write()
  } catch (error) {
    if (!replayed) {
      await rollbackNewlyCreatedSession(ctx, sessionId, host)
    }
    throw error
  }
}
