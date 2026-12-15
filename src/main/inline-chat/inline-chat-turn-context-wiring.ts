import type { AgentJournalMessageItem } from '../../shared/agent-session/journal/agent-session-journal-types'
import type { AgentSessionRecord } from '../../shared/agent-session/lifecycle/agent-session-record'
import type {
  InlineChatSubscriptionEvent,
  InlineChatViewTarget,
  ResolvedInlineAnchorStatus
} from '../../shared/inline-chat/inline-chat-types'
import type { StructuredAgentSessionTurnContext } from '../native-chat/agent-session-wire/structured-agent-session-turn-context'
import type { InlineChatDatabaseClient } from './db-worker/inline-chat-db-client-interface'
import type { InlineChatAnchorRecord } from './inline-chat-database-types'
import { deriveInlineChatTitleFromJournalMessage } from './inline-chat-session-metadata'
import {
  createInlineChatTurnContext,
  defaultInlineChatAnchorResolution,
  type InlineChatTurnContextAnchorState
} from './inline-chat-turn-context'

export type InlineChatSessionTurnHint = {
  anchorFilePath: string
  selectedLinesSha256: string
  reanchorEpoch: number
  languageId?: string | null
  viewTarget?: InlineChatViewTarget | null
  isDiffOriginalSide?: boolean
  currentHeadSha?: string | null
  isFromHistoricalCommit?: boolean
  resolution?: ResolvedInlineAnchorStatus
}

type CachedMessageAnchorState = {
  anchorSnapshotKey: string
  state: InlineChatTurnContextAnchorState
}

const MAX_SESSION_TURN_HINTS = 256
const MAX_CLIENT_MESSAGE_STATE_CACHE = 256

export function inlineChatAnchorSnapshotKey(anchor: InlineChatAnchorRecord): string {
  return JSON.stringify([
    anchor.id,
    anchor.dedupKey,
    anchor.anchorKind,
    anchor.uncommittedState,
    anchor.anchorFilePath,
    anchor.startLine,
    anchor.startCol,
    anchor.endLine,
    anchor.endCol,
    anchor.selectedLinesSha256,
    anchor.reanchoredHistory.length
  ])
}

function hintMatchesAnchor(
  hint: InlineChatSessionTurnHint,
  anchor: InlineChatAnchorRecord
): boolean {
  return (
    hint.anchorFilePath === anchor.anchorFilePath &&
    hint.selectedLinesSha256 === anchor.selectedLinesSha256 &&
    hint.reanchorEpoch === anchor.reanchoredHistory.length
  )
}

function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) {
    map.delete(key)
  } else if (map.size >= maxEntries) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) {
      map.delete(oldest)
    }
  }
  map.set(key, value)
}

export type InlineChatTurnContextControllerDeps = {
  getRecord: (sessionId: string) => AgentSessionRecord | null | undefined
  getDatabaseIfAvailable: () => Promise<InlineChatDatabaseClient | null>
  peekDatabase?: () => InlineChatDatabaseClient | null
  emitEvent: (event: InlineChatSubscriptionEvent) => void
  onTurnEnded?: (sessionId: string, turnId: string) => void
  logger?: Pick<Console, 'warn'>
  now?: () => number
}

/**
 * Owns the lazy `StructuredAgentSessionTurnContext` for `InlineChatService`:
 * caches `resolveAnchorState` per `clientMessageId` for `handover.prepareFresh` retries
 * and derives/persists first-sentence titles idempotently on `handedOver`.
 */
export class InlineChatTurnContextController {
  private readonly sessionHints = new Map<string, InlineChatSessionTurnHint>()
  private readonly messageStateCache = new Map<string, CachedMessageAnchorState>()
  readonly turnContext: StructuredAgentSessionTurnContext

  constructor(private readonly deps: InlineChatTurnContextControllerDeps) {
    this.turnContext = createInlineChatTurnContext({
      getRecord: deps.getRecord,
      getDatabase: deps.getDatabaseIfAvailable,
      peekDatabase: deps.peekDatabase,
      resolveAnchorState: ({ sessionId, anchor, clientMessageId }) =>
        this.resolveAnchorState(sessionId, anchor, clientMessageId),
      onHandedOver: (sessionId, message) => this.handleHandedOver(sessionId, message),
      onTurnEnded: (sessionId, turnId) => deps.onTurnEnded?.(sessionId, turnId),
      logger: deps.logger,
      now: deps.now
    })
  }

  rememberSessionHint(sessionId: string, hint: InlineChatSessionTurnHint): void {
    setBoundedMapEntry(this.sessionHints, sessionId, hint, MAX_SESSION_TURN_HINTS)
  }

  forgetSession(sessionId: string): void {
    this.sessionHints.delete(sessionId)
    const prefix = `${sessionId}\0`
    for (const key of this.messageStateCache.keys()) {
      if (key.startsWith(prefix)) {
        this.messageStateCache.delete(key)
      }
    }
  }

  clear(): void {
    this.sessionHints.clear()
    this.messageStateCache.clear()
  }

  private resolveAnchorState(
    sessionId: string,
    anchor: InlineChatAnchorRecord,
    clientMessageId?: string
  ): InlineChatTurnContextAnchorState {
    const snapshotKey = inlineChatAnchorSnapshotKey(anchor)
    const cacheKey = clientMessageId ? `${sessionId}\0${clientMessageId}` : null
    if (cacheKey) {
      const cached = this.messageStateCache.get(cacheKey)
      if (cached && cached.anchorSnapshotKey === snapshotKey) {
        return cached.state
      }
    }
    const hint = this.sessionHints.get(sessionId)
    const hintMatches = hint !== undefined && hintMatchesAnchor(hint, anchor)
    const state: InlineChatTurnContextAnchorState = {
      resolution:
        hintMatches && hint.resolution
          ? hint.resolution
          : defaultInlineChatAnchorResolution(anchor),
      ...(hintMatches && hint.languageId !== undefined ? { languageId: hint.languageId } : {}),
      ...(hintMatches && hint.viewTarget !== undefined ? { viewTarget: hint.viewTarget } : {}),
      ...(hintMatches && hint.isDiffOriginalSide !== undefined
        ? { isDiffOriginalSide: hint.isDiffOriginalSide }
        : {}),
      ...(hintMatches && hint.currentHeadSha !== undefined
        ? { currentHeadSha: hint.currentHeadSha }
        : {}),
      ...(hintMatches && hint.isFromHistoricalCommit !== undefined
        ? { isFromHistoricalCommit: hint.isFromHistoricalCommit }
        : {})
    }
    if (cacheKey) {
      setBoundedMapEntry(
        this.messageStateCache,
        cacheKey,
        { anchorSnapshotKey: snapshotKey, state },
        MAX_CLIENT_MESSAGE_STATE_CACHE
      )
    }
    return state
  }

  private handleHandedOver(sessionId: string, message: AgentJournalMessageItem): void {
    const derivedTitle = deriveInlineChatTitleFromJournalMessage(message)
    if (!derivedTitle) {
      return
    }
    void this.persistDerivedTitle(sessionId, derivedTitle)
  }

  private async persistDerivedTitle(sessionId: string, derivedTitle: string): Promise<void> {
    try {
      const db = this.deps.peekDatabase?.() ?? (await this.deps.getDatabaseIfAvailable())
      if (!db || !db.isOpen() || db.readOnly) {
        return
      }
      const thread = await db.getThreadBySessionId(sessionId)
      if (!thread || thread.title.trim().length > 0) {
        return
      }
      const updated = await db.renameThread(thread.id, derivedTitle, undefined, {
        onlyIfBlank: true
      })
      if (!updated) {
        return
      }
      const anchor = await db.getAnchorById(updated.anchorId)
      if (!anchor) {
        return
      }
      this.deps.emitEvent({
        type: 'threadUpdated',
        repoCommonDirKey: anchor.repoCommonDirKey,
        remoteKeys: await db.getAnchorRemotes(anchor.id),
        anchorId: updated.anchorId,
        threadId: updated.id,
        sessionId: updated.sessionId,
        title: updated.title,
        updatedAt: updated.updatedAt
      })
    } catch (error) {
      this.deps.logger?.warn('[inline-chat] Failed to persist derived initial thread title:', error)
    }
  }
}
