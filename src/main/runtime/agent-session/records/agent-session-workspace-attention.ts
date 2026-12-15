import type { StructuredAttentionRead } from '../../../../shared/agent-session/view/agent-session-attention'
import type { AgentSessionConversationView } from '../../../../shared/agent-session/lifecycle/leases/agent-session-conversation-view'
import {
  AGENT_SESSION_RECORD_SCHEMA_VERSION,
  agentSessionExecutionLocationsEqual,
  isAgentSessionExecutionLocation,
  type AgentSessionExecutionLocation
} from '../../../../shared/agent-session/lifecycle/agent-session-record'
import {
  canonicalExecutionHostId,
  LOCAL_EXECUTION_HOST_ID,
  parseRoutableExecutionHostId,
  UNRESOLVED_OWNER_HOST_ID,
  type ExecutionHostId,
  type ParsedExecutionHost
} from '../../../../shared/execution-host/execution-host'
import {
  FOLDER_WORKSPACE_INSTANCE_SEPARATOR,
  isFolderWorkspaceInstanceId,
  splitWorktreeId,
  splitWorktreeIdForFilesystem
} from '../../../../shared/worktree/id'
import type { JournalSqlDatabase } from '../../../native-chat/agent-session-journal/database/journal-sql-database'
import {
  hasInvalidRecordKeysState,
  hasUnreadableSessionTabsState
} from './agent-session-records-changed'
import type { AgentSessionStoreState } from './agent-session-store-state'

/** Each saved chat in this workspace reports its committed cursor without opening it. */
export async function readAgentSessionWorkspaceAttention(
  database: JournalSqlDatabase,
  conversations: readonly AgentSessionConversationView[],
  location: AgentSessionExecutionLocation
): Promise<(StructuredAttentionRead & { scope: AgentSessionExecutionLocation })[]> {
  const reads = await Promise.all(
    conversations
      .filter(
        (conversation) =>
          conversation.purpose !== 'inline-chat' &&
          agentSessionExecutionLocationsEqual(conversation.location, location)
      )
      .map(async ({ sessionId, location: scope }) => {
        try {
          if ((await database.ensureSessionEpoch(sessionId)) === null) {
            return null
          }
          const head = await database.readers.point({ sessionId, operation: { kind: 'metadata' } })
          return head.kind === 'metadata'
            ? { sessionId, scope: { ...scope }, observedCursor: head.cursor }
            : null
        } catch (error) {
          console.warn('[notifications] Could not capture workspace attention boundary', {
            sessionId,
            error
          })
          return null
        }
      })
  )
  return reads.flatMap((read) => (read ? [read] : []))
}

export type UnreadableWorkspaceKeyFn = (workspaceId: string) => string

export type UnreadableOpenHoldQuery = {
  executionHostId: ExecutionHostId
  workspaceKey: string
}

type BuiltUnreadableHoldIndex = {
  readonly hasUnscopedHold: boolean
  readonly byWorkspaceKey: Map<string, Set<ExecutionHostId>>
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) {
      return true
    }
  }
  return false
}

const isTrimmedNonBlank = (value: string): boolean =>
  value.trim().length > 0 && value === value.trim()

export const isCleanPersistedLocationToken = (value: string): boolean =>
  isTrimmedNonBlank(value) && !hasAsciiControlChar(value)

const WSL_DISTRO_NAME_PATTERN = /^[A-Za-z0-9._-]+$/
const CANONICAL_FOLDER_INSTANCE_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** Canonical lowercase 8-4-4-4-12 UUID check for persisted folder-workspace instance suffixes. */
export const isCanonicalFolderWorkspaceInstanceUuid = (instanceId: string): boolean =>
  CANONICAL_FOLDER_INSTANCE_UUID_PATTERN.test(instanceId)

function hasCanonicalFolderWorkspaceInstanceSuffix(worktreeId: string): boolean {
  if (!isFolderWorkspaceInstanceId(worktreeId)) {
    return false
  }
  const suffixAt = worktreeId.lastIndexOf(FOLDER_WORKSPACE_INSTANCE_SEPARATOR)
  return (
    suffixAt > 0 &&
    isCanonicalFolderWorkspaceInstanceUuid(
      worktreeId.slice(suffixAt + FOLDER_WORKSPACE_INSTANCE_SEPARATOR.length)
    )
  )
}

/** Matches `WslDistroNameSchema` (`wsl --import` / UNC distro component) and rejects dot traversal segments. */
export const isValidPersistedWslDistroName = (value: string): boolean =>
  value.length > 0 &&
  value.length <= 255 &&
  value !== '.' &&
  value !== '..' &&
  WSL_DISTRO_NAME_PATTERN.test(value)

/** Validates persisted executionHostId strictly so encoded unresolved, blank, or control-char targets fail closed. */
export function parseTrustedPersistedExecutionHostId(
  rawHostId: unknown
): ParsedExecutionHost | null {
  if (typeof rawHostId !== 'string' || !isCleanPersistedLocationToken(rawHostId)) {
    return null
  }
  const parsed = parseRoutableExecutionHostId(rawHostId)
  if (parsed === null) {
    return null
  }
  if (parsed.kind === 'local') {
    return rawHostId === LOCAL_EXECUTION_HOST_ID ? parsed : null
  }
  if (parsed.kind === 'ssh') {
    return isCleanPersistedLocationToken(parsed.targetId) ? parsed : null
  }
  if (
    !isCleanPersistedLocationToken(parsed.environmentId) ||
    canonicalExecutionHostId(rawHostId) === UNRESOLVED_OWNER_HOST_ID
  ) {
    return null
  }
  return parsed
}

/** Validates canonical routable host, non-blank workspace attribution, and clean optional WSL distro. */
export function parseTrustedAgentSessionLocation(location: unknown):
  | {
      readonly kind: 'trusted'
      readonly location: AgentSessionExecutionLocation
      readonly hostId: ExecutionHostId
    }
  | { readonly kind: 'untrusted' } {
  if (!isPlainObject(location)) {
    return { kind: 'untrusted' }
  }
  const parsedHost = parseTrustedPersistedExecutionHostId(location.executionHostId)
  if (!parsedHost) {
    return { kind: 'untrusted' }
  }
  const workspaceId = location.workspaceId
  if (typeof workspaceId !== 'string' || !isCleanPersistedLocationToken(workspaceId)) {
    return { kind: 'untrusted' }
  }
  if (workspaceId.includes('::')) {
    const rawWorktree = splitWorktreeId(workspaceId)
    const parsedWorktree = splitWorktreeIdForFilesystem(workspaceId)
    if (
      !rawWorktree ||
      !parsedWorktree ||
      !isCleanPersistedLocationToken(parsedWorktree.repoId) ||
      !isCleanPersistedLocationToken(parsedWorktree.worktreePath)
    ) {
      return { kind: 'untrusted' }
    }
    if (
      workspaceId.includes(FOLDER_WORKSPACE_INSTANCE_SEPARATOR) &&
      (!rawWorktree.worktreePath.includes(FOLDER_WORKSPACE_INSTANCE_SEPARATOR) ||
        !hasCanonicalFolderWorkspaceInstanceSuffix(workspaceId) ||
        parsedWorktree.worktreePath.includes(FOLDER_WORKSPACE_INSTANCE_SEPARATOR))
    ) {
      return { kind: 'untrusted' }
    }
  }
  const rawDistro = location.wslDistro
  if (
    rawDistro !== undefined &&
    rawDistro !== null &&
    (typeof rawDistro !== 'string' || !isValidPersistedWslDistroName(rawDistro))
  ) {
    return { kind: 'untrusted' }
  }
  const rawKind = location.workspaceKind
  if (rawKind !== undefined && rawKind !== 'git-worktree' && rawKind !== 'folder') {
    return { kind: 'untrusted' }
  }
  return {
    kind: 'trusted',
    location: {
      executionHostId: parsedHost.id,
      workspaceId,
      wslDistro: rawDistro ?? null,
      workspaceKind: rawKind ?? 'git-worktree'
    },
    hostId: parsedHost.id
  }
}

function extractTrustedUnreadableLocation(
  sessionId: string,
  entry: { raw: unknown; conversation?: { location: AgentSessionExecutionLocation } }
):
  | { kind: 'trusted'; location: AgentSessionExecutionLocation; hostId: ExecutionHostId }
  | { kind: 'untrusted' } {
  if (entry.conversation) {
    return parseTrustedAgentSessionLocation(entry.conversation.location)
  }
  const { raw } = entry
  if (
    !isPlainObject(raw) ||
    raw.schemaVersion !== AGENT_SESSION_RECORD_SCHEMA_VERSION ||
    raw.sessionId !== sessionId ||
    !isAgentSessionExecutionLocation(raw.location)
  ) {
    return { kind: 'untrusted' }
  }
  return parseTrustedAgentSessionLocation(raw.location)
}

/** Durable open/background membership derived directly from tab/background tables, independent of conversation decoding. */
function isUnreadableRecordPotentiallyOpen(
  state: AgentSessionStoreState,
  sessionId: string,
  entry: { reason: string; raw: unknown }
): boolean {
  const tabs = state.sessionTabs
  if (
    tabs === null ||
    !tabs.backgroundBackfilled ||
    sessionId.length === 0 ||
    sessionId.includes('\0') ||
    entry.reason === 'ambiguous_raw_record'
  ) {
    return true
  }
  const isOpen = (id: string) => tabs.tabIdFor(id) !== undefined || tabs.isInBackground(id)
  const rawId =
    isPlainObject(entry.raw) && typeof entry.raw.sessionId === 'string' ? entry.raw.sessionId : null
  return isOpen(sessionId) || (rawId !== null && rawId !== sessionId && isOpen(rawId))
}

function buildUnreadableHoldIndex(
  state: AgentSessionStoreState,
  workspaceKeyOf: UnreadableWorkspaceKeyFn
): BuiltUnreadableHoldIndex {
  const byWorkspaceKey = new Map<string, Set<ExecutionHostId>>()
  for (const [sessionId, entry] of state.unreadableRecords) {
    if (!isUnreadableRecordPotentiallyOpen(state, sessionId, entry)) {
      continue
    }
    const attributed = extractTrustedUnreadableLocation(sessionId, entry)
    if (attributed.kind === 'untrusted') {
      return { hasUnscopedHold: true, byWorkspaceKey }
    }
    const key = workspaceKeyOf(attributed.location.workspaceId)
    const hosts = byWorkspaceKey.get(key) ?? new Set<ExecutionHostId>()
    byWorkspaceKey.set(key, hosts.add(attributed.hostId))
  }
  return { hasUnscopedHold: false, byWorkspaceKey }
}

export function hasUnresolvedDurableTabOwners(state: AgentSessionStoreState): boolean {
  const tabs = state.sessionTabs
  const missing = (id: string) => !state.records.has(id) && !state.unreadableRecords.has(id)
  return (
    tabs !== null && (tabs.sessionIds().some(missing) || tabs.backgroundSessionIds().some(missing))
  )
}

export const hasUnscopedOpenHold = (state: AgentSessionStoreState): boolean =>
  hasInvalidRecordKeysState(state) ||
  hasUnreadableSessionTabsState(state) ||
  hasUnresolvedDurableTabOwners(state)

/** Per-store lazy cache of unreadable-open workspace holds, automatically invalidated on unreadableRecords/sessionTabs changes. */
export class AgentSessionUnreadableOpenHoldIndex {
  private readonly builtByKeyFn = new Map<UnreadableWorkspaceKeyFn, BuiltUnreadableHoldIndex>()
  private lastUnreadableRecords: AgentSessionStoreState['unreadableRecords'] | null = null
  private lastSessionTabs: AgentSessionStoreState['sessionTabs'] | undefined = undefined

  hasHold(
    state: AgentSessionStoreState,
    query: UnreadableOpenHoldQuery,
    workspaceKeyOf: UnreadableWorkspaceKeyFn
  ): boolean {
    if (hasUnscopedOpenHold(state)) {
      return true
    }
    if (state.unreadableRecords.size === 0) {
      return false
    }
    if (
      this.lastUnreadableRecords !== state.unreadableRecords ||
      this.lastSessionTabs !== state.sessionTabs
    ) {
      this.builtByKeyFn.clear()
      this.lastUnreadableRecords = state.unreadableRecords
      this.lastSessionTabs = state.sessionTabs
    }
    let built = this.builtByKeyFn.get(workspaceKeyOf)
    if (!built) {
      built = buildUnreadableHoldIndex(state, workspaceKeyOf)
      this.builtByKeyFn.set(workspaceKeyOf, built)
    }
    if (built.hasUnscopedHold) {
      return true
    }
    return built.byWorkspaceKey.get(query.workspaceKey)?.has(query.executionHostId) ?? false
  }
}
