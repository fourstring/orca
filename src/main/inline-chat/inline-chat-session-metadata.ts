import { existsSync } from 'node:fs'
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
import SyncDatabase from '../sqlite/sync-database'
import type { InlineChatThreadRecord } from './inline-chat-database-types'
import { supportsInlineChatPermissionMode } from './inline-chat-session-policy'

const DOMAIN_READ_TIMEOUT_MS = 1_500
const METADATA_QUERY_CHUNK_SIZE = 200
export const INLINE_CHAT_TITLE_MAX_CHARS = 60

export type InlineChatSessionMetadata = {
  agentId: string
  supportsPermissionMode: boolean
  liveState: InlineChatThreadLiveState
  messageCount: number
  fallbackTitle: string
}

export type ReadInlineChatSessionMetadataBatchOptions = {
  host: Pick<StructuredAgentSessionHost, 'deps' | 'readStatusSummary' | 'agentRunning'> | null
  openedStore: AgentSessionRecordStore | null
  domainDbPath: string | null
  sqliteAvailable: boolean
  liveStates?: ReadonlyMap<string, InlineChatThreadLiveState>
  logger?: Pick<Console, 'warn'>
}

const FIRST_SENTENCE_BOUNDARY_RE = /^(.+?(?:[.!?](?=\s|$)|[。！？]))(?:\s|$)/u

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

function hasSqliteTable(db: SyncDatabase, tableName: string): boolean {
  return Boolean(
    db
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName)
  )
}

function queryDomainDbMetadata(
  domainDbPath: string,
  sessionIds: readonly string[],
  missingProviders: ReadonlySet<string>,
  logger: Pick<Console, 'warn'>
): { providers: Map<string, string>; messageCounts: Map<string, number> } {
  const providers = new Map<string, string>()
  const messageCounts = new Map<string, number>()
  if (sessionIds.length === 0 || !existsSync(domainDbPath)) {
    return { providers, messageCounts }
  }
  let db: SyncDatabase | null = null
  try {
    db = new SyncDatabase(domainDbPath, {
      readonly: true,
      fileMustExist: true,
      timeout: DOMAIN_READ_TIMEOUT_MS
    })
    db.pragma('query_only = ON')
    const hasRecords = missingProviders.size > 0 && hasSqliteTable(db, 'agent_session_records')
    const hasJournal =
      hasSqliteTable(db, 'journal_chat_state') && hasSqliteTable(db, 'journal_items')

    if (hasRecords) {
      const providerTargets = [...missingProviders]
      for (let offset = 0; offset < providerTargets.length; offset += METADATA_QUERY_CHUNK_SIZE) {
        const chunk = providerTargets.slice(offset, offset + METADATA_QUERY_CHUNK_SIZE)
        const placeholders = chunk.map(() => '?').join(', ')
        const rows = db
          .prepare(
            `SELECT session_id, json_extract(record_json, '$.provider') AS provider
             FROM agent_session_records
             WHERE session_id IN (${placeholders}) AND json_valid(record_json)`
          )
          .all(...chunk)
        for (const row of rows) {
          if (typeof row.session_id === 'string' && typeof row.provider === 'string') {
            providers.set(row.session_id, row.provider)
          }
        }
      }
    }

    if (hasJournal) {
      for (let offset = 0; offset < sessionIds.length; offset += METADATA_QUERY_CHUNK_SIZE) {
        const chunk = sessionIds.slice(offset, offset + METADATA_QUERY_CHUNK_SIZE)
        const placeholders = chunk.map(() => '?').join(', ')
        const rows = db
          .prepare(
            `SELECT c.session_id AS session_id, COUNT(i.item_id) AS message_count
             FROM journal_chat_state AS c
             LEFT JOIN journal_items AS i
               ON i.session_id = c.session_id
              AND i.epoch = c.epoch
              AND i.hidden = 0
              AND i.root = 1
              AND i.kind = 'message'
              AND i.message_role IN ('user', 'assistant')
             WHERE c.session_id IN (${placeholders})
             GROUP BY c.session_id`
          )
          .all(...chunk)
        for (const row of rows) {
          if (typeof row.session_id === 'string') {
            const count = Number(row.message_count ?? 0)
            messageCounts.set(row.session_id, Number.isFinite(count) ? Math.max(0, count) : 0)
          }
        }
      }
    }
  } catch (error) {
    logger.warn(
      '[inline-chat] Failed to read session metadata from agent-session-domain.db:',
      error
    )
  } finally {
    try {
      db?.close()
    } catch (closeError) {
      logger.warn(
        '[inline-chat] Failed to close agent-session-domain.db metadata handle:',
        closeError
      )
    }
  }
  return { providers, messageCounts }
}

/** Batch-read live state, provider (`agentId`), permission support, and message counts for inline-chat sessions. */
export function readInlineChatSessionMetadataBatch(
  sessionIds: readonly string[],
  options: ReadInlineChatSessionMetadataBatchOptions
): Map<string, InlineChatSessionMetadata> {
  const uniqueIds = [...new Set(sessionIds.filter((id) => id.length > 0))]
  const result = new Map<string, InlineChatSessionMetadata>()
  if (uniqueIds.length === 0) {
    return result
  }

  const store = options.host?.deps.store ?? options.openedStore
  const providerBySession = new Map<string, string>()
  const missingProviders = new Set<string>()
  const summaryBySession = new Map<string, AgentSessionStatusSummary | undefined>()

  for (const sessionId of uniqueIds) {
    const record = store?.getConversation(sessionId) ?? store?.getRecord(sessionId) ?? null
    const summary = options.host?.readStatusSummary?.(sessionId)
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
      ? queryDomainDbMetadata(
          options.domainDbPath,
          uniqueIds,
          missingProviders,
          options.logger ?? console
        )
      : { providers: new Map<string, string>(), messageCounts: new Map<string, number>() }

  for (const sessionId of uniqueIds) {
    const agentId = providerBySession.get(sessionId) ?? dbMeta.providers.get(sessionId) ?? ''
    const summary = summaryBySession.get(sessionId)
    const liveState =
      options.liveStates?.get(sessionId) ??
      projectInlineChatLiveState(summary, options.host?.agentRunning?.(sessionId) === true)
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
