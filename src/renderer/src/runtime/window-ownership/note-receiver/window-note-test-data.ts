import { AGENT_SESSION_PERMISSION_MODES_RUNTIME_CAPABILITY } from '../../../../../shared/agent-session/options/permissions/agent-session-permission-modes-capability'
import { chatPaneKey } from '../../../../../shared/agent-session/view/structured-agent-session-projection'
import type { AgentStatusEntry } from '../../../../../shared/agent-status/contracts/agent-status-types'
import {
  toRuntimeExecutionHostId,
  type ExecutionHostId
} from '../../../../../shared/execution-host/execution-host'
import type { DiffComment } from '../../../../../shared/file-review/diff-comment-types'
import {
  MIN_COMPATIBLE_RUNTIME_CLIENT_VERSION,
  RUNTIME_PROTOCOL_VERSION,
  type RuntimeCapability
} from '../../../../../shared/remote-runtime/protocol/protocol-version'
import { toRelayedWslHostEnvironmentId } from '../../../../../shared/remote-runtime/relay/relayed-wsl-host-id'
import { toRemoteRuntimePtyId } from '../../../../../shared/remote-runtime/remote-runtime-pty-id'
import type { RuntimeStatus } from '../../../../../shared/remote-runtime/session-graph/runtime-session-contracts'
import type { Repo } from '../../../../../shared/repository/repo-types'
import {
  TERMINAL_SEND_APPROVAL_GUARD_RUNTIME_CAPABILITY,
  TERMINAL_SEND_INCARNATION_GUARD_RUNTIME_CAPABILITY
} from '../../../../../shared/terminal/runtime-policy/terminal-runtime-capabilities'
import {
  isTerminalLeafId,
  makePaneKey,
  type TerminalLeafId
} from '../../../../../shared/workspace-layout/stable-pane-id'
import { toWebTerminalSurfaceTabId } from '../../../../../shared/workspace-layout/terminal-surface-id'
import type { Worktree } from '../../../../../shared/worktree/types'
import { diffCommentOwnerKey } from '@/store/slices/diff-comments/diff-comment-owner'

function requireLeafId(value: string): TerminalLeafId {
  if (!isTerminalLeafId(value)) {
    throw new Error(`Invalid test leafId: ${value}`)
  }
  return value
}

export const ENV_ID = 'env-paired-1'
export const HOST_ID = toRuntimeExecutionHostId(ENV_ID)
export const RELAYED_ENV_ID = toRelayedWslHostEnvironmentId({
  pairedEnvironmentId: ENV_ID,
  hostEnvironmentId: 'wsl-1'
})
const RELAYED_HOST_ID = toRuntimeExecutionHostId(RELAYED_ENV_ID)
export const WORKTREE_ID = 'repo-1::wt-1'
export const WINDOW_KEY = 'tab-win-2'
export const GROUP_ID = 'group-2'
export const OTHER_GROUP_ID = 'group-1'
export const CHAT_TAB_ID = 'chat-tab-1'
export const CHAT_SESSION_ID = 'session-live-1'
export const HOST_TERM_TAB_ID = 'host-term-tab-1'
export const DESKTOP_TERM_TAB_ID = toWebTerminalSurfaceTabId(HOST_TERM_TAB_ID)
export const GHOST_TERM_TAB_ID = toWebTerminalSurfaceTabId('host-term-ghost')
export const LEAF_1 = requireLeafId('11111111-1111-4111-8111-111111111111')
export const LEAF_2 = requireLeafId('22222222-2222-4222-8222-222222222222')
export const LEAF_GHOST = requireLeafId('33333333-3333-4333-8333-333333333333')
export const HANDLE_1 = 'term-handle-1'
export const HANDLE_2 = 'term-handle-2'
export const PTY_1 = toRemoteRuntimePtyId(HANDLE_1, ENV_ID)
export const PTY_2 = toRemoteRuntimePtyId(HANDLE_2, ENV_ID)
export const RELAYED_PTY_1 = toRemoteRuntimePtyId(HANDLE_1, RELAYED_ENV_ID)
export const INC_1 = 'incarnation-1'
export const INC_2 = 'incarnation-2'
export const ATTEMPT_ID = '11111111-2222-4333-8444-555555555555'

const makeDisplay = (hostId: ExecutionHostId) => ({
  hostId,
  workspaceKey: WORKTREE_ID,
  server: { pairingRevision: 5, runtimeId: 'rt-1', epoch: 'ep-1' }
})

const makeOwnerKey = (environmentId: string) =>
  diffCommentOwnerKey({
    kind: 'worktree',
    worktreeId: WORKTREE_ID,
    authority: { endpoint: { kind: 'environment', environmentId }, at: 'local' }
  })

export const DISPLAY = makeDisplay(HOST_ID)
export const OWNER_KEY = makeOwnerKey(ENV_ID)
export const RELAYED_DISPLAY = makeDisplay(RELAYED_HOST_ID)
export const RELAYED_OWNER_KEY = makeOwnerKey(RELAYED_ENV_ID)

export const makeStatus = (
  runtimeId: string,
  capabilities: readonly RuntimeCapability[]
): RuntimeStatus => ({
  runtimeId,
  rendererGraphEpoch: 1,
  graphStatus: 'ready',
  authoritativeWindowId: 1,
  liveTabCount: 1,
  liveLeafCount: 1,
  runtimeProtocolVersion: RUNTIME_PROTOCOL_VERSION,
  minCompatibleRuntimeClientVersion: MIN_COMPATIBLE_RUNTIME_CLIENT_VERSION,
  capabilities: [...capabilities]
})

export const FULL_CAPABILITIES: readonly RuntimeCapability[] = [
  TERMINAL_SEND_INCARNATION_GUARD_RUNTIME_CAPABILITY,
  TERMINAL_SEND_APPROVAL_GUARD_RUNTIME_CAPABILITY,
  AGENT_SESSION_PERMISSION_MODES_RUNTIME_CAPABILITY
]

export const makeNote = (overrides: Partial<DiffComment> = {}): DiffComment => ({
  id: 'note-1',
  worktreeId: WORKTREE_ID,
  filePath: 'src/app.ts',
  lineNumber: 12,
  side: 'modified',
  body: 'Check null branch',
  createdAt: 100,
  updatedAt: 200,
  ...overrides
})

function makeAgentStatusEntry(
  paneKey: string,
  agentType: AgentStatusEntry['agentType'],
  state: AgentStatusEntry['state'],
  prompt: string
): [string, AgentStatusEntry] {
  return [
    paneKey,
    {
      paneKey,
      worktreeId: WORKTREE_ID,
      agentType,
      state,
      prompt,
      stateStartedAt: 50,
      updatedAt: 100,
      stateHistory: []
    }
  ]
}

export function makeStatusEntry(
  tabId: string,
  leafId: TerminalLeafId,
  agentType: AgentStatusEntry['agentType'],
  state: AgentStatusEntry['state'],
  prompt: string
): [string, AgentStatusEntry] {
  return makeAgentStatusEntry(makePaneKey(tabId, leafId), agentType, state, prompt)
}

export function makeChatStatusEntry(
  sessionId: string,
  agentType: AgentStatusEntry['agentType'],
  state: AgentStatusEntry['state'],
  prompt: string
): [string, AgentStatusEntry] {
  return makeAgentStatusEntry(chatPaneKey(sessionId), agentType, state, prompt)
}

export const makeRepo = (hostId: ExecutionHostId): Repo => ({
  id: 'repo-1',
  path: '/repo-1',
  displayName: 'Repo 1',
  badgeColor: '#3b82f6',
  addedAt: 1,
  executionHostId: hostId
})

export const makeWorktree = (
  hostId: ExecutionHostId,
  envId: string,
  notes: readonly DiffComment[]
): Worktree => ({
  id: WORKTREE_ID,
  repoId: 'repo-1',
  hostId,
  runtimeOwnerEnvironmentId: envId,
  displayName: 'wt-1',
  comment: '',
  linkedIssue: null,
  linkedPR: null,
  linkedLinearIssue: null,
  isArchived: false,
  isUnread: false,
  isPinned: false,
  sortOrder: 0,
  lastActivityAt: 100,
  path: '/repo-1/wt-1',
  head: 'abc123',
  branch: 'main',
  isBare: false,
  isMainWorktree: true,
  diffComments: [...notes]
})
