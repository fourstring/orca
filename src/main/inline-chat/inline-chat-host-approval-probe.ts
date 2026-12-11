import type { AgentJournalRenderItem } from '../../shared/agent-session/journal/agent-session-journal-types'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import type { InlineChatPendingApprovalPrompt } from './inline-chat-approval-watchdog-envelope'

export type InlineChatObservedHost = Pick<
  StructuredAgentSessionHost,
  | 'deps'
  | 'subscribeStatus'
  | 'subscribeTurnCompletions'
  | 'readStatusSummary'
  | 'publishedWork'
  | 'approvalPrompt'
  | 'getSessionSubscriberCount'
  | 'agentRunning'
  | 'cancel'
> & {
  onSessionSubscriberCountChanged?: (
    listener: (sessionId: string, count: number) => void
  ) => () => void
}

export function isHostInlineChatSession(host: InlineChatObservedHost, sessionId: string): boolean {
  const record =
    host.deps.store.getConversation(sessionId) ?? host.deps.store.getRecord(sessionId) ?? null
  return record?.purpose === 'inline-chat'
}

export function toPendingApprovalPrompt(
  item: AgentJournalRenderItem | null | undefined
): InlineChatPendingApprovalPrompt | null {
  if (!item || item.body.kind !== 'approval' || item.body.resolution.state !== 'pending') {
    return null
  }
  const turnId = item.turnScope?.kind === 'turn' ? item.turnScope.turnItemId : undefined
  return {
    itemId: item.itemId,
    expectedRevision: item.revision,
    ...(turnId !== undefined ? { turnId } : {})
  }
}

export async function isHostApprovalPromptStillPending(
  host: InlineChatObservedHost | null,
  sessionId: string,
  prompt: InlineChatPendingApprovalPrompt
): Promise<boolean> {
  if (!host || !isHostInlineChatSession(host, sessionId)) {
    return false
  }
  const published = host
    .publishedWork(sessionId)
    ?.actionablePrompts()
    .find((item) => item.itemId === prompt.itemId)
  if (published) {
    return toPendingApprovalPrompt(published)?.expectedRevision === prompt.expectedRevision
  }
  try {
    const resolved = toPendingApprovalPrompt(await host.approvalPrompt(sessionId, prompt.itemId))
    return resolved?.expectedRevision === prompt.expectedRevision
  } catch {
    return false
  }
}

export async function resolveFirstPendingApprovalOnHost(params: {
  host: InlineChatObservedHost
  sessionId: string
  promptIds: readonly string[]
  isStillCurrent: () => boolean
  onFound: (prompt: InlineChatPendingApprovalPrompt) => void
  logger: Pick<Console, 'warn'>
  index?: number
}): Promise<void> {
  const index = params.index ?? 0
  if (!params.isStillCurrent() || index >= params.promptIds.length) {
    return
  }
  try {
    const prompt = toPendingApprovalPrompt(
      await params.host.approvalPrompt(params.sessionId, params.promptIds[index])
    )
    if (!params.isStillCurrent()) {
      return
    }
    if (prompt) {
      params.onFound(prompt)
      return
    }
  } catch (error) {
    params.logger.warn(
      `[inline-chat] Failed reading approval prompt for ${params.sessionId}:`,
      error
    )
  }
  await resolveFirstPendingApprovalOnHost({ ...params, index: index + 1 })
}
