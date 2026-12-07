import { describe, expect, it } from 'vitest'
import {
  resolveLaunchableWorkspaceTarget,
  type LaunchableWorkspaceLookupState
} from '@/components/editor/agent-selection/editor-selection-agent-delivery'
import type { FolderWorkspace } from '../../../shared/folder-workspaces/folder-workspace-types'
import type {
  FormattedEditorSelectionPayload,
  LaunchAgentWithSelectionRequest
} from '../../../shared/multi-window/global-agent-directory-types'
import type { Worktree } from '../../../shared/worktree/types'
import {
  evaluateAgentSelectionDeliveryTarget,
  type AgentSelectionTargetSnapshot
} from './deliver-cross-window-agent-selection'
import { planCrossWindowAgentLaunchArgs } from './launch-cross-window-agent-with-selection'

const LEAF_ID = '11111111-1111-4111-8111-111111111111'

function createTerminalSnapshot(
  overrides: Partial<AgentSelectionTargetSnapshot> = {}
): AgentSelectionTargetSnapshot {
  return {
    targetKey: `win_primary:tab-1:${LEAF_ID}`,
    worktreeId: 'wt-alpha',
    kind: 'tui-terminal',
    tabId: 'tab-1',
    paneId: LEAF_ID,
    sessionId: null,
    activityState: 'idle',
    inputBlockedReason: null,
    exists: true,
    hasComposer: false,
    ...overrides
  }
}

function createChatSnapshot(
  overrides: Partial<AgentSelectionTargetSnapshot> = {}
): AgentSelectionTargetSnapshot {
  return {
    targetKey: 'win_primary:chat:sess-42',
    worktreeId: 'wt-alpha',
    kind: 'structured-chat',
    tabId: 'chat-tab-1',
    paneId: null,
    sessionId: 'sess-42',
    activityState: 'idle',
    inputBlockedReason: null,
    exists: true,
    hasComposer: true,
    ...overrides
  }
}

const SAMPLE_SELECTION: FormattedEditorSelectionPayload = {
  formattedPrompt: 'src/index.ts:10-12\n```ts\nexport const x = 1\n```',
  relativeFilePath: 'src/index.ts',
  startLine: 10,
  endLine: 12,
  sourceWorktreeId: 'wt-beta',
  executionHostId: 'local',
  truncated: false,
  byteLength: 50
}

function createWorktreeRow(overrides: Partial<Worktree> = {}): Worktree {
  return {
    id: 'wt-alpha',
    repoId: 'repo-1',
    path: '/workspace/alpha',
    head: 'abc1234',
    branch: 'refs/heads/main',
    isBare: false,
    isMainWorktree: true,
    displayName: 'alpha',
    comment: '',
    linkedIssue: null,
    linkedPR: null,
    linkedLinearIssue: null,
    isArchived: false,
    isUnread: false,
    isPinned: false,
    sortOrder: 0,
    lastActivityAt: 0,
    hostId: 'local',
    ...overrides
  }
}

function createFolderWorkspaceRow(overrides: Partial<FolderWorkspace> = {}): FolderWorkspace {
  return {
    id: 'fw-docs',
    projectGroupId: 'group-1',
    name: 'docs',
    folderPath: '/workspace/docs',
    connectionId: null,
    executionHostId: 'ssh:box-1',
    linkedTask: null,
    comment: '',
    isArchived: false,
    isUnread: false,
    isPinned: false,
    sortOrder: 0,
    lastActivityAt: 0,
    createdAt: 0,
    updatedAt: 0,
    ...overrides
  }
}

function createLookupState(args: {
  worktrees?: readonly Worktree[]
  folderWorkspaces?: readonly FolderWorkspace[]
}): LaunchableWorkspaceLookupState {
  const worktrees = args.worktrees ?? []
  const folderWorkspaces = args.folderWorkspaces ?? []
  return {
    repos: [],
    folderWorkspaces: [...folderWorkspaces],
    projectGroups: [],
    getKnownWorktreeById: (worktreeId, executionHostId) =>
      worktrees.find(
        (wt) => wt.id === worktreeId && (!executionHostId || wt.hostId === executionHostId)
      )
  }
}

describe('evaluateAgentSelectionDeliveryTarget', () => {
  it('blocks writes when a terminal agent is waiting or blocked on permission confirmation', () => {
    const waitingSend = evaluateAgentSelectionDeliveryTarget(
      createTerminalSnapshot({ activityState: 'waiting' }),
      null,
      'send'
    )
    expect(waitingSend).toEqual({
      ok: false,
      code: 'AGENT_INPUT_BLOCKED',
      reason: 'Agent is waiting for approval',
      targetKey: `win_primary:tab-1:${LEAF_ID}`
    })

    const blockedSend = evaluateAgentSelectionDeliveryTarget(
      createTerminalSnapshot({
        activityState: 'blocked',
        inputBlockedReason: 'Agent needs permission'
      }),
      null,
      'send'
    )
    expect(blockedSend).toEqual({
      ok: false,
      code: 'AGENT_INPUT_BLOCKED',
      reason: 'Agent needs permission',
      targetKey: `win_primary:tab-1:${LEAF_ID}`
    })

    // A plain terminal target without a chat composer writes to PTY even in add mode.
    const blockedPtyQuote = evaluateAgentSelectionDeliveryTarget(
      createTerminalSnapshot({ activityState: 'blocked' }),
      null,
      'add'
    )
    expect(blockedPtyQuote).toEqual({
      ok: false,
      code: 'AGENT_INPUT_BLOCKED',
      reason: 'Agent needs permission',
      targetKey: `win_primary:tab-1:${LEAF_ID}`
    })
  })

  it('blocks delivery when terminalPaneSendRefusal reports a refusal', () => {
    const refusal = 'Agent may be waiting for approval'
    expect(evaluateAgentSelectionDeliveryTarget(createTerminalSnapshot(), refusal, 'send')).toEqual(
      {
        ok: false,
        code: 'AGENT_INPUT_BLOCKED',
        reason: 'Agent may be waiting for approval',
        targetKey: `win_primary:tab-1:${LEAF_ID}`
      }
    )

    expect(evaluateAgentSelectionDeliveryTarget(createTerminalSnapshot(), refusal, 'add')).toEqual({
      ok: false,
      code: 'AGENT_INPUT_BLOCKED',
      reason: 'Agent may be waiting for approval',
      targetKey: `win_primary:tab-1:${LEAF_ID}`
    })
  })

  it('returns AGENT_TARGET_NOT_FOUND when the target or pane no longer exists', () => {
    expect(evaluateAgentSelectionDeliveryTarget(null, null, 'send')).toEqual({
      ok: false,
      code: 'AGENT_TARGET_NOT_FOUND',
      reason: 'Agent target is no longer available'
    })

    expect(
      evaluateAgentSelectionDeliveryTarget(createTerminalSnapshot({ exists: false }), null, 'send')
    ).toEqual({
      ok: false,
      code: 'AGENT_TARGET_NOT_FOUND',
      reason: 'Agent target is no longer available',
      targetKey: `win_primary:tab-1:${LEAF_ID}`
    })

    expect(
      evaluateAgentSelectionDeliveryTarget(
        createTerminalSnapshot({
          activityState: 'exited',
          inputBlockedReason: 'Terminal is no longer available'
        }),
        null,
        'send'
      )
    ).toEqual({
      ok: false,
      code: 'AGENT_TARGET_NOT_FOUND',
      reason: 'Terminal is no longer available',
      targetKey: `win_primary:tab-1:${LEAF_ID}`
    })
  })

  it('admits idle and working targets with exact delivery payloads', () => {
    expect(
      evaluateAgentSelectionDeliveryTarget(
        createTerminalSnapshot({ activityState: 'idle' }),
        null,
        'send'
      )
    ).toEqual({
      ok: true,
      mode: 'send',
      deliveryKind: 'pty-send',
      targetKey: `win_primary:tab-1:${LEAF_ID}`,
      worktreeId: 'wt-alpha',
      messageTarget: { kind: 'terminal', tabId: 'tab-1', leafId: LEAF_ID }
    })

    expect(
      evaluateAgentSelectionDeliveryTarget(
        createTerminalSnapshot({ activityState: 'working' }),
        null,
        'add'
      )
    ).toEqual({
      ok: true,
      mode: 'add-to-chat',
      deliveryKind: 'pty-quote',
      targetKey: `win_primary:tab-1:${LEAF_ID}`,
      worktreeId: 'wt-alpha',
      messageTarget: { kind: 'terminal', tabId: 'tab-1', leafId: LEAF_ID }
    })

    expect(
      evaluateAgentSelectionDeliveryTarget(
        createChatSnapshot({ activityState: 'working' }),
        null,
        'send'
      )
    ).toEqual({
      ok: true,
      mode: 'send',
      deliveryKind: 'structured-send',
      targetKey: 'win_primary:chat:sess-42',
      worktreeId: 'wt-alpha',
      messageTarget: { kind: 'structured-session', sessionId: 'sess-42' }
    })

    // Composer draft quotes do not write to PTY even if the chat is waiting.
    expect(
      evaluateAgentSelectionDeliveryTarget(
        createChatSnapshot({ activityState: 'waiting' }),
        null,
        'add'
      )
    ).toEqual({
      ok: true,
      mode: 'add-to-chat',
      deliveryKind: 'composer-quote',
      targetKey: 'win_primary:chat:sess-42',
      worktreeId: 'wt-alpha',
      messageTarget: { kind: 'structured-session', sessionId: 'sess-42' }
    })
  })
})

describe('resolveLaunchableWorkspaceTarget', () => {
  it('rejects missing, retired, teammate, and mismatched-host workspaces while resolving worktrees and folders', () => {
    const retired = createWorktreeRow({ id: 'wt-removing', removing: true, removalRecorded: true })
    const live = createWorktreeRow({ id: 'wt-alpha', hostId: 'local' })
    const folder = createFolderWorkspaceRow({ id: 'fw-docs', executionHostId: 'ssh:box-1' })
    const state = createLookupState({ worktrees: [live, retired], folderWorkspaces: [folder] })

    expect(resolveLaunchableWorkspaceTarget(state, 'wt-missing')).toBeNull()
    expect(resolveLaunchableWorkspaceTarget(state, 'wt-removing')).toBeNull()
    expect(resolveLaunchableWorkspaceTarget(state, 'person:fw-docs:bot-1:acct-1')).toBeNull()
    expect(resolveLaunchableWorkspaceTarget(state, 'folder:fw-missing')).toBeNull()
    expect(resolveLaunchableWorkspaceTarget(state, 'folder:fw-docs', 'local')).toBeNull()
    expect(resolveLaunchableWorkspaceTarget(state, 'wt-alpha', 'ssh:box-1')).toBeNull()

    expect(resolveLaunchableWorkspaceTarget(state, 'wt-alpha')).toEqual({
      kind: 'worktree',
      worktreeId: 'wt-alpha',
      executionHostId: 'local'
    })
    expect(resolveLaunchableWorkspaceTarget(state, 'folder:fw-docs')).toEqual({
      kind: 'folder',
      worktreeId: 'folder:fw-docs',
      executionHostId: 'ssh:box-1'
    })
  })
})

describe('planCrossWindowAgentLaunchArgs', () => {
  it('omits groupId for unopened workspaces and launches silently in the background for cross-workspace send', () => {
    const request: LaunchAgentWithSelectionRequest = {
      worktreeId: 'wt-beta',
      executionHostId: 'local',
      agentId: 'claude',
      mode: 'send',
      selection: SAMPLE_SELECTION
    }
    const plan = planCrossWindowAgentLaunchArgs({
      request,
      primaryState: {
        activeWorktreeId: 'wt-alpha',
        activeGroupIdByWorktree: {},
        groupsByWorktree: {}
      },
      resolvedAgent: 'claude',
      requestId: 'req-1'
    })

    expect('groupId' in plan.launchArgs).toBe(false)
    expect(plan).toEqual({
      shouldRevealWorkspace: false,
      executionHostId: 'local',
      launchArgs: {
        requestId: 'req-1',
        agent: 'claude',
        worktreeId: 'wt-beta',
        workspaceExecutionHostId: 'local',
        prompt: 'src/index.ts:10-12\n```ts\nexport const x = 1\n```',
        promptDelivery: 'submit-after-ready',
        promptKeptByCaller: true,
        launchSource: 'native_chat',
        activate: false
      }
    })
  })

  it('activates workspace and prepares a quoted draft in add-to-chat mode even when activeWorktreeId already matches', () => {
    const request: LaunchAgentWithSelectionRequest = {
      worktreeId: 'wt-beta',
      executionHostId: 'local',
      agentId: 'codex',
      mode: 'add-to-chat',
      selection: SAMPLE_SELECTION
    }
    const plan = planCrossWindowAgentLaunchArgs({
      request,
      primaryState: {
        activeWorktreeId: 'wt-beta',
        activeGroupIdByWorktree: { 'wt-beta': 'group-7' },
        groupsByWorktree: {}
      },
      resolvedAgent: 'codex',
      requestId: 'req-2'
    })

    expect(plan).toEqual({
      shouldRevealWorkspace: true,
      executionHostId: 'local',
      launchArgs: {
        requestId: 'req-2',
        agent: 'codex',
        worktreeId: 'wt-beta',
        workspaceExecutionHostId: 'local',
        groupId: 'group-7',
        prompt: '> src/index.ts:10-12\n> ```ts\n> export const x = 1\n> ```\n\n',
        promptDelivery: 'draft',
        launchSource: 'native_chat',
        activate: true
      }
    })
  })
})
