// A teammate's chat opens and closes in their own list take effect in call order, live at once and
// saved in the order issued: under a main-owned layout a save lands later, and nothing waits on it.
import { afterEach, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import {
  formatOrcaSessionAddress,
  isOrcaSessionId
} from '../../../../shared/agent-session/identity/orca-session-address'
import type { RuntimeMobileSessionTabsSnapshot } from '../../../../shared/remote-runtime/session-graph/runtime-session-contracts'
import type { WorkspaceSessionState } from '../../../../shared/workspace-session/workspace-session-state-types'
import { folderWorkspaceKey } from '../../../../shared/workspace/identity/workspace-scope'
import { personWorkspaceKey } from '../../../../shared/workspace/identity/person-workspace-key'
import { makeTestBot } from '../../../bots/bot.test-fixture'
import { setStructuredAgentSessionHost } from '../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import {
  hadStructuredSessionTabInRuntime,
  markStructuredSessionHadTab
} from '../chat/background-tabless-chat-sessions'
import {
  isOriginallyTablessBotBackgroundSession,
  pinWorkerSourceAnchor
} from '../../rpc/methods/orchestration/worker/start/placement/worker-source-anchor-facts'
import { OrcaRuntimeService } from '../../orca-runtime'
import type { ChatTabChange } from '../chat/agent-session-tab-layout'
import { PersonChatTabs } from './person-chat-tabs'
import { teammateTabListKey } from '../../../bots/team-share/teammate-rules'

const LIST = personWorkspaceKey({
  folderWorkspaceId: 'home',
  botId: 'bot-1',
  accountId: 'usr_mate'
})

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

afterEach(() => {
  vi.restoreAllMocks()
  setStructuredAgentSessionHost(null)
})

function harness(
  options: {
    savedLists?: () => WorkspaceSessionState | undefined
    isPendingAnchoredOpen?: (sessionId: string) => boolean
    onTabOpened?: (sessionId: string) => void
  } = {}
) {
  const snapshots = new Map<string, RuntimeMobileSessionTabsSnapshot>()
  const saved = new Set<string>()
  const queued: ChatTabChange[] = []
  const pending: (() => void)[] = []
  const tabs = new PersonChatTabs({
    snapshots: () => snapshots,
    storeSnapshot: (list, snapshot) => (snapshots.set(list, snapshot), snapshot),
    emit: () => {},
    savedLists: options.savedLists ?? (() => undefined),
    // Each save lands when the test says, as a main-owned layout queue applies later.
    saveChanges: (_list, changes) => {
      queued.push(...changes)
      return new Promise<void>((resolve) =>
        pending.push(() => {
          for (const change of changes) {
            if ('open' in change) {
              saved.add(change.open.sessionId)
            } else {
              saved.delete(change.close)
            }
          }
          resolve()
        })
      )
    },
    project: (input) => {
      const rows = (snapshots.get(input.workspaceId)?.tabs ?? []).filter(
        (tab) => tab.type !== 'agent-session' || tab.sessionId !== input.sessionId
      )
      snapshots.set(input.workspaceId, {
        worktree: input.workspaceId,
        publicationEpoch: 'e',
        snapshotVersion: (snapshots.get(input.workspaceId)?.snapshotVersion ?? 0) + 1,
        activeGroupId: null,
        activeTabId: null,
        activeTabType: null,
        tabs: [
          ...rows,
          {
            type: 'agent-session',
            id: input.rowId ?? input.sessionId,
            title: 'Chat',
            sessionId: input.sessionId,
            agent: input.agent,
            isActive: false
          }
        ]
      })
    },
    forgetTabs: () => {},
    restoring: () => {},
    agents: () => [{ id: 'bot-1', folderWorkspaceId: 'home' }],
    ...(options.isPendingAnchoredOpen
      ? { isPendingAnchoredOpen: options.isPendingAnchoredOpen }
      : {}),
    ...(options.onTabOpened ? { onTabOpened: options.onTabOpened } : {})
  })
  const live = () =>
    (snapshots.get(LIST)?.tabs ?? []).flatMap((tab) =>
      tab.type === 'agent-session' ? [tab.sessionId] : []
    )
  const landNext = async () => {
    await tick()
    pending.shift()?.()
    await tick()
  }
  return { tabs, saved, queued, live, landNext }
}

it('closes a chat opened just before, live at once and saved in call order', async () => {
  const h = harness()
  const opening = h.tabs.open(LIST, { sessionId: 's1', agent: 'codex', activate: true })
  expect(h.live()).toEqual(['s1'])
  const closing = h.tabs.close(LIST, 's1')

  expect(h.live()).toEqual([])
  expect(h.queued).toMatchObject([{ open: { sessionId: 's1' } }, { close: 's1' }])
  await h.landNext()
  await h.landNext()
  await Promise.all([opening, closing])
  expect([...h.saved]).toEqual([])
})

it('opens a chat closed just before, live at once and saved in call order', async () => {
  const h = harness()
  void h.tabs.open(LIST, { sessionId: 's1', agent: 'codex', activate: true })
  void h.tabs.close(LIST, 's1')
  void h.tabs.open(LIST, { sessionId: 's1', agent: 'codex', activate: true })

  expect(h.live()).toEqual(['s1'])
  await h.landNext()
  await h.landNext()
  await h.landNext()
  expect([...h.saved]).toEqual(['s1'])
})

it('closes a teammate’s tab for a chat whose open is still saving', async () => {
  const h = harness()
  void h.tabs.open(LIST, { sessionId: 's1', agent: 'codex', activate: true })
  const person = teammateTabListKey({ botId: 'bot-1', accountId: 'usr_mate' })

  const closing = h.tabs.closeTeammateTab(person, 'folder:home', 'agent-session:s1', {})

  expect(h.live()).toEqual([])
  await h.landNext()
  await h.landNext()
  expect(await closing).toMatchObject({ closed: true, retirementConfirmed: true })
  expect(h.live()).toEqual([])
  expect(h.queued).toMatchObject([{ open: { sessionId: 's1' } }, { close: 's1' }])
})

it('never holds one write behind a save that does not land', () => {
  const h = harness()
  void h.tabs.open(LIST, { sessionId: 's1', agent: 'codex', activate: true })
  void h.tabs.open(LIST, { sessionId: 's2', agent: 'codex', activate: true })
  void h.tabs.close(LIST, 's2')

  // No save has landed; every write is live and issued.
  expect(h.live()).toEqual(['s1'])
  expect(h.queued).toHaveLength(3)
})

it('records restored and closed teammate tabs via onTabOpened and skips pending/unconfirmed restores', async () => {
  const observed: string[] = []
  const savedSession: WorkspaceSessionState = {
    activeRepoId: null,
    activeWorktreeId: null,
    activeTabId: null,
    tabsByWorktree: {},
    terminalLayoutsByTabId: {},
    unifiedTabs: {
      [LIST]: [
        { id: 'tab-m', entityId: 'chat-m' },
        { id: 'tab-p', entityId: 'chat-pending' }
      ].map((tab, sortOrder) => ({
        ...tab,
        contentType: 'agent-session' as const,
        worktreeId: LIST,
        groupId: 'group-1',
        label: tab.entityId,
        customLabel: null,
        color: null,
        sortOrder,
        createdAt: 1
      }))
    }
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: PersonChatTabs restores the provider via getConversation without starting the private host controllers.
  setStructuredAgentSessionHost({
    deps: {
      store: {
        getConversation: (id: string) =>
          id === 'chat-m' || id === 'chat-pending' ? { provider: 'codex' } : null
      }
    }
  } as never)
  const h = harness({
    savedLists: () => savedSession,
    isPendingAnchoredOpen: (id) => id === 'chat-pending',
    onTabOpened: (id) => observed.push(id)
  })

  h.tabs.restore()
  expect(h.live()).toEqual(['chat-m'])
  expect(observed).toEqual(['chat-m'])

  // Closing an existing teammate tab notifies again; closing a tabless unknown session does not.
  observed.length = 0
  const closingM = h.tabs.close(LIST, 'chat-m')
  const closingUnknown = h.tabs.close(LIST, 'chat-never-tabbed')
  expect(observed).toEqual(['chat-m'])
  await h.landNext()
  await h.landNext()
  await Promise.all([closingM, closingUnknown])
})

it('refuses closed teammate chat fallback after restart while keeping genuine tabless bot automation and pinning entry requirement', () => {
  const homeWs = folderWorkspaceKey('home')
  const mateChat = randomUUID()
  const autoChat = randomUUID()
  if (!isOrcaSessionId(mateChat) || !isOrcaSessionId(autoChat)) {
    throw new Error('expected valid session ids')
  }
  const sharedBot = makeTestBot({
    id: 'bot-1',
    folderWorkspaceId: 'home',
    shares: [
      {
        kind: 'account',
        shareId: 's-mate',
        accountId: 'usr_mate',
        name: 'Mate',
        email: 'mate@example.com',
        addedAt: 1,
        acceptedAt: 1
      }
    ]
  })
  let mateTabListed = true
  const makeRecord = (sessionId: string) => ({
    sessionId,
    purpose: 'chat',
    location: { workspaceId: homeWs, executionHostId: 'local', wslDistro: null }
  })
  const records = new Map<string, ReturnType<typeof makeRecord>>([
    [mateChat, makeRecord(mateChat)],
    [autoChat, makeRecord(autoChat)]
  ])
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Tabless classification reads only visibility, teammate membership and the supplied conversation and operation rows.
  setStructuredAgentSessionHost({
    isSessionTabVisible: () => false,
    deps: {
      teammateListsChat: (id: string) => id === mateChat && mateTabListed,
      store: {
        isSessionInBackground: () => true,
        getRecord: (id: string) => records.get(id) ?? null,
        getConversation: (id: string) => records.get(id) ?? null,
        listConversations: () => [...records.values()],
        getVisibleSessionTabIndex: () => ({ present: true, sessionIds: [] }),
        listOperationRows: () => [
          { callerKey: 'bot:bot-1', sessionId: mateChat, outcome: { status: 'succeeded' } }
        ]
      }
    }
  } as never)
  const mateActsFor = {
    actsFor: [{ kind: 'teammate' as const, accountId: 'usr_mate', name: 'Mate' }]
  }
  const actsForByRoot = new Map<string, typeof mateActsFor>([[mateChat, mateActsFor]])
  const makeRuntime = () => {
    const runtime = new OrcaRuntimeService()
    vi.spyOn(runtime.bots, 'list').mockReturnValue([sharedBot])
    vi.spyOn(runtime, 'getWorkspaceSessionForWorktree').mockReturnValue(null)
    vi.spyOn(runtime, 'teammateListsChat').mockImplementation(
      (id) => id === mateChat && mateTabListed
    )
    vi.spyOn(runtime, 'chatTabPersonOf').mockImplementation((id) =>
      id === mateChat ? teammateTabListKey({ botId: 'bot-1', accountId: 'usr_mate' }) : 'owner'
    )
    vi.spyOn(runtime, 'listAutomationRuns').mockReturnValue([
      {
        id: 'auto-run',
        automationId: 'automation',
        title: 'Background chat',
        scheduledFor: 1,
        status: 'dispatched',
        trigger: 'scheduled',
        workspaceId: homeWs,
        sessionKind: 'chat',
        chatSessionId: autoChat,
        terminalSessionId: null,
        terminalPaneKey: null,
        terminalPtyId: null,
        outputSnapshot: null,
        precheckResult: null,
        usage: null,
        error: null,
        startedAt: 1,
        dispatchedAt: 1,
        createdAt: 1
      }
    ])
    vi.spyOn(runtime, 'getExistingOrchestrationDb').mockReturnValue(null)
    return runtime
  }
  const runtime = makeRuntime()
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: The source checks only query acts-for records and process ownership, with no SQLite lifecycle.
  const db = {
    listBotConversationActsFor: (roots: readonly string[]) => {
      const recorded = new Map<string, typeof mateActsFor>()
      for (const root of roots) {
        const entry = actsForByRoot.get(root)
        if (entry) {
          recorded.set(root, entry)
        }
      }
      return recorded
    },
    getWorkerTerminalResourceByProcessIncarnation: () => undefined
  } as never

  // Pin source-anchor requirement at worker-start entry before mate closes their tab mid-start.
  const pinnedMate = pinWorkerSourceAnchor(
    runtime,
    { from: formatOrcaSessionAddress(mateChat), worktree: 'current' },
    {
      address: formatOrcaSessionAddress(mateChat),
      terminalHandle: null,
      paneKey: null,
      orcaSessionId: mateChat,
      sessionId: mateChat,
      workspaceId: homeWs
    },
    db
  )
  expect(pinnedMate).toBe(true)
  expect(hadStructuredSessionTabInRuntime(runtime, mateChat)).toBe(true)

  // After restart (fresh runtime object with empty in-memory hadTab set) and closed mate tab:
  // !opensHostTab + bot:<id> operation row MUST NOT misclassify mateChat as tabless!
  mateTabListed = false
  const restartedRuntime = makeRuntime()
  expect(
    isOriginallyTablessBotBackgroundSession({
      runtime: restartedRuntime,
      db,
      sessionId: mateChat,
      worktreeId: homeWs,
      targetList: LIST
    })
  ).toBe(false)

  // Genuine tabless automation run remains allowed via WorkspaceOwner unless pinned at entry.
  expect(
    isOriginallyTablessBotBackgroundSession({
      runtime: restartedRuntime,
      db,
      sessionId: autoChat,
      worktreeId: homeWs,
      targetList: homeWs
    })
  ).toBe(true)
  expect(
    isOriginallyTablessBotBackgroundSession({
      runtime: restartedRuntime,
      db,
      sessionId: autoChat,
      worktreeId: homeWs,
      targetList: homeWs,
      requireSourceAnchor: true
    })
  ).toBe(false)
  markStructuredSessionHadTab(restartedRuntime, autoChat)
  expect(
    isOriginallyTablessBotBackgroundSession({
      runtime: restartedRuntime,
      db,
      sessionId: autoChat,
      worktreeId: homeWs,
      targetList: homeWs
    })
  ).toBe(false)
})
