import { ok } from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  formatOrcaSessionAddress,
  isOrcaSessionId
} from '../../../../../../../../shared/agent-session/identity/orca-session-address'
import { resolveProjectExecutionRuntime } from '../../../../../../../../shared/execution-host/project-execution-runtime'
import { folderWorkspaceKey } from '../../../../../../../../shared/workspace/identity/workspace-scope'
import { structuredAgentSessionTabId } from '../../../../../../../../shared/agent-session/view/structured-agent-session-projection'
import {
  agentSessionRowId,
  structuredAgentSessionHostTabId
} from '../../../../../../../../shared/agent-session/view/structured-agent-session-host-tab-id'
import { OrchestrationError } from '../../../../../../orchestration/orchestration-error'
import type { OrchestrationSessionCaller } from '../../../../../../orchestration/addressing/orchestration-caller-identity'
import {
  structuredWorkerIdentities,
  structuredWorkerProcessIncarnation
} from '../../../../../../orchestration/terminal-authority/structured-sessions/structured-worker-identity'
import { structuredMailboxCustody } from '../../../../../../orchestration/mailbox/routing/structured-session-mail-target'
import { root } from '../../../../../../agent-session/lifecycle/structured-agent-session-tab-authority.test-support'
import { closeCapturedStructuredSession } from '../../../../../../agent-session/lifecycle/structured-session-captured-close'
import { closeStructuredAgentSessionChild } from '../../../../../../agent-session/lifecycle/structured-agent-session-close'
import { isPendingAnchoredChatPublication } from '../../../../../../session-tabs/chat/pending-anchored-chat-publication'
import { newReopenedChatTabId } from '../../../../../../session-tabs/chat/agent-session-tab-identity'
import { chatTabCommandsSettled } from '../../../../../../terminal/layout/session-layout-apply.test-fixture'
import { startBotSession } from '../../../../../../../bots/bot-chat-session'
import { showBotSessionTab } from '../../../../../../../bots/bot-session-tab-show'
import { makeTestBot } from '../../../../../../../bots/bot.test-fixture'
import {
  openTerminal,
  startTerminalsOnTheHost
} from '../../../../../../../bots/team-share/teammate-terminals.test-support'
import {
  rig,
  settleTeammateRig,
  stubUserData
} from '../../../../../../../bots/team-share/teammate-tabs.test-support'
import { sessionCreator } from '../../../../../../../bots/team-share/home-worker-start.test-support'
import { dispatchStarterOf } from '../../../../../../../bots/team-share/dispatch-starter'
import type { DispatchCreator } from '../../../../../../orchestration/db/dispatch-depth'
import { inspectWorkerTerminal } from '../../observation/worker-observation'
import { stopSingleWorker } from '../../stop/single-worker-stop'
import { startLocalWorker } from '../local-worker-start'
import { createStructuredWorkerSession } from '../../../structured-workers/orchestration-structured-worker-session'
import { resolveWorkerSourceAnchor } from './worker-source-anchor'
import { workerSurfaceFactory } from './worker-surface-factory'
import { baseParams } from './worker-source-group-r1.test-fixture'

afterEach(async () => {
  vi.restoreAllMocks()
  await settleTeammateRig()
})

const tabIdOfTerminal = (tab: { id: string }) => tab.id.split('::')[0]!
const leafIdOfTerminal = (tab: { id: string }) => tab.id.split('::')[1]!

type Rig = Awaited<ReturnType<typeof rig>>

async function applyOk(r: Rig, cmd: Parameters<Rig['runtime']['applyLayoutCommand']>[0]) {
  const res = await r.runtime.applyLayoutCommand(cmd)
  expect(res.ok).toBe(true)
  return res
}

const savedGroupOrder = (r: Rig, groupId: string) =>
  r.runtime
    .getWorkspaceSessionForWorktree(r.workspace)
    ?.tabGroups?.[r.workspace]?.find((g) => g.id === groupId)?.tabOrder

const mobileGroupOrder = (r: Rig, groupId: string) =>
  r.runtime.mobileSessionTabsByWorktree.get(r.workspace)?.tabGroups?.find((g) => g.id === groupId)
    ?.tabOrder

function createAnchoredWorker(
  r: Rig,
  parentChat: string,
  sourceAnchor: NonNullable<Parameters<typeof createStructuredWorkerSession>[0]['sourceAnchor']>
) {
  const d = startWorkerDispatch(r, sessionCreator(parentChat))
  return createStructuredWorkerSession({
    runtime: r.runtime,
    db: r.runtime.getOrchestrationDb(),
    effects: [],
    worktreeId: r.workspace,
    agent: 'codex',
    dispatchId: d.id,
    person: 'owner',
    sourceAnchor
  })
}

function makeSessionCaller(sessionId: string, workspaceId: string): OrchestrationSessionCaller {
  if (!isOrcaSessionId(sessionId)) {
    throw new Error(`expected valid orca session id: ${sessionId}`)
  }
  return Object.freeze({
    address: formatOrcaSessionAddress(sessionId),
    terminalHandle: null,
    paneKey: null,
    orcaSessionId: sessionId,
    sessionId,
    workspaceId
  })
}

const resolveAnchor = (
  r: Rig,
  overrides: Partial<Parameters<typeof resolveWorkerSourceAnchor>[0]>
) =>
  resolveWorkerSourceAnchor({
    runtime: r.runtime,
    db: r.runtime.getOrchestrationDb(),
    params: baseParams(),
    requestedWorktree: 'current',
    createsWorktree: false,
    worktreeId: r.workspace,
    person: 'owner',
    coordinator: null,
    callerSession: undefined,
    orchestrationCompatibilityEvidence: undefined,
    ...overrides
  })

async function closeBotTabCaptured(r: Rig, sessionId: string) {
  const captured = r.runtime.captureStructuredAgentSessionPresentation(sessionId)
  await closeCapturedStructuredSession(
    r.host,
    sessionId,
    'user-close',
    { tableId: r.host.getSessionTabId(sessionId), presentation: captured },
    r.runtime
  )
  await chatTabCommandsSettled()
}

function makeSurfaceFactory(
  r: Rig,
  caller: OrchestrationSessionCaller | null,
  opts: {
    worktree?: string
    from?: string
    creator?: DispatchCreator
    evidence?: Parameters<typeof resolveWorkerSourceAnchor>[0]['orchestrationCompatibilityEvidence']
  } = {}
) {
  const dispatch = startWorkerDispatch(r, opts.creator ?? sessionCreator(caller!.sessionId))
  return workerSurfaceFactory(
    {
      runtime: r.runtime,
      db: r.runtime.getOrchestrationDb(),
      dispatchId: dispatch.id,
      taskId: dispatch.task_id,
      params: baseParams({
        from: opts.from ?? caller!.address,
        ...(opts.worktree ? { worktree: opts.worktree } : {})
      }),
      requestedWorktree: opts.worktree ?? 'current',
      createsWorktree: false,
      coordinator: caller,
      callerSession: caller ?? undefined,
      orchestrationCompatibilityEvidence: opts.evidence,
      launch: {},
      effects: []
    },
    'codex',
    () => {},
    () => {},
    undefined,
    undefined
  )
}

function startWorkerDispatch(r: Rig, creator: DispatchCreator) {
  stubUserData()
  const db = r.runtime.getOrchestrationDb()
  const starter =
    creator.starter ?? dispatchStarterOf(r.runtime, r.runtime.bots.list(), creator, undefined)
  return db.createStartingWorkerDispatch({
    creator: { ...creator, starter },
    maxDepth: 4,
    taskSpec: `wp7-r1-${randomUUID()}`,
    taskRunId: 'run_legacy_local',
    startOptions: { worktree: `id:${r.workspace}`, agent: 'codex' },
    runtimeEpoch: r.runtime.getRuntimeId()
  }).dispatch
}

async function setupShuffledThreeGroups() {
  const r = await rig()
  r.runtime.getOrchestrationDb().onClose(() => r.runtime['stopQuestionReconciler']?.())
  startTerminalsOnTheHost(r)
  await openTerminal(r, 'owner-desk')
  const tActive = await openTerminal(r, 'owner-desk')
  const tParent = await openTerminal(r, 'owner-desk')
  const activeChat = await r.create('owner-desk')
  const parentChat = await r.create('owner-desk')
  await chatTabCommandsSettled()

  const session0 = r.runtime.getWorkspaceSessionForWorktree(r.workspace)!
  const gFirstId = session0.tabGroups![r.workspace]![0]!.id
  const chatTabIdOf = (id: string) =>
    session0.unifiedTabs![r.workspace]!.find(
      (t) => t.contentType === 'agent-session' && t.entityId === id
    )!.id
  const activeChatTabId = chatTabIdOf(activeChat)
  const parentChatTabId = chatTabIdOf(parentChat)

  const splitWithChat = async (tabId: string, besideGroupId: string, chatTabId: string) => {
    const split = await applyOk(r, {
      type: 'splitGroup',
      workspace: r.workspace,
      tabId,
      besideGroupId,
      direction: 'right'
    })
    const groupId = split.ok ? split.result.groupId! : ''
    await applyOk(r, {
      type: 'moveTab',
      workspace: r.workspace,
      tabId: chatTabId,
      toGroupId: groupId,
      index: 1
    })
    return groupId
  }
  const gActiveId = await splitWithChat(tabIdOfTerminal(tActive), gFirstId, activeChatTabId)
  const gParentId = await splitWithChat(tabIdOfTerminal(tParent), gActiveId, parentChatTabId)

  const session1 = r.runtime.getWorkspaceSessionForWorktree(r.workspace)!
  r.runtime.setWorkspaceSessionForWorktree(r.workspace, {
    ...session1,
    activeGroupIdByWorktree: { ...session1.activeGroupIdByWorktree, [r.workspace]: gActiveId },
    activeTabIdByWorktree: { ...session1.activeTabIdByWorktree, [r.workspace]: activeChatTabId },
    tabGroups: {
      ...session1.tabGroups,
      [r.workspace]: session1.tabGroups![r.workspace]!.map((group) =>
        group.id === gActiveId ? { ...group, activeTabId: activeChatTabId } : group
      )
    }
  })
  const parentPty = r.runtime['ptysById'].get(tParent.ptyId)!
  ;(parentPty as { incarnationId: string | null }).incarnationId = `inc-${randomUUID()}`
  return { r, gFirstId, gActiveId, gParentId, tParent, activeChat, parentChat, parentChatTabId }
}

describe('WP7 r1 independent-review counterexamples', () => {
  it('1. isolates concurrent passive restore from in-flight anchored worker creation, refuses pre-existing wrong-group rows, and preserves post-commit moves', async () => {
    const { r, gFirstId, gActiveId, gParentId, parentChat, parentChatTabId } =
      await setupShuffledThreeGroups()
    const parentCaller = makeSessionCaller(parentChat, r.workspace)
    const anchorRes = resolveAnchor(r, {
      params: baseParams({ from: parentCaller.address }),
      coordinator: parentCaller,
      callerSession: parentCaller
    })
    expect(anchorRes.kind).toBe('anchored')
    const anchor = anchorRes.kind === 'anchored' ? anchorRes.anchor : undefined!
    const runtimeInternals = r.runtime as unknown as {
      passiveStructuredSessionTabChangeEligible(change: {
        open: { sessionId: string; agent: 'codex'; tabId: string }
      }): boolean
      restoreStructuredAgentSessionTabsOnce(): Promise<void>
      saveWindowlessAgentSessionTab(
        worktreeId: string,
        chat: { sessionId: string; agent: 'codex'; tabId: string; activate?: boolean }
      ): Promise<boolean>
    }

    // (1a) Concurrent first-restore + direct visible projection between founding.commit and publishTab.
    const origPublish = r.runtime.publishStructuredAgentSessionTab.bind(r.runtime)
    let raceSessionId = ''
    const raceSpy = vi
      .spyOn(r.runtime, 'publishStructuredAgentSessionTab')
      .mockImplementationOnce(async (input) => {
        raceSessionId = input.sessionId
        // Simulate concurrent first session.tabs.list restore while founding already marked sessionId visible.
        expect(r.host.isSessionTabVisible(input.sessionId)).toBe(true)
        expect(isPendingAnchoredChatPublication(r.runtime, input.sessionId)).toBe(true)
        // Already-queued passive restore open for this session must also be ineligible while in-flight.
        expect(
          runtimeInternals.passiveStructuredSessionTabChangeEligible({
            open: {
              sessionId: input.sessionId,
              agent: 'codex',
              tabId: structuredAgentSessionTabId(input.sessionId)
            }
          })
        ).toBe(false)
        await runtimeInternals.restoreStructuredAgentSessionTabsOnce()
        r.runtime.projectVisibleStructuredAgentSessionTabs([input.sessionId])
        // Passive restore must NOT have opened the in-flight worker in G_active (A) or anywhere else.
        const midSession = r.runtime.getWorkspaceSessionForWorktree(r.workspace)!
        expect(
          midSession.unifiedTabs?.[r.workspace]?.some((t) => t.entityId === input.sessionId)
        ).toBe(false)
        expect(
          r.runtime.mobileSessionTabsByWorktree
            .get(r.workspace)
            ?.tabs.some((t) => t.type === 'agent-session' && t.sessionId === input.sessionId)
        ).toBe(false)
        await origPublish(input)
      })
    const createdRace = await createAnchoredWorker(r, parentChat, anchor)
    raceSpy.mockRestore()
    expect(isPendingAnchoredChatPublication(r.runtime, raceSessionId)).toBe(false)
    const raceTabId = structuredAgentSessionTabId(createdRace.identity.sessionId)
    expect(savedGroupOrder(r, gParentId)).toContain(raceTabId)
    expect(savedGroupOrder(r, gActiveId)).not.toContain(raceTabId)
    await closeStructuredAgentSessionChild(createdRace.identity.sessionId, { runtime: r.runtime })

    // (1b) Adversarial pre-existing unanchored row in G_active (A): must REFUSE, never self-certify or return ready.
    let conflictSessionId = ''
    const conflictSpy = vi
      .spyOn(r.runtime, 'publishStructuredAgentSessionTab')
      .mockImplementationOnce(async (input) => {
        conflictSessionId = input.sessionId
        // Force an unanchored row into G_active (the saved active group) before anchored publish runs.
        await runtimeInternals.saveWindowlessAgentSessionTab(r.workspace, {
          sessionId: input.sessionId,
          agent: 'codex',
          tabId: structuredAgentSessionTabId(input.sessionId),
          activate: false
        })
        expect(savedGroupOrder(r, gActiveId)).toContain(
          structuredAgentSessionTabId(input.sessionId)
        )
        await origPublish(input)
      })
    await expect(createAnchoredWorker(r, parentChat, anchor)).rejects.toMatchObject({
      code: 'worker_tab_publish_refused'
    })
    conflictSpy.mockRestore()
    expect(isPendingAnchoredChatPublication(r.runtime, conflictSessionId)).toBe(false)

    // (1c) Post-commit legitimate user move before projection throws: reconciliation confirms THIS commit and never moves it back.
    const movedSpy = vi
      .spyOn(r.runtime, 'projectStructuredAgentSessionTab')
      .mockImplementationOnce((input) => {
        // Tab already committed anchored into G_parent; move it legitimately to G_first before failing projection once.
        const saved = r.runtime.getWorkspaceSessionForWorktree(r.workspace)!
        const committedTabId = saved.unifiedTabs![r.workspace]!.find(
          (t) => t.contentType === 'agent-session' && t.entityId === input.sessionId
        )!.id
        expect(savedGroupOrder(r, gParentId)).toContain(committedTabId)
        // Move tab to G_first synchronously in saved session before throwing a transient projection error.
        const nextGroups = saved.tabGroups![r.workspace]!.map((g) =>
          g.id === gParentId
            ? { ...g, tabOrder: g.tabOrder.filter((id) => id !== committedTabId) }
            : g.id === gFirstId
              ? { ...g, tabOrder: [...g.tabOrder, committedTabId] }
              : g
        )
        r.runtime.setWorkspaceSessionForWorktree(r.workspace, {
          ...saved,
          tabGroups: { ...saved.tabGroups, [r.workspace]: nextGroups }
        })
        throw new Error('transient_projection_failure_after_commit')
      })
    const createdMoved = await createAnchoredWorker(r, parentChat, anchor)
    movedSpy.mockRestore()
    const movedTabId = structuredAgentSessionTabId(createdMoved.identity.sessionId)
    expect(savedGroupOrder(r, gFirstId)).toContain(movedTabId)
    expect(savedGroupOrder(r, gParentId)).not.toContain(movedTabId)
    expect(parentChatTabId).toBeTruthy()
    await closeStructuredAgentSessionChild(createdMoved.identity.sessionId, { runtime: r.runtime })
  })

  it('2. preserves active Chat C, reopened chat, pinned partition, split leaf layout, unselected state, and ordinary terminal selection in final mobile projection', async () => {
    const { r, gActiveId, gParentId, tParent, activeChat, parentChat } =
      await setupShuffledThreeGroups()
    const activeChatRowId = structuredAgentSessionHostTabId(activeChat)
    const parentChatRowId = structuredAgentSessionHostTabId(parentChat)
    const tParentTabId = tabIdOfTerminal(tParent)
    const tParentLeafId = leafIdOfTerminal(tParent)
    // Add a second pinned tab in G_parent so pinned partition ordering [tParent, tPinned2] is verified.
    const tPinned2 = await openTerminal(r, 'owner-desk')
    const tPinned2TabId = tabIdOfTerminal(tPinned2)
    await applyOk(r, {
      type: 'moveTab',
      workspace: r.workspace,
      tabId: tPinned2TabId,
      toGroupId: gParentId,
      index: 1
    })
    await applyOk(r, {
      type: 'setTabProps',
      workspace: r.workspace,
      tabId: tParentTabId,
      isPinned: true
    })
    await applyOk(r, {
      type: 'setTabProps',
      workspace: r.workspace,
      tabId: tPinned2TabId,
      isPinned: true
    })
    const parentPty = r.runtime['ptysById'].get(tParent.ptyId)!
    const parentLaunchToken = `tok-pin-${randomUUID()}`
    parentPty.launchToken = parentLaunchToken
    const parentTermAuth = r.runtime.getOrchestrationDispatchAuthority(tParent.terminal)!

    // Seed live mobile snapshot where ordinary Chat C is selected in G_active (with multi-leaf split on tParent in G_parent).
    const splitLeaf2 = '99999999-9999-4999-8999-999999999902'
    const existingSnap = r.runtime.mobileSessionTabsByWorktree.get(r.workspace)!
    const splitParentLayout = {
      activeLeafId: tParentLeafId,
      expandedLeafId: null,
      ptyIdsByLeafId: { [tParentLeafId]: tParent.ptyId, [splitLeaf2]: 'pty-sibling-leaf' },
      root: {
        type: 'split' as const,
        direction: 'horizontal' as const,
        ratio: 0.5,
        first: { type: 'leaf' as const, leafId: tParentLeafId },
        second: { type: 'leaf' as const, leafId: splitLeaf2 }
      }
    }
    const seededTabs = [
      ...existingSnap.tabs.map((tab) =>
        tab.type === 'terminal' && tab.parentTabId === tParentTabId
          ? { ...tab, parentLayout: splitParentLayout, isActive: false }
          : { ...tab, isActive: tab.id === activeChatRowId }
      ),
      {
        type: 'terminal' as const,
        id: `${tParentTabId}::${splitLeaf2}`,
        parentTabId: tParentTabId,
        leafId: splitLeaf2,
        ptyId: 'pty-sibling-leaf',
        title: 'sibling',
        parentLayout: splitParentLayout,
        isActive: false
      }
    ]
    r.runtime.storeMobileSessionSnapshot(r.workspace, {
      ...existingSnap,
      snapshotVersion: existingSnap.snapshotVersion + 1,
      activeGroupId: gActiveId,
      activeTabId: activeChatRowId,
      activeTabType: 'agent-session',
      tabGroups: [
        { id: gActiveId, activeTabId: activeChatRowId, tabOrder: [activeChatRowId] },
        {
          id: gParentId,
          activeTabId: null,
          tabOrder: [tParentTabId, tPinned2TabId, parentChatRowId]
        }
      ],
      tabs: seededTabs
    })

    // (2a) Background Terminal Worker anchored to parentChat in G_parent MUST keep Chat C active in G_active AND place T right after parentChatRowId.
    const parentCaller = makeSessionCaller(parentChat, r.workspace)
    const factory = makeSurfaceFactory(r, parentCaller)
    const launch = { worktreeId: r.workspace, agent: 'codex' } as const
    const workerTerm = await factory.createTerminalAgent(launch)
    const workerTermTabId = workerTerm.terminalCreation?.tabId
    ok(workerTermTabId, 'Expected a new worker terminal tab')
    const finalSnap = r.runtime.mobileSessionTabsByWorktree.get(r.workspace)!
    expect(finalSnap.activeGroupId).toBe(gActiveId)
    expect(finalSnap.activeTabId).toBe(activeChatRowId)
    expect(finalSnap.activeTabType).toBe('agent-session')
    expect(finalSnap.tabGroups?.find((g) => g.id === gActiveId)?.activeTabId).toBe(activeChatRowId)
    expect(finalSnap.tabs.find((t) => t.id === activeChatRowId)?.isActive).toBe(true)
    expect(
      finalSnap.tabs.find((t) => t.type === 'terminal' && t.parentTabId === workerTermTabId)
        ?.isActive
    ).toBe(false)
    const parentOrder = finalSnap.tabGroups?.find((g) => g.id === gParentId)?.tabOrder ?? []
    expect(parentOrder.indexOf(workerTermTabId)).toBe(parentOrder.indexOf(parentChatRowId) + 1)
    // Existing split leaf structure on tParent must remain intact.
    const splitRows = finalSnap.tabs.filter(
      (t) => t.type === 'terminal' && t.parentTabId === tParentTabId
    )
    expect(splitRows).toHaveLength(2)
    expect(splitRows[0]!.type === 'terminal' && splitRows[0]!.parentLayout?.root?.type).toBe(
      'split'
    )
    // Background Terminal Worker anchored to pinned tParent must land AFTER the pinned partition [tParent, tPinned2] in final mobile projection and still keep Chat C selected.
    const pinnedFactory = makeSurfaceFactory(r, null, {
      from: tParent.terminal,
      creator: { kind: 'terminal', handle: tParent.terminal },
      evidence: {
        terminalHandle: tParent.terminal,
        paneKey: parentTermAuth.paneKey!,
        launchToken: parentLaunchToken
      }
    })
    const pinnedWorker = await pinnedFactory.createTerminalAgent(launch)
    const pinnedWorkerTabId = pinnedWorker.terminalCreation?.tabId
    ok(pinnedWorkerTabId, 'Expected a new worker terminal tab beside the pinned parent')
    const afterPinnedSnap = r.runtime.mobileSessionTabsByWorktree.get(r.workspace)!
    expect(afterPinnedSnap.activeTabId).toBe(activeChatRowId)
    expect(mobileGroupOrder(r, gParentId)).toEqual([
      tParentTabId,
      tPinned2TabId,
      pinnedWorkerTabId,
      parentChatRowId,
      workerTermTabId
    ])

    // (2b) Reopened chat tab active + unselected state + ordinary focused terminal default selection.
    const reopenedId = newReopenedChatTabId()
    const reopenedSession = randomUUID()
    const savedForReopened = r.runtime.getWorkspaceSessionForWorktree(r.workspace)!
    r.runtime.setWorkspaceSessionForWorktree(r.workspace, {
      ...savedForReopened,
      unifiedTabs: {
        ...savedForReopened.unifiedTabs,
        [r.workspace]: [
          ...savedForReopened.unifiedTabs![r.workspace]!,
          {
            id: reopenedId,
            entityId: reopenedSession,
            groupId: gActiveId,
            contentType: 'agent-session',
            agentSessionAgent: 'codex',
            worktreeId: r.workspace,
            label: 'Reopened',
            customLabel: null,
            color: null,
            sortOrder: 99,
            createdAt: 1
          }
        ]
      },
      tabGroups: {
        ...savedForReopened.tabGroups,
        [r.workspace]: savedForReopened.tabGroups![r.workspace]!.map((g) =>
          g.id === gActiveId ? { ...g, tabOrder: [...g.tabOrder, reopenedId] } : g
        )
      }
    })
    r.runtime.storeMobileSessionSnapshot(r.workspace, {
      ...afterPinnedSnap,
      snapshotVersion: afterPinnedSnap.snapshotVersion + 1,
      activeGroupId: gActiveId,
      activeTabId: reopenedId,
      activeTabType: 'agent-session',
      tabGroups: (afterPinnedSnap.tabGroups ?? []).map((g) =>
        g.id === gActiveId
          ? { ...g, activeTabId: reopenedId, tabOrder: [...g.tabOrder, reopenedId] }
          : g
      ),
      tabs: [
        ...afterPinnedSnap.tabs.map((t) => ({ ...t, isActive: false })),
        {
          type: 'agent-session' as const,
          id: agentSessionRowId(reopenedSession, reopenedId),
          title: 'Reopened',
          sessionId: reopenedSession,
          agent: 'codex' as const,
          isActive: true
        }
      ]
    })
    const createTerminalWith = (presentation: 'background' | 'focused') =>
      r.runtime.createTerminal(`id:${r.workspace}`, { presentation, surfaceOwner: false })
    const bgTerm2 = await createTerminalWith('background')
    const afterReopened = r.runtime.mobileSessionTabsByWorktree.get(r.workspace)!
    expect(afterReopened.activeTabId).toBe(reopenedId)
    expect(afterReopened.tabGroups?.find((g) => g.id === gActiveId)?.activeTabId).toBe(reopenedId)
    expect(
      afterReopened.tabs.find((t) => t.type === 'terminal' && t.parentTabId === bgTerm2.tabId)
        ?.isActive
    ).toBe(false)

    // Unselected state remains unselected on background create.
    r.runtime.storeMobileSessionSnapshot(r.workspace, {
      ...afterReopened,
      snapshotVersion: afterReopened.snapshotVersion + 1,
      activeTabId: null,
      activeTabType: null,
      tabGroups: (afterReopened.tabGroups ?? []).map((g) => ({ ...g, activeTabId: null })),
      tabs: afterReopened.tabs.map((t) => ({ ...t, isActive: false }))
    })
    await createTerminalWith('background')
    const afterUnselected = r.runtime.mobileSessionTabsByWorktree.get(r.workspace)!
    expect(afterUnselected.activeTabId).toBeNull()
    expect(afterUnselected.tabs.every((t) => !t.isActive)).toBe(true)

    // Ordinary focused terminal create still selects the newly created terminal.
    const focusedTerm = await createTerminalWith('focused')
    const afterFocused = r.runtime.mobileSessionTabsByWorktree.get(r.workspace)!
    expect(afterFocused.activeTabType).toBe('terminal')
    expect(afterFocused.activeTabId).toContain(focusedTerm.tabId!)
  })

  it('3. routes unshared Bot background sessions via WorkspaceOwner while refusing closed tabbed chats and unknown identities', async () => {
    const r = await rig()
    r.runtime.getOrchestrationDb().onClose(() => r.runtime['stopQuestionReconciler']?.())
    startTerminalsOnTheHost(r)
    const soloFolder = r.profile.createFolderWorkspace({
      projectGroupId: r.groupId,
      folderPath: root,
      name: 'Solo Bot Home',
      connectionId: null
    })
    const soloBot = makeTestBot({
      id: 'bot-solo-unshared',
      name: 'Solo',
      folderWorkspaceId: soloFolder.id,
      shares: []
    })
    r.profile.saveBot(soloBot)
    const soloWs = folderWorkspaceKey(soloFolder.id)
    // Seed a saved tab in soloWs so WorkspaceOwner placement has a real workspace session.
    const baseTerm = await r.runtime.createTerminal(`id:${soloWs}`, { surfaceOwner: false })
    expect(baseTerm.tabId).toBeTruthy()

    // (3a) Unshared Bot background session via bot-chat-session.ts (no tab, host person === 'owner').
    const bgSessionId = await startBotSession(r.runtime, soloBot, {
      background: true,
      actsFor: { actsFor: [{ kind: 'owner' }] }
    })
    expect(r.runtime.chatTabPersonOf(bgSessionId)).toBe('owner')
    expect(r.host.deps.store.isSessionInBackground(bgSessionId)).toBe(true)
    expect(r.host.isSessionTabVisible(bgSessionId)).toBe(false)

    const bgCaller = makeSessionCaller(bgSessionId, soloWs)
    const soloAnchorOf = (caller: OrchestrationSessionCaller) =>
      resolveAnchor(r, {
        params: baseParams({ from: caller.address, worktree: `id:${soloWs}` }),
        requestedWorktree: `id:${soloWs}`,
        worktreeId: soloWs,
        coordinator: caller,
        callerSession: caller
      })
    expect(soloAnchorOf(bgCaller)).toEqual({ kind: 'none' })
    const startSolo = (caller: OrchestrationSessionCaller) =>
      makeSurfaceFactory(r, caller, { worktree: `id:${soloWs}` }).createTerminalAgent({
        worktreeId: soloWs,
        agent: 'codex'
      })
    const bgWorkerTerm = await startSolo(bgCaller)
    expect(bgWorkerTerm.terminalCreation?.tabId).toBeTruthy()

    // (3b) Once opened as a tab and then closed (keepRunning puts it into background), MUST refuse — never fall back to WorkspaceOwner.
    await showBotSessionTab(r.runtime, soloBot, bgSessionId)
    await chatTabCommandsSettled()
    expect(soloAnchorOf(bgCaller).kind).toBe('anchored')
    await closeBotTabCaptured(r, bgSessionId)
    expect(r.host.deps.store.isSessionInBackground(bgSessionId)).toBe(true)
    await expect(startSolo(bgCaller)).rejects.toMatchObject({ code: 'worker_parent_tab_missing' })

    // (3c) Bot's own Home Chat closed (keepRunning leaves it in background) MUST also refuse.
    const homeChatId = await startBotSession(r.runtime, soloBot, {
      actsFor: { actsFor: [{ kind: 'owner' }] }
    })
    await chatTabCommandsSettled()
    r.profile.saveBot({ ...soloBot, chatSessionId: homeChatId })
    await closeBotTabCaptured(r, homeChatId)
    const homeCaller = makeSessionCaller(homeChatId, soloWs)
    await expect(startSolo(homeCaller)).rejects.toMatchObject({ code: 'worker_parent_tab_missing' })

    // (3d) Unknown / missing session lineage in soloWs MUST refuse.
    const unknownCaller = makeSessionCaller(randomUUID(), soloWs)
    expect(soloAnchorOf(unknownCaller)).toMatchObject({
      kind: 'refused',
      error: { code: 'worker_parent_unverifiable' }
    })
  })

  it('4. settles post-create unknown structured worker as observable & controllable start_unknown without granting ready, send, or retry', async () => {
    const { r, parentChat } = await setupShuffledThreeGroups()
    const db = r.runtime.getOrchestrationDb()
    const parentCaller = makeSessionCaller(parentChat, r.workspace)
    const run = db.createRun({
      objective: 'wp7 r1 unknown settlement',
      coordinatorHandle: parentCaller.address,
      coordinatorPaneKey: null,
      coordinatorOrcaSessionId: parentCaller.orcaSessionId
    })
    const support = vi.spyOn(r.runtime, 'getStructuredAgentSessionCreateSupport')
    support.mockResolvedValue({ supported: true })
    const projectRuntime = resolveProjectExecutionRuntime({
      appPlatform: process.platform,
      projectId: r.groupId
    })
    vi.spyOn(r.runtime, 'detectProjectLaunchContext').mockResolvedValue({
      agents: ['codex'],
      workspaceKind: 'folder',
      executionContext: { kind: 'host', projectRuntime }
    })
    // Founding succeeds, then layout save throws a non-definite I/O error with NO saved tab row.
    const saveSpy = vi
      .spyOn(r.runtime, 'publishStructuredAgentSessionTab')
      .mockRejectedValueOnce(new Error('disk_io_error_during_tab_save'))

    const receipt = (await startLocalWorker({
      params: baseParams({ from: parentCaller.address, run: run.id }),
      runtime: r.runtime,
      db,
      bindRun: () => run,
      taskDeps: undefined,
      coordinator: parentCaller,
      callerSession: parentCaller,
      mode: {
        mode: 'structured',
        preferred: 'structured',
        reason: 'requested',
        detail: 'Explicitly requested structured chat mode.'
      },
      parentPermission: undefined,
      chatLineage: true
    })) as {
      state: string
      dispatchId: string
      taskId: string
      effects: { id?: string; sessionId?: string }[]
    }
    saveSpy.mockRestore()

    // Real failure settlement: outcome_unknown (NEVER ready), task blocked, dispatch pending, handle + custody bound.
    expect(receipt.state).toBe('outcome_unknown')
    const workerRow = db.getWorkerDispatch(receipt.dispatchId)!
    const dispatchRow = db.getDispatchContextById(receipt.dispatchId)!
    const taskRow = db.getTask(receipt.taskId)!
    expect(workerRow.state).toBe('start_unknown')
    expect(workerRow.agent_terminal_handle).toBeTruthy()
    const handle = workerRow.agent_terminal_handle!
    const sessionId = dispatchRow.assignee_orca_session_id!
    expect(dispatchRow.status).toBe('pending')
    expect(dispatchRow.assignee_handle).toBe(handle)
    expect(dispatchRow.process_incarnation).toBe(structuredWorkerProcessIncarnation(sessionId))
    expect(taskRow.status).toBe('blocked')
    expect(db.getWorkerTerminalResourceByOwner(receipt.dispatchId)?.ownership_state).toBe('owned')
    expect(r.host.deps.store.getRecord(sessionId)).not.toBeNull()

    // Exact observation via real inspectWorkerTerminal (used by workerShow/workerControl).
    const observation = await inspectWorkerTerminal(r.runtime, db, receipt.dispatchId)
    expect(observation.exact).toBe(true)
    expect(observation.status).not.toBe('unattached')
    expect(observation.status).not.toBe('missing')
    expect(observation.addressable).toBe(true)

    // Send custody MUST NOT allow sending into pending/start_unknown dispatch or direct handle.
    expect(structuredMailboxCustody(`dispatch:${receipt.dispatchId}`, db)).toBe('elsewhere')
    expect(structuredMailboxCustody(handle, db)).toBe('elsewhere')

    // Retry and duplicate start MUST remain refused.
    const retryStart = (retryOf?: string) =>
      db.createStartingWorkerDispatch({
        creator: { kind: 'session', orcaSessionId: parentCaller.orcaSessionId, starter: 'owner' },
        maxDepth: 4,
        taskId: receipt.taskId,
        ...(retryOf ? { retryOf } : {}),
        startOptions: {},
        runtimeEpoch: r.runtime.getRuntimeId()
      })
    expect(() => retryStart(receipt.dispatchId)).toThrow(OrchestrationError)
    expect(() => retryStart()).toThrow(OrchestrationError)

    // Controlled disposal via real stopSingleWorker stops this exact session cleanly.
    const stopped = await stopSingleWorker(r.runtime, receipt.dispatchId, undefined)
    expect(stopped.state).toBe('stopped')
    expect(structuredWorkerIdentities.get(handle)).toBeNull()
    expect(structuredWorkerIdentities.getBySessionId(sessionId)).toBeNull()
  })

  it('5. allows same-PTY handle remint only with verified Runtime/DB continuity and conservatively refuses unverifiable or replaced remints', async () => {
    const { r, gParentId, tParent } = await setupShuffledThreeGroups()
    const tParentLeafId = leafIdOfTerminal(tParent)
    const paneKey = `${tabIdOfTerminal(tParent)}:${tParentLeafId}`
    const liveHandle = r.runtime.getTerminalHandleForPaneKey(paneKey)!
    const liveAuth = r.runtime.getOrchestrationDispatchAuthority(liveHandle)!
    expect(liveAuth).not.toBeNull()

    // (5a) Agent PTY with launchToken: env evidence carries stale old handle while CLI reminted params.from to liveHandle.
    const launchToken = 'secret-remint-token-wp7'
    const launchTokenHash = createHash('sha256').update(launchToken).digest('hex')
    const staleOldHandle = 'term_stale_old_handle'
    const authSpy = vi
      .spyOn(r.runtime, 'getOrchestrationDispatchAuthority')
      .mockImplementation((h) => {
        if (h === staleOldHandle) {
          return null
        }
        return h === liveHandle ? { ...liveAuth, launchTokenHash } : null
      })
    const remintWith = (
      evidence: Parameters<
        typeof resolveWorkerSourceAnchor
      >[0]['orchestrationCompatibilityEvidence']
    ) =>
      resolveAnchor(r, {
        params: baseParams({ from: liveHandle }),
        orchestrationCompatibilityEvidence: evidence
      })
    const remintAgent = remintWith({ terminalHandle: staleOldHandle, paneKey, launchToken })
    expect(remintAgent.kind).toBe('anchored')
    if (remintAgent.kind === 'anchored') {
      const liveParent = remintAgent.anchor.resolveLiveParent()
      expect(liveParent).toMatchObject({
        kind: 'terminal',
        leafId: tParentLeafId,
        ptyId: liveAuth.ptyId
      })
      // Even if handle rotates again before commit for the exact same PTY + incarnation, resolveLiveParent still tracks it.
      const secondHandle = 'term_reminted_twice'
      authSpy.mockImplementation((h) =>
        h === secondHandle ? { ...liveAuth, terminalHandle: secondHandle, launchTokenHash } : null
      )
      const paneSpy = vi
        .spyOn(r.runtime, 'getTerminalHandleForPaneKey')
        .mockReturnValue(secondHandle)
      expect(remintAgent.anchor.resolveLiveParent()).toMatchObject({
        kind: 'terminal',
        leafId: tParentLeafId,
        ptyId: liveAuth.ptyId
      })
      // If incarnation changed on the same leaf before commit, resolveLiveParent returns null (refused).
      authSpy.mockImplementation((h) =>
        h === secondHandle
          ? {
              ...liveAuth,
              terminalHandle: secondHandle,
              processIncarnation: 'replaced:incarnation',
              launchTokenHash
            }
          : null
      )
      expect(remintAgent.anchor.resolveLiveParent()).toBeNull()
      paneSpy.mockRestore()
    }

    // Wrong launchToken on remint MUST refuse even when params.from = liveHandle.
    authSpy.mockImplementation((h) => (h === liveHandle ? { ...liveAuth, launchTokenHash } : null))
    expect(
      remintWith({ terminalHandle: staleOldHandle, paneKey, launchToken: 'wrong-token' })
    ).toMatchObject({
      kind: 'refused',
      error: { code: 'worker_parent_unverifiable' }
    })

    // (5b) Plain shell without launchToken: allowed ONLY when Runtime incarnation or DB custody proves continuity.
    authSpy.mockImplementation((h) =>
      h === liveHandle ? { ...liveAuth, launchTokenHash: null } : null
    )
    // Without Runtime/DB continuity proof -> conservatively REFUSE even when params.from = liveHandle.
    expect(remintWith({ terminalHandle: staleOldHandle, paneKey })).toMatchObject({
      kind: 'refused',
      error: { code: 'worker_parent_unverifiable' }
    })

    // With Runtime incarnation proof matching exact processIncarnation -> allowed!
    const incSpy = vi
      .spyOn(r.runtime, 'getTerminalProcessIncarnation')
      .mockImplementation((h) => (h === staleOldHandle ? liveAuth.processIncarnation : null))
    expect(remintWith({ terminalHandle: staleOldHandle, paneKey }).kind).toBe('anchored')

    // With DB custody proof (exact handle, paneKey, processIncarnation, hostScope) even when Runtime incarnation lookup misses -> allowed!
    const staleDbHandle = 'term_stale_db_custody'
    const dCustody = startWorkerDispatch(r, { kind: 'terminal', handle: staleDbHandle })
    r.runtime.getOrchestrationDb().recordCreatedWorkerTerminalCustody({
      dispatchId: dCustody.id,
      handle: staleDbHandle,
      paneKey,
      processIncarnation: liveAuth.processIncarnation!,
      worktreeId: r.workspace,
      hostScope: JSON.stringify(liveAuth.hostScope)
    })
    expect(remintWith({ terminalHandle: staleDbHandle, paneKey }).kind).toBe('anchored')

    // Mismatched host stamp (wsl vs local) MUST refuse even with matching incarnation.
    expect(
      remintWith({
        terminalHandle: staleOldHandle,
        paneKey,
        host: { kind: 'wsl', hostId: 'wsl:ubuntu', distro: 'Ubuntu' }
      })
    ).toMatchObject({ kind: 'refused', error: { code: 'worker_parent_unverifiable' } })
    expect(gParentId).toBeTruthy()
    incSpy.mockRestore()
    authSpy.mockRestore()
  })
})
