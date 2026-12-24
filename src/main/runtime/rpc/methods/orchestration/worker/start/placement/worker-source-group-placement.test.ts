import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { agentSessionLeaseFixture } from '../../../../../../../../shared/agent-session/lifecycle/records/agent-session-record.test-fixture'
import { TEAMMATE_HOMES_SESSION_PARTITION } from '../../../../../../../../shared/workspace-session/teammate-homes-session-partition'
import { isOrcaSessionId } from '../../../../../../../../shared/agent-session/identity/orca-session-address'
import { structuredAgentSessionTabId } from '../../../../../../../../shared/agent-session/view/structured-agent-session-projection'
import {
  peerCoordinatorCaller,
  type OrchestrationSessionCaller
} from '../../../../../../orchestration/addressing/orchestration-caller-identity'
import {
  mintStructuredWorkerHandle,
  mintStructuredWorkerPaneKey,
  structuredWorkerIdentities
} from '../../../../../../orchestration/terminal-authority/structured-sessions/structured-worker-identity'
import { OrchestrationError } from '../../../../../../orchestration/orchestration-error'
import { closeStructuredAgentSessionChild } from '../../../../../../agent-session/lifecycle/structured-agent-session-close'
import { ChatTabPublicationRefusedError } from '../../../../../../session-tabs/chat/chat-tab-publication-confirmation'
import { chatTabCommandsSettled } from '../../../../../../terminal/layout/session-layout-apply.test-fixture'
import {
  openTerminal,
  startTerminalsOnTheHost
} from '../../../../../../../bots/team-share/teammate-terminals.test-support'
import {
  O,
  rig,
  settleTeammateRig,
  stubUserData
} from '../../../../../../../bots/team-share/teammate-tabs.test-support'
import {
  sessionCreator,
  stampedDispatch
} from '../../../../../../../bots/team-share/home-worker-start.test-support'
import { dispatchStarterOf } from '../../../../../../../bots/team-share/dispatch-starter'
import type { DispatchCreator } from '../../../../../../orchestration/db/dispatch-depth'
import { workerSurfaceFactory } from './worker-surface-factory'
import { resolveWorkerSourceAnchor } from './worker-source-anchor'
import { tearDownFailedWorkerStart } from '../readiness/failed-worker-start-teardown'
import { createStructuredWorkerSession } from '../../../structured-workers/orchestration-structured-worker-session'
import type { WorkerEffect } from './worker-placement-topology'
import type { WorkerStartInput } from '../worker-start-input'

afterEach(async () => {
  vi.restoreAllMocks()
  await settleTeammateRig()
})

const baseParams = (overrides: Partial<WorkerStartInput> = {}): WorkerStartInput => ({
  from: 'term_coord',
  spec: 'wp7 controlled test task',
  agent: 'codex',
  worktree: 'current',
  ...overrides
})

const tabIdOfTerminal = (tab: { id: string }) => tab.id.split('::')[0]!

function startWorkerDispatch(r: Awaited<ReturnType<typeof rig>>, creator: DispatchCreator) {
  stubUserData()
  const db = r.runtime.getOrchestrationDb()
  const starter =
    creator.starter ?? dispatchStarterOf(r.runtime, r.runtime.bots.list(), creator, undefined)
  return db.createStartingWorkerDispatch({
    creator: { ...creator, starter },
    maxDepth: 4,
    taskSpec: `wp7-${randomUUID()}`,
    taskRunId: 'run_legacy_local',
    startOptions: { worktree: `id:${r.workspace}`, agent: 'codex' },
    runtimeEpoch: r.runtime.getRuntimeId()
  }).dispatch
}

/** Build a 3-group shuffled layout in r.workspace: G_first (t_first), G_active (t_active, saved active), G_parent (parentTerm, parentChat). */
async function setupThreeGroupWorkspace() {
  const r = await rig()
  let spawnCount = 0
  startTerminalsOnTheHost(r, () => {
    spawnCount += 1
  })
  const tFirst = await openTerminal(r, 'owner-desk')
  const tActive = await openTerminal(r, 'owner-desk')
  const tParent = await openTerminal(r, 'owner-desk')
  const parentChat = await r.create('owner-desk')
  await chatTabCommandsSettled()
  const tActiveTabId = tabIdOfTerminal(tActive)
  const tParentTabId = tabIdOfTerminal(tParent)

  // Split tActive into G_active and tParent into G_parent, then move parentChat into G_parent.
  const session0 = r.runtime.getWorkspaceSessionForWorktree(r.workspace)!
  const gFirstId = session0.tabGroups![r.workspace]![0]!.id
  const parentChatTabId = session0.unifiedTabs![r.workspace]!.find(
    (tab) => tab.contentType === 'agent-session' && tab.entityId === parentChat
  )!.id
  const splitActive = await r.runtime.applyLayoutCommand({
    type: 'splitGroup',
    workspace: r.workspace,
    tabId: tActiveTabId,
    besideGroupId: gFirstId,
    direction: 'right'
  })
  expect(splitActive, JSON.stringify(splitActive)).toMatchObject({ ok: true })
  const gActiveId = splitActive.ok ? splitActive.result.groupId! : ''
  const splitParent = await r.runtime.applyLayoutCommand({
    type: 'splitGroup',
    workspace: r.workspace,
    tabId: tParentTabId,
    besideGroupId: gActiveId,
    direction: 'right'
  })
  expect(splitParent, JSON.stringify(splitParent)).toMatchObject({ ok: true })
  const gParentId = splitParent.ok ? splitParent.result.groupId! : ''
  const moveChat = await r.runtime.applyLayoutCommand({
    type: 'moveTab',
    workspace: r.workspace,
    tabId: parentChatTabId,
    toGroupId: gParentId,
    index: 1
  })
  expect(moveChat, JSON.stringify(moveChat)).toMatchObject({ ok: true })

  // Set activeGroupId/activeTabId explicitly to G_active (distinct from G_first and G_parent).
  const savedAfter = r.runtime.getWorkspaceSessionForWorktree(r.workspace)!
  r.runtime.setWorkspaceSessionForWorktree(r.workspace, {
    ...savedAfter,
    activeGroupIdByWorktree: { ...savedAfter.activeGroupIdByWorktree, [r.workspace]: gActiveId },
    activeTabIdByWorktree: { ...savedAfter.activeTabIdByWorktree, [r.workspace]: tActiveTabId }
  })
  // Stamp a launchToken + incarnation on parentTerm so compatibility attestation succeeds realistically.
  const parentPty = r.runtime['ptysById'].get(tParent.ptyId)!
  const launchToken = `tok-${randomUUID()}`
  Object.assign(parentPty, {
    launchToken,
    incarnationId: `inc-${randomUUID()}`
  })
  const parentAuthority = r.runtime.getOrchestrationDispatchAuthority(tParent.terminal)!
  expect(parentAuthority?.ptyId).toBe(tParent.ptyId)
  expect(parentAuthority?.paneKey).toBeTruthy()

  return {
    r,
    getSpawnCount: () => spawnCount,
    gFirstId,
    gActiveId,
    gParentId,
    tFirst,
    tActive,
    tParent,
    tParentTabId,
    parentChat,
    parentChatTabId,
    parentEvidence: {
      terminalHandle: tParent.terminal,
      paneKey: parentAuthority.paneKey!,
      launchToken
    }
  }
}

describe('WP7 runtime worker source-group placement, background publication, and reconciliation', () => {
  it('covers 2x2 coordinator x worker matrix with shuffled G_first/G_active/G_parent, /clear current session, virtual pane, and background non-reveal', async () => {
    const env = await setupThreeGroupWorkspace()
    const {
      r,
      gActiveId,
      gParentId,
      tParent,
      tParentTabId,
      parentChat,
      parentChatTabId,
      parentEvidence
    } = env
    const revealSpy = vi.fn()
    vi.spyOn(r.runtime, 'windowNotifierFor').mockReturnValue({
      worktreesChanged: vi.fn(),
      reposChanged: vi.fn(),
      activateWorktree: vi.fn(),
      createTerminal: vi.fn(),
      splitTerminal: vi.fn(),
      renameTerminal: vi.fn(),
      focusTerminal: vi.fn(),
      closeTerminal: vi.fn(),
      terminalFitOverrideChanged: vi.fn(),
      terminalDriverChanged: vi.fn(),
      revealTerminalSession: revealSpy,
      rememberLaunchRecipe: vi.fn()
    })

    // 1. Attested Terminal Coordinator -> Terminal Worker
    const d1 = startWorkerDispatch(r, { kind: 'terminal', handle: tParent.terminal })
    const effects1: WorkerEffect[] = []
    let createdTerm1: { tabId?: string; surface?: string } | undefined
    const factory1 = workerSurfaceFactory(
      {
        runtime: r.runtime,
        db: r.runtime.getOrchestrationDb(),
        dispatchId: d1.id,
        taskId: d1.task_id,
        params: baseParams({ from: tParent.terminal }),
        requestedWorktree: 'current',
        createsWorktree: false,
        coordinator: {
          address: tParent.terminal,
          terminalHandle: tParent.terminal,
          paneKey: parentEvidence.paneKey,
          orcaSessionId: null
        },
        callerSession: undefined,
        orchestrationCompatibilityEvidence: parentEvidence,
        launch: {},
        effects: effects1
      },
      'codex',
      (t) => {
        createdTerm1 = t
      },
      () => {},
      undefined,
      undefined
    )
    await factory1.createTerminalAgent({ worktreeId: r.workspace, agent: 'codex' })
    expect(createdTerm1?.surface).toBe('background')
    expect(revealSpy).not.toHaveBeenCalled()
    const saved1 = r.runtime.getWorkspaceSessionForWorktree(r.workspace)!
    expect(saved1.tabGroups?.[r.workspace]).toHaveLength(3)
    expect(saved1.tabGroups?.[r.workspace]?.find((g) => g.id === gParentId)?.tabOrder).toEqual([
      tParentTabId,
      createdTerm1!.tabId!,
      parentChatTabId
    ])
    expect(saved1.activeGroupIdByWorktree?.[r.workspace]).toBe(gActiveId)
    const mobile1 = r.runtime.mobileSessionTabsByWorktree.get(r.workspace)!
    expect(mobile1.tabGroups?.find((g) => g.id === gParentId)?.tabOrder).toContain(
      createdTerm1!.tabId!
    )

    // 2. Attested Terminal Coordinator -> Structured Chat Worker
    const d2 = startWorkerDispatch(r, { kind: 'terminal', handle: tParent.terminal })
    const factory2 = workerSurfaceFactory(
      {
        runtime: r.runtime,
        db: r.runtime.getOrchestrationDb(),
        dispatchId: d2.id,
        taskId: d2.task_id,
        params: baseParams({ from: tParent.terminal }),
        requestedWorktree: 'current',
        createsWorktree: false,
        coordinator: null,
        callerSession: undefined,
        orchestrationCompatibilityEvidence: parentEvidence,
        launch: {},
        effects: []
      },
      'codex',
      () => {},
      () => {},
      undefined,
      undefined
    )
    const chatFromTerm = await factory2.createStructuredSession({
      worktreeId: r.workspace,
      agent: 'codex'
    })
    const saved2 = r.runtime.getWorkspaceSessionForWorktree(r.workspace)!
    expect(saved2.tabGroups?.[r.workspace]).toHaveLength(3)
    expect(saved2.tabGroups?.[r.workspace]?.find((g) => g.id === gParentId)?.tabOrder).toEqual([
      tParentTabId,
      structuredAgentSessionTabId(chatFromTerm.sessionId),
      createdTerm1!.tabId!,
      parentChatTabId
    ])
    expect(saved2.activeGroupIdByWorktree?.[r.workspace]).toBe(gActiveId)

    // 3 & 4. Verified Structured Session Caller (with /clear root !== current session, virtual structured-worker paneKey, and misleading --from) -> Terminal Worker AND Chat Worker
    const rootSessionId = O
    if (!isOrcaSessionId(parentChat) || !isOrcaSessionId(rootSessionId)) {
      throw new Error('expected valid orca session ids')
    }
    // Distinct root orcaSessionId + virtual paneKey must still resolve to current parentChat session tab in G_parent.
    const verifiedSessionCaller: OrchestrationSessionCaller = Object.freeze({
      address: `orca_session_id:${rootSessionId}`,
      terminalHandle: mintStructuredWorkerHandle(),
      paneKey: mintStructuredWorkerPaneKey(rootSessionId),
      orcaSessionId: rootSessionId,
      sessionId: parentChat,
      workspaceId: r.workspace
    })
    const d3 = startWorkerDispatch(r, sessionCreator(parentChat))
    let createdTermFromChat: { tabId?: string; surface?: string } | undefined
    const factory3 = workerSurfaceFactory(
      {
        runtime: r.runtime,
        db: r.runtime.getOrchestrationDb(),
        dispatchId: d3.id,
        taskId: d3.task_id,
        // Deliberately misleading --from pointing to a different group's terminal must be ignored.
        params: baseParams({ from: env.tFirst.terminal }),
        requestedWorktree: 'current',
        createsWorktree: false,
        coordinator: verifiedSessionCaller,
        callerSession: verifiedSessionCaller,
        orchestrationCompatibilityEvidence: undefined,
        launch: {},
        effects: []
      },
      'codex',
      (t) => {
        createdTermFromChat = t
      },
      () => {},
      undefined,
      undefined
    )
    await factory3.createTerminalAgent({ worktreeId: r.workspace, agent: 'codex' })
    const chatFromChat = await factory3.createStructuredSession({
      worktreeId: r.workspace,
      agent: 'codex'
    })
    const saved4 = r.runtime.getWorkspaceSessionForWorktree(r.workspace)!
    expect(saved4.tabGroups?.[r.workspace]).toHaveLength(3)
    expect(saved4.tabGroups?.[r.workspace]?.find((g) => g.id === gParentId)?.tabOrder).toEqual([
      tParentTabId,
      structuredAgentSessionTabId(chatFromTerm.sessionId),
      createdTerm1!.tabId!,
      parentChatTabId,
      structuredAgentSessionTabId(chatFromChat.sessionId),
      createdTermFromChat!.tabId!
    ])
    expect(saved4.activeGroupIdByWorktree?.[r.workspace]).toBe(gActiveId)
    expect(revealSpy).not.toHaveBeenCalled()
  })

  it('refuses closed parent, wrong incarnation, and forged evidence without spawning or downgrading to WorkspaceOwner; preserves legal exemptions', async () => {
    const env = await setupThreeGroupWorkspace()
    const { r, tParent, tParentTabId, parentEvidence, getSpawnCount } = env
    const beforeSpawns = getSpawnCount()

    // Forged launchToken on same-workspace terminal -> refused before spawn.
    const dForged = startWorkerDispatch(r, { kind: 'terminal', handle: tParent.terminal })
    const forgedFactory = workerSurfaceFactory(
      {
        runtime: r.runtime,
        db: r.runtime.getOrchestrationDb(),
        dispatchId: dForged.id,
        taskId: dForged.task_id,
        params: baseParams({ from: tParent.terminal }),
        requestedWorktree: 'current',
        createsWorktree: false,
        coordinator: null,
        callerSession: undefined,
        orchestrationCompatibilityEvidence: { ...parentEvidence, launchToken: 'wrong-token' },
        launch: {},
        effects: []
      },
      'codex',
      () => {},
      () => {},
      undefined,
      undefined
    )
    await expect(
      forgedFactory.createTerminalAgent({ worktreeId: r.workspace, agent: 'codex' })
    ).rejects.toMatchObject({ code: 'worker_parent_unverifiable' })
    expect(getSpawnCount()).toBe(beforeSpawns)

    // Close parent tab -> both Terminal Worker and Chat Worker refuse with zero side effects.
    const closed = await r.runtime.applyLayoutCommand({
      type: 'closeTabs',
      workspace: r.workspace,
      tabIds: [tParentTabId],
      force: true
    })
    expect(closed.ok).toBe(true)
    const sessionsBefore = r.host.deps.store.listConversations().length
    const dClosed = startWorkerDispatch(r, { kind: 'terminal', handle: tParent.terminal })
    const closedFactory = workerSurfaceFactory(
      {
        runtime: r.runtime,
        db: r.runtime.getOrchestrationDb(),
        dispatchId: dClosed.id,
        taskId: dClosed.task_id,
        params: baseParams({ from: tParent.terminal }),
        requestedWorktree: 'current',
        createsWorktree: false,
        coordinator: null,
        callerSession: undefined,
        orchestrationCompatibilityEvidence: parentEvidence,
        launch: {},
        effects: []
      },
      'codex',
      () => {},
      () => {},
      undefined,
      undefined
    )
    await expect(
      closedFactory.createTerminalAgent({ worktreeId: r.workspace, agent: 'codex' })
    ).rejects.toMatchObject({ code: 'worker_parent_unverifiable' })
    await expect(
      closedFactory.createStructuredSession({ worktreeId: r.workspace, agent: 'codex' })
    ).rejects.toMatchObject({ code: 'worker_parent_unverifiable' })
    expect(getSpawnCount()).toBe(beforeSpawns)
    expect(r.host.deps.store.listConversations().length).toBe(sessionsBefore)

    // Close live chat parent's tab -> verified callerSession stays live, resolveSourceGroup refuses missing_tab with zero side effects.
    const closedChat = await r.runtime.applyLayoutCommand({
      type: 'closeTabs',
      workspace: r.workspace,
      tabIds: [env.parentChatTabId],
      force: true
    })
    expect(closedChat.ok).toBe(true)
    if (!isOrcaSessionId(env.parentChat)) {
      throw new Error('expected valid orca session id')
    }
    const liveClosedChatCaller: OrchestrationSessionCaller = Object.freeze({
      address: `orca_session_id:${env.parentChat}`,
      terminalHandle: null,
      paneKey: null,
      orcaSessionId: env.parentChat,
      sessionId: env.parentChat,
      workspaceId: r.workspace
    })
    const dClosedChat = startWorkerDispatch(r, sessionCreator(env.parentChat))
    const closedChatFactory = workerSurfaceFactory(
      {
        runtime: r.runtime,
        db: r.runtime.getOrchestrationDb(),
        dispatchId: dClosedChat.id,
        taskId: dClosedChat.task_id,
        params: baseParams({ from: liveClosedChatCaller.address }),
        requestedWorktree: 'current',
        createsWorktree: false,
        coordinator: liveClosedChatCaller,
        callerSession: liveClosedChatCaller,
        orchestrationCompatibilityEvidence: undefined,
        launch: {},
        effects: []
      },
      'codex',
      () => {},
      () => {},
      undefined,
      undefined
    )
    await expect(
      closedChatFactory.createTerminalAgent({ worktreeId: r.workspace, agent: 'codex' })
    ).rejects.toMatchObject({ code: 'worker_parent_tab_missing' })
    await expect(
      closedChatFactory.createStructuredSession({ worktreeId: r.workspace, agent: 'codex' })
    ).rejects.toMatchObject({ code: 'worker_parent_tab_missing' })
    expect(getSpawnCount()).toBe(beforeSpawns)
    expect(r.host.deps.store.listConversations().length).toBe(sessionsBefore)

    // Preserved legal exemptions return kind: 'none' (peer, explicit reuse, new worktree, cross-workspace, no-desktop-source).
    const peer = peerCoordinatorCaller({
      conversation_id: 'conv_peer',
      run_id: 'run_peer',
      peer_fingerprint: 'fp_peer',
      home_run_id: 'run_home',
      home_label: 'Home',
      state: 'open',
      created_at: '2026-01-01T00:00:00.000Z'
    })
    expect(
      resolveWorkerSourceAnchor({
        runtime: r.runtime,
        db: r.runtime.getOrchestrationDb(),
        params: baseParams({ from: peer.address }),
        requestedWorktree: `id:${r.workspace}`,
        createsWorktree: false,
        worktreeId: r.workspace,
        person: 'owner',
        coordinator: peer,
        callerSession: peer,
        orchestrationCompatibilityEvidence: undefined
      })
    ).toEqual({ kind: 'none' })
    expect(
      resolveWorkerSourceAnchor({
        runtime: r.runtime,
        db: r.runtime.getOrchestrationDb(),
        params: baseParams({ terminal: 'term_reused' }),
        requestedWorktree: 'current',
        createsWorktree: false,
        worktreeId: r.workspace,
        person: 'owner',
        coordinator: null,
        callerSession: undefined,
        orchestrationCompatibilityEvidence: parentEvidence
      })
    ).toEqual({ kind: 'none' })
    expect(
      resolveWorkerSourceAnchor({
        runtime: r.runtime,
        db: r.runtime.getOrchestrationDb(),
        params: baseParams({ worktree: 'new-child' }),
        requestedWorktree: 'new-child',
        createsWorktree: true,
        worktreeId: r.workspace,
        person: 'owner',
        coordinator: null,
        callerSession: undefined,
        orchestrationCompatibilityEvidence: parentEvidence
      })
    ).toEqual({ kind: 'none' })
    expect(
      resolveWorkerSourceAnchor({
        runtime: r.runtime,
        db: r.runtime.getOrchestrationDb(),
        params: baseParams({ from: 'orchestrator', worktree: `id:${r.workspace}` }),
        requestedWorktree: `id:${r.workspace}`,
        createsWorktree: false,
        worktreeId: r.workspace,
        person: 'owner',
        coordinator: null,
        callerSession: undefined,
        orchestrationCompatibilityEvidence: undefined
      })
    ).toEqual({ kind: 'none' })
  })

  it('anchors teammate workers in team:homes partition and awaits save before projection', async () => {
    const r = await rig()
    stubUserData()
    const chatA = await r.create('mate-desk')
    const chatParent = await r.create('mate-desk')
    await chatTabCommandsSettled()
    const mateList = Object.keys(
      r.profile.getWorkspaceSession(TEAMMATE_HOMES_SESSION_PARTITION).unifiedTabs ?? {}
    ).find((key) => key.startsWith('person:'))!
    expect(mateList).toBeTruthy()
    const mateSession0 = r.runtime.getWorkspaceSessionForWorktree(mateList)!
    const gMateFirst = mateSession0.tabGroups![mateList]![0]!.id
    const mateParentTabId = mateSession0.unifiedTabs![mateList]!.find(
      (tab) => tab.contentType === 'agent-session' && tab.entityId === chatParent
    )!.id
    const splitMate = await r.runtime.applyLayoutCommand({
      type: 'splitGroup',
      workspace: mateList,
      tabId: mateParentTabId,
      besideGroupId: gMateFirst,
      direction: 'right'
    })
    expect(splitMate, JSON.stringify(splitMate)).toMatchObject({ ok: true })
    const gMateParent = splitMate.ok ? splitMate.result.groupId! : ''
    if (!isOrcaSessionId(chatParent)) {
      throw new Error('expected orca session id')
    }
    const mateCaller: OrchestrationSessionCaller = Object.freeze({
      address: `orca_session_id:${chatParent}`,
      terminalHandle: null,
      paneKey: null,
      orcaSessionId: chatParent,
      sessionId: chatParent,
      workspaceId: r.workspace
    })
    const dMate = startWorkerDispatch(r, sessionCreator(chatParent))
    const factory = workerSurfaceFactory(
      {
        runtime: r.runtime,
        db: r.runtime.getOrchestrationDb(),
        dispatchId: dMate.id,
        taskId: dMate.task_id,
        params: baseParams({ from: mateCaller.address }),
        requestedWorktree: 'current',
        createsWorktree: false,
        coordinator: mateCaller,
        callerSession: mateCaller,
        orchestrationCompatibilityEvidence: undefined,
        launch: {},
        effects: []
      },
      'codex',
      () => {},
      () => {},
      undefined,
      undefined
    )
    const mateWorker = await factory.createStructuredSession({
      worktreeId: r.workspace,
      agent: 'codex'
    })
    const mateSaved = r.profile.getWorkspaceSession(TEAMMATE_HOMES_SESSION_PARTITION)
    expect(mateSaved.tabGroups?.[mateList]?.find((g) => g.id === gMateParent)?.tabOrder).toEqual([
      mateParentTabId,
      structuredAgentSessionTabId(mateWorker.sessionId)
    ])
    expect(r.mine().chats).toContain(chatA)
    expect(r.mine().chats).toContain(mateWorker.sessionId)
    expect(await r.hostChats()).not.toContain(mateWorker.sessionId)
  })

  it('keeps custody when publication is refused after the session lease became live', async () => {
    const r = await rig()
    const db = r.runtime.getOrchestrationDb()
    const dispatch = startWorkerDispatch(r, { kind: 'system' })
    const effects: WorkerEffect[] = []
    let liveId: string | undefined
    let startingAtRefusal: boolean | undefined
    const store = r.host.deps.store
    const readRecord = store.getRecord.bind(store)
    const records = vi.spyOn(store, 'getRecord').mockImplementation((id) => {
      const record = readRecord(id)
      if (record && id === liveId) {
        const lease = agentSessionLeaseFixture({
          sessionId: id,
          runtimeFence: record.lease.runtimeFence
        })
        return { ...record, lease }
      }
      return record
    })
    vi.spyOn(r.runtime, 'publishStructuredAgentSessionTab').mockImplementationOnce(
      async (input) => {
        liveId = input.sessionId
        startingAtRefusal = r.host.reads.agentStarting(liveId)
        throw new ChatTabPublicationRefusedError('host_not_owned', {
          code: 'host_not_owned',
          definiteRefusal: true
        })
      }
    )
    await expect(
      createStructuredWorkerSession({
        runtime: r.runtime,
        db,
        effects,
        worktreeId: r.workspace,
        agent: 'codex',
        dispatchId: dispatch.id,
        person: 'owner'
      })
    ).rejects.toMatchObject({ code: 'operation_unknown' })
    records.mockRestore()
    if (!liveId) {
      throw new Error('Expected a session at publication')
    }
    expect(startingAtRefusal).toBe(false)
    const worker = db.getWorkerTerminalResourceByOwner(dispatch.id)
    expect(worker?.ownership_state).toBe('owned')
    expect(db.getDispatchContextById(dispatch.id)?.assignee_orca_session_id).toBe(liveId)
    expect(effects).toEqual([
      expect.objectContaining({ kind: 'terminal', sessionId: liveId, id: worker?.terminal_handle })
    ])
    await closeStructuredAgentSessionChild(liveId, { runtime: r.runtime })
  })

  it('never reports ready on publication refusal and reconciles unknown post-create outcomes without duplicating or killing live sessions', async () => {
    const r = await rig()
    stubUserData()
    const db = r.runtime.getOrchestrationDb()

    // 1. Definite refusal (host_not_owned) after founding -> retires never-started session cleanly and throws refused error.
    const dRefused = stampedDispatch(r, { kind: 'system' })
    const pubSpy = vi.spyOn(r.runtime, 'publishStructuredAgentSessionTab').mockRejectedValueOnce(
      new ChatTabPublicationRefusedError('host_not_owned', {
        code: 'host_not_owned',
        definiteRefusal: true
      })
    )
    await expect(
      createStructuredWorkerSession({
        runtime: r.runtime,
        db,
        effects: [],
        worktreeId: r.workspace,
        agent: 'codex',
        dispatchId: dRefused.id,
        person: 'owner'
      })
    ).rejects.toMatchObject({ code: 'worker_tab_publish_refused' })
    pubSpy.mockRestore()

    // 2. Non-definite unknown error after founding -> keeps session & handle reachable, records Dispatch custody, throws operation_unknown, and teardown does NOT kill it.
    const startedUnknown = db.createStartingWorkerDispatch({
      creator: { kind: 'system', starter: 'owner' },
      maxDepth: 2,
      taskSpec: 'unknown publish outcome task',
      taskRunId: 'run_legacy_local',
      startOptions: { worktree: `id:${r.workspace}`, agent: 'codex' },
      runtimeEpoch: r.runtime.getRuntimeId()
    })
    const dUnknown = startedUnknown.dispatch
    const effects: WorkerEffect[] = []
    const unknownSpy = vi
      .spyOn(r.runtime, 'publishStructuredAgentSessionTab')
      .mockRejectedValueOnce(new Error('transient_projection_timeout'))
    let caught: unknown
    try {
      await createStructuredWorkerSession({
        runtime: r.runtime,
        db,
        effects,
        worktreeId: r.workspace,
        agent: 'codex',
        dispatchId: dUnknown.id,
        person: 'owner'
      })
    } catch (error) {
      caught = error
    }
    unknownSpy.mockRestore()
    expect(caught).toBeInstanceOf(OrchestrationError)
    expect(caught).toMatchObject({ code: 'operation_unknown' })
    expect(effects).toHaveLength(1)
    const preservedSessionId = effects[0]!.sessionId!
    const preservedHandle = effects[0]!.id!
    expect(structuredWorkerIdentities.get(preservedHandle)?.sessionId).toBe(preservedSessionId)
    expect(db.getWorkerTerminalResourceByOwner(dUnknown.id)?.terminal_handle).toBe(preservedHandle)

    // tearDownFailedWorkerStart MUST NOT kill or release a worker whose outcome is operation_unknown.
    const closeSpy = vi.spyOn(r.host.deps.store, 'getRecord')
    await tearDownFailedWorkerStart({
      runtime: r.runtime,
      structuredSession: {
        identity: structuredWorkerIdentities.get(preservedHandle)!,
        host: r.host,
        fence: 1
      },
      dispatchId: dUnknown.id,
      error: caught
    })
    expect(structuredWorkerIdentities.get(preservedHandle)?.sessionId).toBe(preservedSessionId)
    expect(r.host.deps.store.getRecord(preservedSessionId)).not.toBeNull()
    closeSpy.mockRestore()
    await closeStructuredAgentSessionChild(preservedSessionId, { runtime: r.runtime })
  })
})
