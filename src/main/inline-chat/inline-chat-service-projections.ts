import type {
  InlineChatThreadLiveState,
  ResolvedInlineAnchor,
  ResolvedInlineAnchorStatus,
  ResolvedInlineChatThread
} from '../../shared/inline-chat/inline-chat-types'
import type { InlineChatObservedHost } from './inline-chat-host-observer'
import type { AgentSessionRecordStore } from '../runtime/agent-session/records/agent-session-record-store'
import type { InlineChatDatabaseClient } from './db-worker/inline-chat-db-client-interface'
import type {
  InlineChatAnchorRecord,
  InlineChatAnchorWithDetails,
  InlineChatThreadRecord
} from './inline-chat-database-types'
import type { InlineChatEventBus } from './inline-chat-event-bus'
import { buildResolvedInlineAnchor } from './inline-chat-folder-anchor'
import type { InlineChatLifecycleMaintenance } from './inline-chat-lifecycle-maintenance'
import { invalidateInlineChatProviderHandleIndex } from './inline-chat-provider-handle-index'
import {
  projectResolvedInlineChatThread,
  readInlineChatSessionMetadataBatch
} from './inline-chat-session-metadata'
import type { InlineChatUncommittedMutationEvent } from './inline-chat-uncommitted-promoter'
import { isInlineChatThreadOwnedByLocalHost } from './inline-chat-worktree-context'

export type MetadataReadContext = {
  host: InlineChatObservedHost | null
  openedStore: AgentSessionRecordStore | null
  domainDbPath: string | null
  sqliteAvailable: boolean
  liveStates: ReadonlyMap<string, InlineChatThreadLiveState>
  onFallbackLiveState?: (sessionId: string, liveState: InlineChatThreadLiveState) => void
  logger: Pick<Console, 'warn'>
}

export function emitUncommittedMutationEvents(
  eventBus: InlineChatEventBus,
  event: InlineChatUncommittedMutationEvent
): void {
  if (event.kind === 'promoted' || event.kind === 'base-advanced') {
    const { repoCommonDirKey, remoteKeys, previousAnchorFilePath, result } = event
    const mergedFromAnchorId = result.mergedFromAnchorId ?? undefined
    if (event.kind === 'promoted') {
      eventBus.emit({
        type: 'anchorPromoted',
        repoCommonDirKey,
        remoteKeys,
        anchorId: result.anchor.id,
        ...(mergedFromAnchorId ? { mergedFromAnchorId } : {}),
        anchorFilePath: result.anchor.anchorFilePath,
        originCommitSha: event.originCommitSha
      })
    } else {
      eventBus.emit({
        type: 'anchorUpdated',
        repoCommonDirKey,
        remoteKeys,
        anchorId: result.anchor.id,
        anchorFilePath: result.anchor.anchorFilePath,
        ...(previousAnchorFilePath !== result.anchor.anchorFilePath
          ? { previousAnchorFilePath }
          : {}),
        ...(mergedFromAnchorId ? { mergedFromAnchorId } : {})
      })
    }
    if (mergedFromAnchorId) {
      eventBus.emit({
        type: 'anchorDeleted',
        repoCommonDirKey,
        remoteKeys,
        anchorId: mergedFromAnchorId,
        anchorFilePath: previousAnchorFilePath
      })
    }
    return
  }
  eventBus.emit({
    type: 'anchorUpdated',
    repoCommonDirKey: event.repoCommonDirKey,
    remoteKeys: event.remoteKeys,
    anchorId: event.anchorId,
    anchorFilePath: event.anchorFilePath
  })
}

type PrunableThreadInfo = {
  threadId: string
  anchorId: string
  anchorFilePath: string
  repoCommonDirKey: string
  remoteKeys: string[]
}

/**
 * Safely reconcile confirmed-missing threads for a repo's anchors, skipping any session owned by
 * another execution host (`runtime:*` / `ssh:*`) and emitting `threadDeleted` / `anchorDeleted` events.
 */
export async function reconcileRepoThreadsSafely(params: {
  items: readonly InlineChatAnchorWithDetails[]
  sameRuntimeHost: InlineChatObservedHost | null
  maintenance: InlineChatLifecycleMaintenance
  eventBus: InlineChatEventBus
  domainDbPath: string | null
  onSessionPruned: (sessionId: string) => void
}): Promise<number> {
  const { items, sameRuntimeHost, maintenance, eventBus, domainDbPath, onSessionPruned } = params
  const infoBySessionId = new Map<string, PrunableThreadInfo>()
  const eligibleSessionIds: string[] = []

  for (const item of items) {
    for (const thread of item.threads) {
      const recordHostId =
        sameRuntimeHost?.deps.store.getConversation(thread.sessionId)?.location.executionHostId ??
        null
      if (!isInlineChatThreadOwnedByLocalHost(thread.originWorktreeIdentityKey, recordHostId)) {
        continue
      }
      eligibleSessionIds.push(thread.sessionId)
      infoBySessionId.set(thread.sessionId, {
        threadId: thread.id,
        anchorId: item.anchor.id,
        anchorFilePath: item.anchor.anchorFilePath,
        repoCommonDirKey: item.anchor.repoCommonDirKey,
        remoteKeys: item.remoteKeys
      })
    }
  }
  if (eligibleSessionIds.length === 0) {
    return 0
  }

  const reconciled = await maintenance.reconcileMissingThreads(eligibleSessionIds)
  if (reconciled.prunedSessionIds.length === 0) {
    return 0
  }

  const deletedAnchors = new Set(reconciled.deletedAnchorIds)
  const emittedDeletedAnchors = new Set<string>()
  for (const sessionId of reconciled.prunedSessionIds) {
    onSessionPruned(sessionId)
    const info = infoBySessionId.get(sessionId)
    if (!info) {
      continue
    }
    const anchorDeleted = deletedAnchors.has(info.anchorId)
    eventBus.emit({
      type: 'threadDeleted',
      repoCommonDirKey: info.repoCommonDirKey,
      remoteKeys: info.remoteKeys,
      anchorId: info.anchorId,
      threadId: info.threadId,
      sessionId,
      anchorDeleted
    })
    if (anchorDeleted && !emittedDeletedAnchors.has(info.anchorId)) {
      emittedDeletedAnchors.add(info.anchorId)
      eventBus.emit({
        type: 'anchorDeleted',
        repoCommonDirKey: info.repoCommonDirKey,
        remoteKeys: info.remoteKeys,
        anchorId: info.anchorId,
        anchorFilePath: info.anchorFilePath
      })
    }
  }
  if (domainDbPath) {
    invalidateInlineChatProviderHandleIndex(domainDbPath)
  }
  return reconciled.prunedSessionIds.length
}

export async function projectSingleThreadResult(params: {
  thread: InlineChatThreadRecord
  currentWorktreeIdentityKey: string | null
  ctx: MetadataReadContext
  agentIdOverride?: string
  supportsPermissionModeOverride?: boolean
  messageCountFloor?: number
}): Promise<ResolvedInlineChatThread> {
  const metadata = (
    await readInlineChatSessionMetadataBatch([params.thread.sessionId], params.ctx)
  ).get(params.thread.sessionId)
  return projectResolvedInlineChatThread({ ...params, metadata })
}

export async function projectAnchorWithThreadsResult(params: {
  db: InlineChatDatabaseClient
  anchor: InlineChatAnchorRecord
  resolution: ResolvedInlineAnchorStatus
  isFromHistoricalCommit: boolean
  isAncestorCommit: boolean
  currentWorktreeIdentityKey: string | null
  ctx: MetadataReadContext
  threadOverrides?: ReadonlyMap<
    string,
    { agentId?: string; supportsPermissionMode?: boolean; messageCountFloor?: number }
  >
}): Promise<ResolvedInlineAnchor> {
  const threads = await params.db.listThreadsForAnchor(params.anchor.id)
  const metadataBySession = await readInlineChatSessionMetadataBatch(
    threads.map((thread) => thread.sessionId),
    params.ctx
  )
  const projectedThreads = threads.map((thread) => {
    const override = params.threadOverrides?.get(thread.id)
    return projectResolvedInlineChatThread({
      thread,
      currentWorktreeIdentityKey: params.currentWorktreeIdentityKey,
      metadata: metadataBySession.get(thread.sessionId),
      agentIdOverride: override?.agentId,
      supportsPermissionModeOverride: override?.supportsPermissionMode,
      messageCountFloor: override?.messageCountFloor
    })
  })
  return buildResolvedInlineAnchor(
    params.anchor,
    params.resolution,
    {
      isFromHistoricalCommit: params.isFromHistoricalCommit,
      isAncestorCommit: params.isAncestorCommit
    },
    projectedThreads
  )
}

export function emitThreadCreatedEvent(
  eventBus: InlineChatEventBus,
  params: {
    repoCommonDirKey: string
    remoteKeys: string[]
    anchor: InlineChatAnchorRecord
    thread: InlineChatThreadRecord
  }
): void {
  eventBus.emit({
    type: 'threadCreated',
    repoCommonDirKey: params.repoCommonDirKey,
    remoteKeys: params.remoteKeys,
    anchorId: params.anchor.id,
    anchorFilePath: params.anchor.anchorFilePath,
    threadId: params.thread.id,
    sessionId: params.thread.sessionId,
    parentThreadId: params.thread.parentThreadId,
    forkKind: params.thread.forkKind
  })
}

export type InlineChatLiveStateEventDb = {
  isOpen: () => boolean
  getThreadBySessionId: (id: string) => Promise<{ id: string; anchorId: string } | null>
  getAnchorById: (id: string) => Promise<{ id: string; repoCommonDirKey: string } | null>
  getAnchorRemotes: (id: string) => Promise<string[]>
}

export async function emitThreadLiveStateEventForSession(params: {
  db: InlineChatLiveStateEventDb | null
  eventBus: InlineChatEventBus
  sessionId: string
  liveState: InlineChatThreadLiveState
  isStillCurrent?: () => boolean
}): Promise<void> {
  const { db, eventBus, sessionId, liveState, isStillCurrent } = params
  if (eventBus.subscriberCount() === 0 || isStillCurrent?.() === false) {
    return
  }
  const thread = db?.isOpen() ? await db.getThreadBySessionId(sessionId) : null
  if (isStillCurrent?.() === false) {
    return
  }
  const anchor = db && thread ? await db.getAnchorById(thread.anchorId) : null
  if (!db || !thread || !anchor || isStillCurrent?.() === false) {
    return
  }
  const remoteKeys = await db.getAnchorRemotes(anchor.id)
  if (isStillCurrent?.() === false) {
    return
  }
  eventBus.emit({
    type: 'threadLiveStateChanged',
    repoCommonDirKey: anchor.repoCommonDirKey,
    remoteKeys,
    anchorId: anchor.id,
    threadId: thread.id,
    sessionId,
    liveState
  })
}

export async function emitThreadMessageCountEventForSession(params: {
  db: InlineChatDatabaseClient | null
  eventBus: InlineChatEventBus
  sessionId: string
  ctx: MetadataReadContext
  updatedAt: number
}): Promise<void> {
  const { db, eventBus, sessionId, ctx, updatedAt } = params
  if (eventBus.subscriberCount() === 0) {
    return
  }
  const thread = db?.isOpen() ? await db.getThreadBySessionId(sessionId) : null
  const anchor = db && thread ? await db.getAnchorById(thread.anchorId) : null
  if (!db || !thread || !anchor) {
    return
  }
  const meta = (await readInlineChatSessionMetadataBatch([sessionId], ctx)).get(sessionId)
  eventBus.emit({
    type: 'threadUpdated',
    repoCommonDirKey: anchor.repoCommonDirKey,
    remoteKeys: await db.getAnchorRemotes(anchor.id),
    anchorId: anchor.id,
    threadId: thread.id,
    sessionId,
    ...(meta ? { messageCount: meta.messageCount } : {}),
    updatedAt
  })
}
