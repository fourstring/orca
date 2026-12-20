import type { AgentSessionStatusSummary } from '../../shared/agent-session/agent-session-wire'
import type { AgentJournalMessageItem } from '../../shared/agent-session/journal/agent-session-journal-types'
import type { StructuredAgentSessionFirstMessage } from '../../shared/agent-session/lifecycle/operations/structured-agent-session-create'
import { messageWords } from '../../shared/agent-session/lifecycle/stopping/agent-session-stopped-history'
import { sanitizeCrossWindowSelectionText } from '../../shared/editor/selection-text-sanitization'
import type {
  InlineChatThreadLiveState,
  ResolvedInlineChatThread
} from '../../shared/inline-chat/inline-chat-types'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import type { AgentSessionRecordStore } from '../runtime/agent-session/records/agent-session-record-store'
import { getSharedInlineChatDbWorkerClient } from './db-worker/inline-chat-db-worker-client'
import type { InlineChatThreadRecord } from './inline-chat-database-types'
import type { InlineChatLiveStateEpoch } from './inline-chat-live-state-epochs'
import { supportsInlineChatPermissionMode } from './inline-chat-session-policy'

export type { InlineChatLiveStateEpoch }

export const INLINE_CHAT_TITLE_MAX_CHARS = 60

export type InlineChatSessionMetadata = {
  agentId: string
  supportsPermissionMode: boolean
  liveState: InlineChatThreadLiveState
  messageCount: number
  fallbackTitle: string
}

export type InlineChatMetadataHost = Pick<
  StructuredAgentSessionHost,
  'deps' | 'readStatusSummary' | 'agentRunning'
>

export type ReadInlineChatSessionMetadataBatchOptions = {
  host: InlineChatMetadataHost | null
  getHost?: () => InlineChatMetadataHost | null
  openedStore: AgentSessionRecordStore | null
  domainDbPath: string | null
  sqliteAvailable: boolean
  liveStates?: ReadonlyMap<string, InlineChatThreadLiveState>
  captureLiveStateEpoch?: (sessionId: string) => InlineChatLiveStateEpoch
  isLiveStateEpochCurrent?: (sessionId: string, epoch: InlineChatLiveStateEpoch) => boolean
  onFallbackLiveState?: (
    sessionId: string,
    liveState: InlineChatThreadLiveState,
    expectedEpoch?: InlineChatLiveStateEpoch
  ) => void
  logger?: Pick<Console, 'warn'>
}

const FIRST_SENTENCE_BOUNDARY_RE = /^(.+?(?:[.!?](?=\s|$)|[\u3002\uFF01\uFF1F]))(?:\s|$)/u

/** Extract a sanitized first sentence truncated to at most `maxChars` Unicode codepoints. */
export function deriveInlineChatFirstSentenceTitle(
  rawText: string,
  maxChars = INLINE_CHAT_TITLE_MAX_CHARS
): string {
  const sanitized = sanitizeCrossWindowSelectionText(rawText)
  const firstNonEmptyLine =
    sanitized
      .split(/\r?\n/)
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .find((line) => line.length > 0) ?? ''
  if (firstNonEmptyLine.length === 0) {
    return ''
  }
  const match = FIRST_SENTENCE_BOUNDARY_RE.exec(firstNonEmptyLine)
  const candidate = (match?.[1] ?? firstNonEmptyLine).trim()
  const cap = Number.isFinite(maxChars) ? Math.max(1, Math.floor(maxChars)) : 60
  const chars = [...candidate]
  return chars.length <= cap ? candidate : chars.slice(0, cap).join('').trimEnd()
}

export function deriveInlineChatTitleFromFirstMessage(
  firstMessage?: StructuredAgentSessionFirstMessage,
  explicitTitle?: string
): string {
  const trimmedExplicit = explicitTitle?.trim()
  if (trimmedExplicit) {
    return trimmedExplicit
  }
  if (!firstMessage) {
    return ''
  }
  const rawText = firstMessage.body.blocks
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('\n')
  return deriveInlineChatFirstSentenceTitle(rawText)
}

export function deriveInlineChatTitleFromJournalMessage(
  message: AgentJournalMessageItem,
  maxChars = INLINE_CHAT_TITLE_MAX_CHARS
): string {
  return deriveInlineChatFirstSentenceTitle(messageWords(message), maxChars)
}

export function projectInlineChatLiveState(
  summary: Pick<AgentSessionStatusSummary, 'status'> | null | undefined,
  agentRunning = false
): InlineChatThreadLiveState {
  if (summary?.status === 'attention') {
    return 'waiting-approval'
  }
  if (summary?.status === 'working') {
    return 'working'
  }
  if (summary?.status === 'idle') {
    return 'idle'
  }
  return agentRunning ? 'working' : 'idle'
}

export function readFreshInlineChatSessionLiveState(
  sessionId: string,
  options: Pick<
    ReadInlineChatSessionMetadataBatchOptions,
    'host' | 'getHost' | 'liveStates' | 'isLiveStateEpochCurrent' | 'onFallbackLiveState'
  >,
  fallbackSummary?: AgentSessionStatusSummary,
  expectedEpoch?: InlineChatLiveStateEpoch
): InlineChatThreadLiveState {
  const observed = options.liveStates?.get(sessionId)
  if (observed !== undefined) {
    return observed
  }
  if (
    expectedEpoch !== undefined &&
    options.isLiveStateEpochCurrent?.(sessionId, expectedEpoch) === false
  ) {
    return 'idle'
  }
  const host = options.getHost ? options.getHost() : options.host
  if (!host) {
    return 'idle'
  }
  const summary =
    typeof host.readStatusSummary === 'function'
      ? host.readStatusSummary(sessionId)
      : fallbackSummary
  const liveState = projectInlineChatLiveState(summary, host.agentRunning?.(sessionId) === true)
  if (liveState !== 'idle') {
    options.onFallbackLiveState?.(sessionId, liveState, expectedEpoch)
  }
  return liveState
}

async function queryDomainDbMetadataOffMain(
  domainDbPath: string,
  sessionIds: readonly string[],
  missingProviders: ReadonlySet<string>,
  logger: Pick<Console, 'warn'>
): Promise<{ providers: Map<string, string>; messageCounts: Map<string, number> }> {
  try {
    const result = await getSharedInlineChatDbWorkerClient().readDomainSessionMetadata(
      domainDbPath,
      sessionIds,
      [...missingProviders]
    )
    if (result.warning) {
      logger.warn(
        '[inline-chat] Failed to read session metadata from agent-session-domain.db:',
        result.warning
      )
    }
    return {
      providers: new Map(result.providers),
      messageCounts: new Map(result.messageCounts)
    }
  } catch (error) {
    logger.warn(
      '[inline-chat] Failed to read session metadata from agent-session-domain.db:',
      error
    )
    return { providers: new Map<string, string>(), messageCounts: new Map<string, number>() }
  }
}

/** Batch-read live state, provider (`agentId`), permission support, and message counts for inline-chat sessions. */
export async function readInlineChatSessionMetadataBatch(
  sessionIds: readonly string[],
  options: ReadInlineChatSessionMetadataBatchOptions
): Promise<Map<string, InlineChatSessionMetadata>> {
  const uniqueIds = [...new Set(sessionIds.filter((id) => id.length > 0))]
  const result = new Map<string, InlineChatSessionMetadata>()
  if (uniqueIds.length === 0) {
    return result
  }

  const initialHost = options.getHost ? options.getHost() : options.host
  const store = initialHost?.deps.store ?? options.openedStore
  const providerBySession = new Map<string, string>()
  const missingProviders = new Set<string>()
  const summaryBySession = new Map<string, AgentSessionStatusSummary | undefined>()
  const epochBySession = new Map<string, InlineChatLiveStateEpoch>()

  for (const sessionId of uniqueIds) {
    if (options.captureLiveStateEpoch) {
      epochBySession.set(sessionId, options.captureLiveStateEpoch(sessionId))
    }
    const record = store?.getConversation(sessionId) ?? store?.getRecord(sessionId) ?? null
    const summary = initialHost?.readStatusSummary?.(sessionId)
    summaryBySession.set(sessionId, summary)
    const provider = record?.provider ?? summary?.agent ?? ''
    if (provider) {
      providerBySession.set(sessionId, provider)
    } else {
      missingProviders.add(sessionId)
    }
  }

  const dbMeta =
    options.sqliteAvailable && options.domainDbPath
      ? await queryDomainDbMetadataOffMain(
          options.domainDbPath,
          uniqueIds,
          missingProviders,
          options.logger ?? console
        )
      : { providers: new Map<string, string>(), messageCounts: new Map<string, number>() }

  for (const sessionId of uniqueIds) {
    const agentId = providerBySession.get(sessionId) ?? dbMeta.providers.get(sessionId) ?? ''
    const summary = summaryBySession.get(sessionId)
    const liveState = readFreshInlineChatSessionLiveState(
      sessionId,
      options,
      summary,
      epochBySession.get(sessionId)
    )
    const persistedCount = dbMeta.messageCounts.get(sessionId) ?? 0
    const messageCount =
      persistedCount > 0
        ? persistedCount
        : summary && summary.status !== null && summary.latestPrompt.trim().length > 0
          ? 1
          : 0
    const fallbackTitle = summary?.latestPrompt
      ? deriveInlineChatFirstSentenceTitle(summary.latestPrompt)
      : ''
    result.set(sessionId, {
      agentId,
      supportsPermissionMode: agentId.length > 0 && supportsInlineChatPermissionMode(agentId),
      liveState,
      messageCount,
      fallbackTitle
    })
  }
  return result
}

export function projectResolvedInlineChatThread(params: {
  thread: InlineChatThreadRecord
  currentWorktreeIdentityKey: string | null
  metadata?: InlineChatSessionMetadata
  agentIdOverride?: string
  supportsPermissionModeOverride?: boolean
  messageCountFloor?: number
}): ResolvedInlineChatThread {
  const { thread, currentWorktreeIdentityKey, metadata } = params
  const agentId = metadata?.agentId || params.agentIdOverride || ''
  const supportsPermissionMode =
    params.supportsPermissionModeOverride ??
    (metadata
      ? metadata.supportsPermissionMode
      : agentId.length > 0 && supportsInlineChatPermissionMode(agentId))
  const messageCount = Math.max(metadata?.messageCount ?? 0, params.messageCountFloor ?? 0)
  return {
    threadId: thread.id,
    anchorId: thread.anchorId,
    sessionId: thread.sessionId,
    parentThreadId: thread.parentThreadId,
    forkSourceItemId: thread.forkSourceItemId,
    forkKind: thread.forkKind,
    originWorkspaceId: thread.originWorkspaceId,
    originWorktreeIdentityKey: thread.originWorktreeIdentityKey,
    isForeignWorktree:
      currentWorktreeIdentityKey !== null &&
      thread.originWorktreeIdentityKey !== currentWorktreeIdentityKey,
    agentId,
    supportsPermissionMode,
    liveState: metadata?.liveState ?? 'idle',
    title: thread.title || metadata?.fallbackTitle || '',
    messageCount,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt
  }
}
