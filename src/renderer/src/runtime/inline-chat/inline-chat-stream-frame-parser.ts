import type {
  InlineChatAnchorKind,
  InlineChatForkKind,
  InlineChatSubscriptionEvent,
  InlineChatThreadLiveState
} from '../../../../shared/inline-chat/inline-chat-types'

export type InlineChatStreamFrame =
  | { type: 'ready'; subscriptionId: string }
  | { type: 'end' }
  | InlineChatSubscriptionEvent

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
}

function isAnchorKind(value: unknown): value is InlineChatAnchorKind {
  return value === 'commit' || value === 'uncommitted' || value === 'folder'
}

function isForkKind(value: unknown): value is InlineChatForkKind {
  return value === 'root' || value === 'native-fork' || value === 'cross-worktree-branch'
}

function isLiveState(value: unknown): value is InlineChatThreadLiveState {
  return value === 'idle' || value === 'working' || value === 'waiting-approval'
}

function readOptionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' ? value : undefined
}

function parseAnchorEvent(
  record: Record<string, unknown>,
  scope: { repoCommonDirKey: string; remoteKeys: string[] },
  anchorId: string
): InlineChatSubscriptionEvent | null {
  const type = record.type
  if (typeof record.anchorFilePath !== 'string') {
    return null
  }
  const anchorFilePath = record.anchorFilePath
  if (type === 'anchorCreated') {
    if (!isAnchorKind(record.anchorKind)) {
      return null
    }
    return { ...scope, type, anchorId, anchorFilePath, anchorKind: record.anchorKind }
  }
  if (type === 'anchorUpdated') {
    const previousAnchorFilePath = readOptionalString(record, 'previousAnchorFilePath')
    const mergedFromAnchorId = readOptionalString(record, 'mergedFromAnchorId')
    return {
      ...scope,
      type,
      anchorId,
      anchorFilePath,
      ...(previousAnchorFilePath !== undefined ? { previousAnchorFilePath } : {}),
      ...(mergedFromAnchorId !== undefined ? { mergedFromAnchorId } : {})
    }
  }
  if (type === 'anchorPromoted') {
    if (typeof record.originCommitSha !== 'string') {
      return null
    }
    const mergedFromAnchorId = readOptionalString(record, 'mergedFromAnchorId')
    return {
      ...scope,
      type,
      anchorId,
      anchorFilePath,
      originCommitSha: record.originCommitSha,
      ...(mergedFromAnchorId !== undefined ? { mergedFromAnchorId } : {})
    }
  }
  if (type === 'anchorDeleted') {
    return { ...scope, type, anchorId, anchorFilePath }
  }
  return null
}

function parseThreadEvent(
  record: Record<string, unknown>,
  scope: { repoCommonDirKey: string; remoteKeys: string[] },
  anchorId: string
): InlineChatSubscriptionEvent | null {
  if (typeof record.threadId !== 'string' || typeof record.sessionId !== 'string') {
    return null
  }
  const threadId = record.threadId
  const sessionId = record.sessionId
  const type = record.type
  if (type === 'threadCreated') {
    if (
      typeof record.anchorFilePath !== 'string' ||
      (record.parentThreadId !== null && typeof record.parentThreadId !== 'string') ||
      !isForkKind(record.forkKind)
    ) {
      return null
    }
    return {
      ...scope,
      type,
      anchorId,
      anchorFilePath: record.anchorFilePath,
      threadId,
      sessionId,
      parentThreadId: record.parentThreadId,
      forkKind: record.forkKind
    }
  }
  if (type === 'threadUpdated') {
    if (typeof record.updatedAt !== 'number' || !Number.isFinite(record.updatedAt)) {
      return null
    }
    const title = readOptionalString(record, 'title')
    const messageCount =
      typeof record.messageCount === 'number' && Number.isFinite(record.messageCount)
        ? record.messageCount
        : undefined
    return {
      ...scope,
      type,
      anchorId,
      threadId,
      sessionId,
      ...(title !== undefined ? { title } : {}),
      ...(messageCount !== undefined ? { messageCount } : {}),
      updatedAt: record.updatedAt
    }
  }
  if (type === 'threadDeleted') {
    if (typeof record.anchorDeleted !== 'boolean') {
      return null
    }
    return {
      ...scope,
      type,
      anchorId,
      threadId,
      sessionId,
      anchorDeleted: record.anchorDeleted
    }
  }
  if (type === 'threadLiveStateChanged') {
    if (!isLiveState(record.liveState)) {
      return null
    }
    return { ...scope, type, anchorId, threadId, sessionId, liveState: record.liveState }
  }
  return null
}

/** Narrow an untrusted RPC stream payload into a typed `inlineChat.subscribe` frame without casts. */
export function parseInlineChatStreamFrame(raw: unknown): InlineChatStreamFrame | null {
  if (!isRecord(raw) || typeof raw.type !== 'string') {
    return null
  }
  if (raw.type === 'ready') {
    return typeof raw.subscriptionId === 'string' && raw.subscriptionId.length > 0
      ? { type: 'ready', subscriptionId: raw.subscriptionId }
      : null
  }
  if (raw.type === 'end') {
    return { type: 'end' }
  }
  if (
    typeof raw.repoCommonDirKey !== 'string' ||
    !isStringArray(raw.remoteKeys) ||
    typeof raw.anchorId !== 'string'
  ) {
    return null
  }
  const scope = { repoCommonDirKey: raw.repoCommonDirKey, remoteKeys: raw.remoteKeys }
  return raw.type.startsWith('thread')
    ? parseThreadEvent(raw, scope, raw.anchorId)
    : parseAnchorEvent(raw, scope, raw.anchorId)
}
