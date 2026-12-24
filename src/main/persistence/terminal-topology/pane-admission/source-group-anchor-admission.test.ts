import { describe, expect, it, vi } from 'vitest'
import {
  LOCAL_EXECUTION_HOST_ID,
  type ExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import {
  TEAMMATE_HOMES_SESSION_PARTITION,
  type WorkspaceSessionPartitionId
} from '../../../../shared/workspace-session/teammate-homes-session-partition'
import type { WorkspaceSessionState } from '../../../../shared/workspace-session/workspace-session-state-types'
import type { LayoutApplyReply } from '../../../../shared/workspace-layout/workspace-layout-command-types'
import { loadWorkspaceLayoutWithoutReport } from '../../../../shared/workspace-layout/persistence/workspace-layout-load'
import { nameBasedLoadContext } from '../../../../shared/workspace-layout/persistence/workspace-layout-minted-ids'
import { layoutGroupsVisibility } from '../../../../shared/workspace-layout/client-views/workspace-layout-client-visibility'
import {
  admitPaneToSession,
  applyCommandToSession,
  type TerminalPaneAdmission
} from './terminal-pane-admission'
import {
  resolveAnchoredSourceGroup,
  type SourceGroupAnchorFailureReason,
  type VerifiedSourceGroupAnchor,
  type VerifiedSourceGroupParent
} from './source-group-anchor'
import { applyChatTabBatchToSession } from './chat-tab-batch-admission'
import { partialRuntimeStore } from '../../../runtime/construction/test-context/runtime-store-partial-fixture'
import {
  createChatTabLayoutQueue,
  type QueuedChatTabChange
} from '../../../runtime/session-tabs/chat/agent-session-tab-layout-queue'
import { buildPartitionChatTabBatches } from '../../../runtime/session-tabs/chat/startup-chat-tab-batch'
import { spawnInAdmittedPane } from '../../../runtime/terminal/launch/runtime-pane-admission'

const W1 = 'folder:ws-1'
const W_OTHER = 'folder:ws-other'
const PERSON_W1 = 'person:bot-1:usr_mate:ws-1'
const G_FIRST = 'group-first'
const G_ACTIVE = 'group-active'
const G_PARENT = 'group-parent'

const LEAF_FIRST = '11111111-1111-4111-8111-111111111101'
const LEAF_ACTIVE = '11111111-1111-4111-8111-111111111102'
const LEAF_PARENT = '11111111-1111-4111-8111-111111111103'
const LEAF_BEFORE = '11111111-1111-4111-8111-111111111104'
const LEAF_AFTER = '11111111-1111-4111-8111-111111111105'
const LEAF_OTHER = '11111111-1111-4111-8111-111111111106'
const LEAF_WORKER = '22222222-2222-4222-8222-222222222201'

const PTY_PARENT = 'pty-native-parent'
const CHAT_PARENT_SESSION = '33333333-3333-4333-8333-333333333301'
const CHAT_WORKER_1 = '44444444-4444-4444-8444-444444444401'
const CHAT_WORKER_2 = '44444444-4444-4444-8444-444444444402'
const CHAT_WORKER_3 = '44444444-4444-4444-8444-444444444403'
const CHAT_ORDINARY = '44444444-4444-4444-8444-444444444499'

function shuffledThreeGroupSession(options?: {
  worktreeId?: string
  parentPinned?: boolean
  secondPinnedTab?: boolean
}): WorkspaceSessionState {
  const ws = options?.worktreeId ?? W1
  const parentChatTabId = `agent-session:${CHAT_PARENT_SESSION}`
  const tabOrderParent = options?.parentPinned
    ? ['tab-parent-term', parentChatTabId, 'tab-after']
    : ['tab-before', 'tab-parent-term', parentChatTabId, 'tab-after']
  const terminal = (title: string, sortOrder: number, worktreeId = ws) => ({
    id: `tab-${title}`,
    title,
    worktreeId,
    ptyId: null,
    customTitle: null,
    color: null,
    sortOrder,
    createdAt: 1
  })
  const tab = (id: string, groupId: string, sortOrder: number, worktreeId = ws) => ({
    id,
    entityId: id,
    groupId,
    worktreeId,
    contentType: 'terminal' as const,
    label: id,
    customLabel: null,
    color: null,
    sortOrder,
    createdAt: 1
  })
  return {
    activeRepoId: null,
    activeWorktreeId: ws,
    activeTabId: 'tab-active',
    tabsByWorktree: {
      [ws]: [
        terminal('first', 0),
        terminal('active', 1),
        ...(options?.parentPinned ? [] : [terminal('before', 2)]),
        terminal('parent-term', 3),
        terminal('after', 4)
      ],
      [W_OTHER]: [terminal('other', 0, W_OTHER)]
    },
    unifiedTabs: {
      [ws]: [
        tab('tab-first', G_FIRST, 0),
        tab('tab-active', G_ACTIVE, 1),
        ...(options?.parentPinned ? [] : [tab('tab-before', G_PARENT, 2)]),
        {
          ...tab('tab-parent-term', G_PARENT, 3),
          ...(options?.parentPinned ? { isPinned: true } : {})
        },
        {
          ...tab(parentChatTabId, G_PARENT, 4),
          entityId: CHAT_PARENT_SESSION,
          contentType: 'agent-session',
          agentSessionAgent: 'codex',
          ...(options?.secondPinnedTab ? { isPinned: true } : {})
        },
        tab('tab-after', G_PARENT, 5)
      ],
      [W_OTHER]: [tab('tab-other', 'group-other', 0, W_OTHER)]
    },
    tabGroups: {
      [ws]: [
        { id: G_FIRST, worktreeId: ws, activeTabId: 'tab-first', tabOrder: ['tab-first'] },
        { id: G_ACTIVE, worktreeId: ws, activeTabId: 'tab-active', tabOrder: ['tab-active'] },
        {
          id: G_PARENT,
          worktreeId: ws,
          activeTabId: tabOrderParent[0] ?? null,
          tabOrder: tabOrderParent
        }
      ],
      [W_OTHER]: [
        {
          id: 'group-other',
          worktreeId: W_OTHER,
          activeTabId: 'tab-other',
          tabOrder: ['tab-other']
        }
      ]
    },
    tabGroupLayouts: {
      [ws]: {
        type: 'split',
        direction: 'horizontal',
        ratio: 0.5,
        first: { type: 'leaf', groupId: G_FIRST },
        second: {
          type: 'split',
          direction: 'horizontal',
          ratio: 0.5,
          first: { type: 'leaf', groupId: G_ACTIVE },
          second: { type: 'leaf', groupId: G_PARENT }
        }
      }
    },
    activeGroupIdByWorktree: { [ws]: G_ACTIVE },
    activeTabIdByWorktree: { [ws]: 'tab-active' },
    terminalLayoutsByTabId: {
      'tab-first': {
        root: { type: 'leaf', leafId: LEAF_FIRST },
        activeLeafId: LEAF_FIRST,
        expandedLeafId: null,
        ptyIdsByLeafId: { [LEAF_FIRST]: 'pty-first' }
      },
      'tab-active': {
        root: { type: 'leaf', leafId: LEAF_ACTIVE },
        activeLeafId: LEAF_ACTIVE,
        expandedLeafId: null,
        ptyIdsByLeafId: { [LEAF_ACTIVE]: 'pty-active' }
      },
      ...(options?.parentPinned
        ? {}
        : {
            'tab-before': {
              root: { type: 'leaf' as const, leafId: LEAF_BEFORE },
              activeLeafId: LEAF_BEFORE,
              expandedLeafId: null,
              ptyIdsByLeafId: { [LEAF_BEFORE]: 'pty-before' }
            }
          }),
      'tab-parent-term': {
        root: { type: 'leaf', leafId: LEAF_PARENT },
        activeLeafId: LEAF_PARENT,
        expandedLeafId: null,
        ptyIdsByLeafId: { [LEAF_PARENT]: PTY_PARENT }
      },
      'tab-after': {
        root: { type: 'leaf', leafId: LEAF_AFTER },
        activeLeafId: LEAF_AFTER,
        expandedLeafId: null,
        ptyIdsByLeafId: { [LEAF_AFTER]: 'pty-after' }
      },
      'tab-other': {
        root: { type: 'leaf', leafId: LEAF_OTHER },
        activeLeafId: LEAF_OTHER,
        expandedLeafId: null,
        ptyIdsByLeafId: { [LEAF_OTHER]: 'pty-other' }
      }
    }
  }
}

function makeAnchor(
  parent: VerifiedSourceGroupParent | (() => VerifiedSourceGroupParent | null),
  options?: {
    partition?: WorkspaceSessionPartitionId
    list?: string
    initialParent?: VerifiedSourceGroupParent
    onRefused?: (reason: SourceGroupAnchorFailureReason) => void
  }
): VerifiedSourceGroupAnchor {
  const initialParent =
    options?.initialParent ?? (typeof parent === 'function' ? parent()! : parent)
  return {
    resolveLiveParent: typeof parent === 'function' ? parent : () => parent,
    initialParent,
    expectedPartition: options?.partition ?? LOCAL_EXECUTION_HOST_ID,
    expectedList: options?.list ?? W1,
    ...(options?.onRefused ? { onRefused: options.onRefused } : {})
  }
}

describe('source-group anchor commit-time admission (Terminal + Chat queue + Chat batch)', () => {
  it('admits terminal workers into G_parent after terminal or chat parent, ignoring stale hints and preserving pinned partition and selection', () => {
    const session = shuffledThreeGroupSession()
    const terminalAnchor = makeAnchor({
      kind: 'terminal',
      leafId: LEAF_PARENT,
      ptyId: PTY_PARENT,
      tabId: 'tab-parent-term'
    })
    const admitted = admitPaneToSession(LOCAL_EXECUTION_HOST_ID, session, {
      type: 'createTerminalTab',
      workspace: W1,
      tabId: 'tab-worker-1',
      leafId: LEAF_WORKER,
      // Deliberately stale hints pointing at G_first/tab-first must be ignored.
      groupId: G_FIRST,
      afterTabId: 'tab-first',
      sourceAnchor: terminalAnchor
    })
    expect(admitted.value).toBe('admitted')
    expect(admitted.session?.tabGroups?.[W1]).toHaveLength(3)
    expect(admitted.session?.tabGroups?.[W1]?.find((g) => g.id === G_PARENT)?.tabOrder).toEqual([
      'tab-before',
      'tab-parent-term',
      'tab-worker-1',
      `agent-session:${CHAT_PARENT_SESSION}`,
      'tab-after'
    ])
    expect(admitted.session?.activeGroupIdByWorktree?.[W1]).toBe(G_ACTIVE)
    expect(admitted.session?.activeTabIdByWorktree?.[W1]).toBe('tab-active')
    expect(admitted.session?.terminalLayoutsByTabId?.['tab-parent-term']?.root).toEqual({
      type: 'leaf',
      leafId: LEAF_PARENT
    })
    expect(admitted.session?.tabGroupLayouts?.[W1]).toEqual(session.tabGroupLayouts?.[W1])
    expect(admitted.session?.tabsByWorktree?.[W_OTHER]).toEqual(session.tabsByWorktree?.[W_OTHER])

    // Structured chat parent -> terminal worker lands right after the chat tab in G_parent.
    const chatAnchor = makeAnchor({
      kind: 'agent-session',
      entityId: CHAT_PARENT_SESSION,
      tabId: `agent-session:${CHAT_PARENT_SESSION}`
    })
    const fromChat = admitPaneToSession(LOCAL_EXECUTION_HOST_ID, session, {
      type: 'createTerminalTab',
      workspace: W1,
      tabId: 'tab-worker-2',
      leafId: LEAF_WORKER,
      sourceAnchor: chatAnchor
    })
    expect(fromChat.value).toBe('admitted')
    expect(fromChat.session?.tabGroups?.[W1]?.find((g) => g.id === G_PARENT)?.tabOrder).toEqual([
      'tab-before',
      'tab-parent-term',
      `agent-session:${CHAT_PARENT_SESSION}`,
      'tab-worker-2',
      'tab-after'
    ])

    // Pinned parent: new unpinned worker tab stays in G_parent after the pinned partition.
    const pinnedSession = shuffledThreeGroupSession({ parentPinned: true, secondPinnedTab: true })
    const pinnedAdmitted = admitPaneToSession(LOCAL_EXECUTION_HOST_ID, pinnedSession, {
      type: 'createTerminalTab',
      workspace: W1,
      tabId: 'tab-worker-pinned',
      leafId: LEAF_WORKER,
      sourceAnchor: terminalAnchor
    })
    expect(pinnedAdmitted.value).toBe('admitted')
    expect(
      pinnedAdmitted.session?.tabGroups?.[W1]?.find((g) => g.id === G_PARENT)?.tabOrder
    ).toEqual([
      'tab-parent-term',
      `agent-session:${CHAT_PARENT_SESSION}`,
      'tab-worker-pinned',
      'tab-after'
    ])
  })

  it('recomputes group after parent moves or merges and refuses without spawning when parent disappears or changes binding', async () => {
    const session = shuffledThreeGroupSession()
    const moved = applyCommandToSession(LOCAL_EXECUTION_HOST_ID, session, {
      type: 'moveTab',
      workspace: W1,
      tabId: 'tab-parent-term',
      toGroupId: G_FIRST,
      index: 1
    })
    expect(moved.value.ok).toBe(true)
    const anchor = makeAnchor({
      kind: 'terminal',
      leafId: LEAF_PARENT,
      ptyId: PTY_PARENT,
      tabId: 'tab-parent-term'
    })
    const afterMove = admitPaneToSession(LOCAL_EXECUTION_HOST_ID, moved.session!, {
      type: 'createTerminalTab',
      workspace: W1,
      tabId: 'tab-worker-moved',
      leafId: LEAF_WORKER,
      sourceAnchor: anchor
    })
    expect(afterMove.value).toBe('admitted')
    expect(afterMove.session?.tabGroups?.[W1]?.find((g) => g.id === G_FIRST)?.tabOrder).toEqual([
      'tab-first',
      'tab-parent-term',
      'tab-worker-moved'
    ])

    // Close parent tab -> admission refuses and spawnInAdmittedPane aborts BEFORE controller.spawn.
    const closed = applyCommandToSession(LOCAL_EXECUTION_HOST_ID, session, {
      type: 'closeTabs',
      workspace: W1,
      tabIds: ['tab-parent-term'],
      force: true
    })
    expect(closed.value.ok).toBe(true)
    const spawn = vi.fn()
    const reasons: SourceGroupAnchorFailureReason[] = []
    await expect(
      spawnInAdmittedPane(
        partialRuntimeStore({
          admitTerminalPane: async (admission: TerminalPaneAdmission) =>
            admitPaneToSession(LOCAL_EXECUTION_HOST_ID, closed.session!, admission).value
        }),
        { spawn },
        {
          cols: 80,
          rows: 24,
          cwd: '/tmp',
          worktreeId: W1,
          tabId: 'tab-worker-refused',
          leafId: LEAF_WORKER,
          preAllocatedHandle: 'term_worker_refused',
          placement: { kind: 'new-tab' },
          sourceAnchor: makeAnchor(
            { kind: 'terminal', leafId: LEAF_PARENT, ptyId: PTY_PARENT, tabId: 'tab-parent-term' },
            { onRefused: (r) => reasons.push(r) }
          )
        }
      )
    ).rejects.toMatchObject({ code: 'worker_parent_tab_missing' })
    expect(spawn).not.toHaveBeenCalled()
    expect(reasons).toEqual(['binding_changed'])

    // Wrong PTY id / incarnation fails binding_changed / parent_not_live without mutating layout.
    const wrongPty = admitPaneToSession(LOCAL_EXECUTION_HOST_ID, session, {
      type: 'createTerminalTab',
      workspace: W1,
      tabId: 'tab-worker-wrong-pty',
      leafId: LEAF_WORKER,
      sourceAnchor: makeAnchor({
        kind: 'terminal',
        leafId: LEAF_PARENT,
        ptyId: 'pty-other-incarnation',
        tabId: 'tab-parent-term'
      })
    })
    expect(wrongPty).toEqual({ value: 'source_parent_unavailable', session: null })
  })

  it('recomputes on move and refuses stale parent in Chat queue admit without falling back to G_first/G_active', async () => {
    let currentSession = shuffledThreeGroupSession()
    let parentLive = true
    let moveOnce = true
    const anchor = makeAnchor(
      () =>
        parentLive
          ? {
              kind: 'agent-session',
              entityId: CHAT_PARENT_SESSION,
              tabId: `agent-session:${CHAT_PARENT_SESSION}`
            }
          : null,
      {
        initialParent: {
          kind: 'agent-session',
          entityId: CHAT_PARENT_SESSION,
          tabId: `agent-session:${CHAT_PARENT_SESSION}`
        }
      }
    )
    const queue = createChatTabLayoutQueue({
      sessionOf: () => currentSession,
      hostIdOf: () => LOCAL_EXECUTION_HOST_ID,
      apply: async (command, run): Promise<LayoutApplyReply> => {
        // Simulate parent moving from G_parent -> G_first right before commit lock admits.
        if (moveOnce) {
          moveOnce = false
          const moved = applyCommandToSession(LOCAL_EXECUTION_HOST_ID, currentSession, {
            type: 'moveTab',
            workspace: W1,
            tabId: `agent-session:${CHAT_PARENT_SESSION}`,
            toGroupId: G_FIRST,
            index: 1
          })
          currentSession = moved.session!
        }
        if (run?.admit && !run.admit([currentSession])) {
          return { ok: false, code: 'tab_not_found' }
        }
        const applied = applyCommandToSession(LOCAL_EXECUTION_HOST_ID, currentSession, command)
        if (applied.session) {
          currentSession = applied.session
        }
        return applied.value
      }
    })

    const outcomes: unknown[] = []
    await queue([
      {
        worktreeId: W1,
        change: {
          open: {
            sessionId: CHAT_WORKER_1,
            agent: 'codex',
            tabId: `agent-session:${CHAT_WORKER_1}`,
            sourceAnchor: anchor,
            onOutcome: (o) => outcomes.push(o)
          }
        }
      }
    ])
    expect(outcomes).toEqual([
      {
        ok: true,
        committed: true,
        tabId: `agent-session:${CHAT_WORKER_1}`,
        groupId: G_FIRST,
        afterTabId: `agent-session:${CHAT_PARENT_SESSION}`
      }
    ])
    expect(currentSession.tabGroups?.[W1]?.find((g) => g.id === G_FIRST)?.tabOrder).toEqual([
      'tab-first',
      `agent-session:${CHAT_PARENT_SESSION}`,
      `agent-session:${CHAT_WORKER_1}`
    ])

    // Re-attempting an anchored open when a row for that session already exists MUST refuse (never noop).
    const conflictOutcomes: unknown[] = []
    await queue([
      {
        worktreeId: W1,
        change: {
          open: {
            sessionId: CHAT_WORKER_1,
            agent: 'codex',
            tabId: `agent-session:${CHAT_WORKER_1}`,
            sourceAnchor: anchor,
            onOutcome: (o) => conflictOutcomes.push(o)
          }
        }
      }
    ])
    expect(conflictOutcomes).toEqual([
      { ok: false, code: 'tab_placement_conflict', reason: 'existing_tab_not_anchored' }
    ])

    // Now parent disappears inside admit lock -> MUST refuse and NOT retry or land anywhere.
    let refuseInsideAdmit = true
    const staleOutcomes: unknown[] = []
    const queueRefuse = createChatTabLayoutQueue({
      sessionOf: () => currentSession,
      hostIdOf: () => LOCAL_EXECUTION_HOST_ID,
      apply: async (command, run): Promise<LayoutApplyReply> => {
        if (refuseInsideAdmit) {
          refuseInsideAdmit = false
          parentLive = false
        }
        if (run?.admit && !run.admit([currentSession])) {
          return { ok: false, code: 'tab_not_found' }
        }
        const applied = applyCommandToSession(LOCAL_EXECUTION_HOST_ID, currentSession, command)
        if (applied.session) {
          currentSession = applied.session
        }
        return applied.value
      }
    })
    await queueRefuse([
      {
        worktreeId: W1,
        change: {
          open: {
            sessionId: CHAT_WORKER_2,
            agent: 'codex',
            tabId: `agent-session:${CHAT_WORKER_2}`,
            sourceAnchor: makeAnchor(
              () =>
                parentLive
                  ? {
                      kind: 'agent-session',
                      entityId: CHAT_PARENT_SESSION,
                      tabId: `agent-session:${CHAT_PARENT_SESSION}`
                    }
                  : null,
              {
                initialParent: {
                  kind: 'agent-session',
                  entityId: CHAT_PARENT_SESSION,
                  tabId: `agent-session:${CHAT_PARENT_SESSION}`
                }
              }
            ),
            onOutcome: (o) => staleOutcomes.push(o)
          }
        }
      }
    ])
    expect(staleOutcomes).toEqual([
      { ok: false, code: 'source_parent_unavailable', reason: 'parent_not_live' }
    ])
    expect(currentSession.unifiedTabs?.[W1]?.some((t) => t.entityId === CHAT_WORKER_2)).toBe(false)
  })

  it('enforces anchored placement & refusal in Chat batch nextCommand, blocks besideRoot for anchored steps, and keeps ordinary Chat default placement', () => {
    const session = shuffledThreeGroupSession()
    const loadedWs = loadWorkspaceLayoutWithoutReport(
      LOCAL_EXECUTION_HOST_ID,
      session,
      nameBasedLoadContext()
    ).layout.workspaces[W1]!
    const ownerVisibility = layoutGroupsVisibility(loadedWs, new Set([G_ACTIVE]))
    const visibilityCalls: string[] = []
    const outcomes: Record<string, unknown> = {}
    const validAnchor = makeAnchor({
      kind: 'terminal',
      leafId: LEAF_PARENT,
      ptyId: PTY_PARENT,
      tabId: 'tab-parent-term'
    })
    const staleAnchor = makeAnchor({
      kind: 'terminal',
      leafId: LEAF_PARENT,
      ptyId: 'pty-gone',
      tabId: 'tab-parent-term'
    })
    const changes: QueuedChatTabChange[] = [
      {
        worktreeId: W1,
        change: {
          open: {
            sessionId: CHAT_WORKER_1,
            agent: 'codex',
            tabId: `agent-session:${CHAT_WORKER_1}`,
            sourceAnchor: validAnchor,
            onOutcome: (o) => {
              outcomes.w1 = o
            }
          }
        }
      },
      {
        worktreeId: W1,
        change: {
          open: {
            sessionId: CHAT_WORKER_2,
            agent: 'codex',
            tabId: `agent-session:${CHAT_WORKER_2}`,
            sourceAnchor: validAnchor,
            onOutcome: (o) => {
              outcomes.w2 = o
            }
          }
        }
      },
      {
        worktreeId: W1,
        change: {
          open: {
            sessionId: CHAT_WORKER_3,
            agent: 'codex',
            tabId: `agent-session:${CHAT_WORKER_3}`,
            sourceAnchor: staleAnchor,
            onOutcome: (o) => {
              outcomes.w3 = o
            }
          }
        }
      },
      {
        worktreeId: W1,
        change: {
          open: {
            sessionId: CHAT_ORDINARY,
            agent: 'codex',
            tabId: `agent-session:${CHAT_ORDINARY}`,
            onOutcome: (o) => {
              outcomes.ordinary = o
            }
          }
        }
      }
    ]
    const batches = buildPartitionChatTabBatches(changes, {
      hostIdsForTab: () => [LOCAL_EXECUTION_HOST_ID],
      tryHostIdForWorktree: () => LOCAL_EXECUTION_HOST_ID,
      ownerPlacementVisibilityFor: (cmd) => {
        visibilityCalls.push(cmd.type === 'openAgentSessionTab' ? cmd.sessionId : cmd.type)
        return ownerVisibility
      }
    })
    expect(batches).toHaveLength(1)
    // Initial slice IDs include parent tab and parent leaf for anchored steps.
    expect(batches[0]!.steps[0]!.initialIds.leafIds).toContain(LEAF_PARENT)
    expect(batches[0]!.steps[0]!.initialIds.tabIds).toContain('tab-parent-term')

    const result = applyChatTabBatchToSession(LOCAL_EXECUTION_HOST_ID, session, batches[0]!.steps)
    expect(outcomes.w1).toEqual({
      ok: true,
      committed: true,
      tabId: `agent-session:${CHAT_WORKER_1}`,
      groupId: G_PARENT,
      afterTabId: 'tab-parent-term'
    })
    expect(outcomes.w2).toEqual({
      ok: true,
      committed: true,
      tabId: `agent-session:${CHAT_WORKER_2}`,
      groupId: G_PARENT,
      afterTabId: 'tab-parent-term'
    })
    expect(outcomes.w3).toEqual({
      ok: false,
      code: 'source_parent_unavailable',
      reason: 'binding_changed'
    })
    expect(outcomes.ordinary).toEqual({
      ok: true,
      committed: true,
      tabId: `agent-session:${CHAT_ORDINARY}`,
      groupId: G_ACTIVE
    })
    // ownerPlacementVisibilityFor was NEVER invoked for anchored worker steps, only for ordinary chat.
    expect(visibilityCalls).toEqual([CHAT_ORDINARY])
    const committed = result.session!
    // Zero group splits (still 3 groups, no besideRoot branch).
    expect(committed.tabGroups?.[W1]).toHaveLength(3)
    expect(committed.tabGroups?.[W1]?.find((g) => g.id === G_PARENT)?.tabOrder).toEqual([
      'tab-before',
      'tab-parent-term',
      `agent-session:${CHAT_WORKER_2}`,
      `agent-session:${CHAT_WORKER_1}`,
      `agent-session:${CHAT_PARENT_SESSION}`,
      'tab-after'
    ])
    expect(committed.tabGroups?.[W1]?.find((g) => g.id === G_ACTIVE)?.tabOrder).toEqual([
      'tab-active',
      `agent-session:${CHAT_ORDINARY}`
    ])
    expect(committed.unifiedTabs?.[W1]?.some((t) => t.entityId === CHAT_WORKER_3)).toBe(false)

    // Even with an owner-empty visibility (which would trigger besideRoot for ungrouped opens),
    // an anchored stale worker MUST refuse with 0 group splits and never invoke besideRoot.
    const emptyVisCalls: string[] = []
    const staleOnlyBatches = buildPartitionChatTabBatches(
      [
        {
          worktreeId: W1,
          change: {
            open: {
              sessionId: CHAT_WORKER_3,
              agent: 'codex',
              tabId: `agent-session:${CHAT_WORKER_3}`,
              sourceAnchor: staleAnchor
            }
          }
        }
      ],
      {
        hostIdsForTab: () => [LOCAL_EXECUTION_HOST_ID],
        tryHostIdForWorktree: () => LOCAL_EXECUTION_HOST_ID,
        ownerPlacementVisibilityFor: (cmd) => {
          emptyVisCalls.push(cmd.type)
          return { tab: () => false, group: () => false }
        }
      }
    )
    const staleOnly = applyChatTabBatchToSession(
      LOCAL_EXECUTION_HOST_ID,
      session,
      staleOnlyBatches[0]!.steps
    )
    expect(emptyVisCalls).toEqual([])
    expect(staleOnly.session).toBeNull()
  })

  it('enforces partition/list display matching across local, ssh, and team:homes', () => {
    const sshHost = 'ssh:remote-1' as ExecutionHostId
    const sshSession = shuffledThreeGroupSession({ worktreeId: W1 })
    const sshLayout = loadWorkspaceLayoutWithoutReport(sshHost, sshSession, nameBasedLoadContext())
      .layout.workspaces[W1]
    expect(
      resolveAnchoredSourceGroup(
        sshHost,
        W1,
        sshLayout,
        makeAnchor(
          { kind: 'terminal', leafId: LEAF_PARENT, ptyId: PTY_PARENT, tabId: 'tab-parent-term' },
          { partition: sshHost, list: W1 }
        )
      )
    ).toEqual({ ok: true, groupId: G_PARENT, afterTabId: 'tab-parent-term' })
    expect(
      resolveAnchoredSourceGroup(
        LOCAL_EXECUTION_HOST_ID,
        W1,
        sshLayout,
        makeAnchor(
          { kind: 'terminal', leafId: LEAF_PARENT, ptyId: PTY_PARENT },
          { partition: sshHost, list: W1 }
        )
      )
    ).toEqual({ ok: false, reason: 'partition_mismatch' })

    const homeSession = shuffledThreeGroupSession({ worktreeId: PERSON_W1 })
    const homeLayout = loadWorkspaceLayoutWithoutReport(
      TEAMMATE_HOMES_SESSION_PARTITION,
      homeSession,
      nameBasedLoadContext()
    ).layout.workspaces[PERSON_W1]
    expect(
      resolveAnchoredSourceGroup(
        TEAMMATE_HOMES_SESSION_PARTITION,
        PERSON_W1,
        homeLayout,
        makeAnchor(
          { kind: 'agent-session', entityId: CHAT_PARENT_SESSION },
          { partition: TEAMMATE_HOMES_SESSION_PARTITION, list: PERSON_W1 }
        )
      )
    ).toEqual({ ok: true, groupId: G_PARENT, afterTabId: `agent-session:${CHAT_PARENT_SESSION}` })
    // Verify round-trip save preserves untouched groups cleanly.
    const committedHome = applyCommandToSession(TEAMMATE_HOMES_SESSION_PARTITION, homeSession, {
      type: 'openAgentSessionTab',
      workspace: PERSON_W1,
      sessionId: CHAT_WORKER_1,
      agent: 'codex',
      tabId: `agent-session:${CHAT_WORKER_1}`,
      groupId: G_PARENT,
      afterTabId: `agent-session:${CHAT_PARENT_SESSION}`
    })
    expect(committedHome.value.ok).toBe(true)
    expect(
      committedHome.session?.tabGroups?.[PERSON_W1]?.find((g) => g.id === G_PARENT)?.tabOrder
    ).toContain(`agent-session:${CHAT_WORKER_1}`)
  })
})
