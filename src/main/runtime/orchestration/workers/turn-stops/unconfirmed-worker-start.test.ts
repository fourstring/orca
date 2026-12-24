import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createOrcaSessionId,
  formatOrcaSessionAddress
} from '../../../../../shared/agent-session/identity/orca-session-address'
import type { AgentSessionExecutionLocation } from '../../../../../shared/agent-session/lifecycle/agent-session-record'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../shared/execution-host/execution-host'
import { OrchestrationDb } from '../../db/orchestration-db'
import '../../db/contract-constants'
import '../../db/messages/mailbox-routing-page'
import '../../db/dispatch-row-writer'
import '../../db/attempt-outcome-projection'
import { WORKER_AGENT_STARTING_STAGE } from '../../db/worker-dispatch/worker-awaiting-agent-stage'
import { readWorkerPresence } from '../../db/worker-presence/worker-presence-store'
import {
  mintStructuredWorkerHandle,
  mintStructuredWorkerPaneKey,
  structuredWorkerIdentities,
  structuredWorkerProcessIncarnation
} from '../../terminal-authority/structured-sessions/structured-worker-identity'
import { structuredMailboxCustody } from '../../mailbox/routing/structured-session-mail-target'
import { setStructuredAgentSessionHost } from '../../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { shouldSuppressPassiveStructuredTabRestore } from '../../../session-tabs/chat/pending-anchored-chat-publication'
import { chatWorkerTurnStopReporter, observeChatWorkerWorking } from './chat-worker-turn-stops'
import { observeHeldMailNotice, observeUnconfirmedWorkerStart } from './unconfirmed-worker-start'
import { observeWorker } from './worker-presence-report'
import { WORKER_TAB_PUBLISH_UNKNOWN_STAGE } from './worker-start-delivery-state'

describe('a start whose agent was still starting when Orca restarted', () => {
  let db: OrchestrationDb

  afterEach(() => db?.close())

  it('is told to its coordinator by the restart pass', () => {
    db = new OrchestrationDb(':memory:')
    const task = db.createTask({ runId: 'run_legacy_local', spec: 'work' })
    const started = db.createStartingWorkerDispatch({
      creator: { kind: 'system' },
      maxDepth: Number.MAX_SAFE_INTEGER,
      taskId: task.id,
      startOptions: {}
    })
    const dispatchId = started.dispatch.id
    db.prepareStartingWorkerAuthority({
      dispatchId,
      handle: 'term_worker',
      paneKey: 'tab_worker:11111111-1111-4111-8111-111111111111',
      processIncarnation: 'worker:1',
      worktreeId: 'repo::worktree',
      setupState: 'not_applicable',
      effects: []
    })
    db.markWorkerStartUnknown(dispatchId, WORKER_AGENT_STARTING_STAGE, 'still starting')

    // The new process holds the earlier process's brief, so only this alert says the start is undecided.
    observeUnconfirmedWorkerStart(
      db,
      dispatchId,
      { surface: 'chat' },
      { getDb: () => db, isWaitingForMail: () => false, notify: () => {} }
    )

    expect(readWorkerPresence(db, dispatchId)).toMatchObject({
      presence: 'resting',
      fence: 'start-unconfirmed'
    })
  })
})

describe('a mailbox notice still in a terminal worker prompt after its Enters', () => {
  let db: OrchestrationDb

  afterEach(() => db?.close())

  const deps = () => ({ getDb: () => db, isWaitingForMail: () => false, notify: () => {} })
  const notice = (newestMessageId: string) => ({
    from: 'term_worker',
    newestMessageId,
    screen: '> notice'
  })

  function localWorker() {
    db = new OrchestrationDb(':memory:')
    const run = db.createRun({
      objective: 'work',
      coordinatorHandle: 'term_coordinator',
      coordinatorPaneKey: null
    })
    const task = db.createTask({ runId: run.id, spec: 'work' })
    const dispatch = db.createDispatchContext({
      taskId: task.id,
      assigneeHandle: 'term_worker',
      creator: { kind: 'system' },
      maxDepth: Number.MAX_SAFE_INTEGER
    })
    return { kind: 'local' as const, dispatch }
  }

  const reports = () =>
    db.db
      .prepare('SELECT subject FROM messages WHERE from_handle = ?')
      .all('term_worker')
      .map((row) => String(row?.subject))

  it('is told to its coordinator once per notice', () => {
    const target = localWorker()

    observeHeldMailNotice(db, target, notice('msg_1'), deps())
    observeHeldMailNotice(db, target, notice('msg_1'), deps())

    expect(reports()).toEqual(["Worker's mailbox notice may not have been submitted"])
  })

  it('is not told, and leaves the presence working, once a turn was seen', () => {
    const target = localWorker()
    observeWorker(db, target, { presence: 'working' }, deps())

    observeHeldMailNotice(db, target, notice('msg_1'), deps())

    expect(reports()).toEqual([])
    expect(readWorkerPresence(db, target.dispatch.id)?.presence).toBe('working')
  })

  it("is relayed to a paired server worker's Run home", () => {
    db = new OrchestrationDb(':memory:')
    const target = {
      kind: 'remote' as const,
      attachment: { dispatch_id: 'dsp_remote', task_id: 'task_remote' }
    }

    observeHeldMailNotice(db, target, notice('msg_1'), deps())

    const relayed = db.db
      .prepare('SELECT payload FROM federation_relay_items WHERE dispatch_id = ?')
      .all('dsp_remote')
      .map((row) => JSON.parse(String(row?.payload)).subject)
    expect(relayed).toEqual(["Worker's mailbox notice may not have been submitted"])
  })
})

describe('pre-delivery publish-unknown structured worker vs delivered delayed confirmation', () => {
  let db: OrchestrationDb
  const handlesToForget: string[] = []

  afterEach(() => {
    for (const handle of handlesToForget.splice(0)) {
      structuredWorkerIdentities.forget(handle)
    }
    setStructuredAgentSessionHost(null)
    db?.close()
  })

  function seedUnknownStructuredWorker(stage: string, withDispatchInput = false) {
    const sessionId = createOrcaSessionId(randomUUID)
    const handle = mintStructuredWorkerHandle()
    handlesToForget.push(handle)
    const paneKey = mintStructuredWorkerPaneKey(sessionId)
    const processIncarnation = structuredWorkerProcessIncarnation(sessionId)
    const task = db.createTask({ runId: 'run_legacy_local', spec: 'wp7 r2 delivery gate' })
    const started = db.createStartingWorkerDispatch({
      creator: { kind: 'system' },
      maxDepth: Number.MAX_SAFE_INTEGER,
      taskId: task.id,
      startOptions: {},
      runtimeEpoch: 'rt-origin'
    })
    const dispatchId = started.dispatch.id
    const effects = [
      { kind: 'terminal', role: 'agent', action: 'created', id: handle, sessionId },
      ...(withDispatchInput
        ? [{ kind: 'dispatch_input', role: 'agent', id: handle, state: 'accepted' }]
        : [])
    ]
    db.prepareStartingWorkerAuthority({
      dispatchId,
      handle,
      paneKey,
      processIncarnation,
      worktreeId: 'folder:ws',
      setupState: 'not_applicable',
      effects,
      hostScope: JSON.stringify({ kind: 'local', hostId: 'local' }),
      ...(stage === WORKER_TAB_PUBLISH_UNKNOWN_STAGE ? { stage } : {}),
      terminalOwnership: 'created'
    })
    db.markWorkerStartUnknown(dispatchId, stage, 'unconfirmed start', effects)
    return { sessionId, handle, taskId: task.id, dispatchId }
  }

  it('blocks false ready promotion, stop reports, direct mail, and unanchored passive restore for pre-delivery terminal_create start_unknown', () => {
    db = new OrchestrationDb(':memory:')
    const { sessionId, handle, taskId, dispatchId } = seedUnknownStructuredWorker(
      WORKER_TAB_PUBLISH_UNKNOWN_STAGE
    )
    const record = {
      sessionId,
      provider: 'codex',
      purpose: 'chat',
      location: {
        executionHostId: LOCAL_EXECUTION_HOST_ID,
        wslDistro: null,
        workspaceId: 'folder:ws',
        workspaceKind: 'folder'
      } satisfies AgentSessionExecutionLocation,
      ownerObservation: { claimStatus: 'released' },
      providerHandleChain: []
    }
    setStructuredAgentSessionHost({
      getPersistedVisibleSessionTabIndex: () => ({ present: true, sessionIds: [sessionId] }),
      getSessionTabId: (id: string) => (id === sessionId ? `tab-${id}` : null),
      isSessionTabVisible: (id: string) => id === sessionId,
      deps: {
        store: {
          getRecord: (id: string) => (id === sessionId ? record : null),
          getConversation: (id: string) => (id === sessionId ? record : null),
          listConversations: () => [record],
          getVisibleSessionTabIndex: () => ({ present: true, sessionIds: [sessionId] }),
          isSessionTabRetired: () => false
        }
      }
    } as never)

    const deps = { getDb: () => db, isWaitingForMail: () => false, notify: () => {} }
    const timers: (() => void)[] = []
    const reporter = chatWorkerTurnStopReporter(deps, (run) => {
      timers.push(run)
    })

    // Unrelated user chat turn working + completion MUST NOT promote start_unknown/terminal_create to ready.
    observeChatWorkerWorking(sessionId, deps)
    reporter.onTurnAttention(
      {
        type: 'completion',
        completion: {
          scope: record.location,
          sessionId,
          turnId: 'user-turn-1',
          outcome: 'success',
          completedAt: Date.now()
        }
      },
      () => ({ status: 'idle', lastAssistantMessage: 'user reply' })
    )
    for (const run of timers.splice(0)) {
      run()
    }
    expect(db.getWorkerDispatch(dispatchId)?.state).toBe('start_unknown')
    expect(db.getWorkerDispatch(dispatchId)?.stage).toBe(WORKER_TAB_PUBLISH_UNKNOWN_STAGE)
    expect(db.getWorkerDispatch(dispatchId)?.agent_terminal_handle).toBe(handle)
    expect(db.getDispatchContextById(dispatchId)?.status).toBe('pending')
    expect(db.getDispatchContextById(dispatchId)?.assignee_handle).toBe(handle)
    expect(db.getDispatchContextById(dispatchId)?.assignee_orca_session_id).toBe(sessionId)
    expect(db.getTask(taskId)?.status).toBe('blocked')
    expect(readWorkerPresence(db, dispatchId)).toBeNull()

    // Direct resend/mail is blocked across dispatch:<id>, direct handle, and orca_session_id:<sessionId>.
    expect(structuredMailboxCustody(`dispatch:${dispatchId}`, db)).toBe('elsewhere')
    expect(structuredMailboxCustody(handle, db)).toBe('elsewhere')
    expect(structuredMailboxCustody(formatOrcaSessionAddress(sessionId), db)).toBe('elsewhere')

    // Passive unanchored restore is durably suppressed when no saved tab exists (including after restart).
    const restartedRuntime = {
      getExistingOrchestrationDb: () => db,
      getRuntimeId: () => 'rt-restarted'
    }
    expect(
      shouldSuppressPassiveStructuredTabRestore(restartedRuntime, sessionId, [undefined])
    ).toBe(true)
    // If a saved tab already exists in layout, passive projection of that saved tab is NOT suppressed.
    expect(
      shouldSuppressPassiveStructuredTabRestore(restartedRuntime, sessionId, [
        {
          unifiedTabs: {
            'folder:ws': [{ id: 'saved-tab', entityId: sessionId, contentType: 'agent-session' }]
          }
        } as never
      ])
    ).toBe(false)
  })

  it('still promotes genuinely delivered start_unknown stages (dispatch_input, agent_starting, turn_start_unobserved, legacy authority_attached)', () => {
    db = new OrchestrationDb(':memory:')
    const deps = { getDb: () => db, isWaitingForMail: () => false, notify: () => {} }
    const records = new Map<string, Record<string, unknown>>()
    setStructuredAgentSessionHost({
      getPersistedVisibleSessionTabIndex: () => ({
        present: true,
        sessionIds: [...records.keys()]
      }),
      getSessionTabId: (id: string) => (records.has(id) ? `tab-${id}` : null),
      isSessionTabVisible: (id: string) => records.has(id),
      deps: {
        store: {
          getRecord: (id: string) => records.get(id) ?? null,
          getConversation: (id: string) => records.get(id) ?? null,
          listConversations: () => [...records.values()],
          getVisibleSessionTabIndex: () => ({ present: true, sessionIds: [...records.keys()] }),
          isSessionTabRetired: () => false
        }
      }
    } as never)
    for (const stage of [
      'dispatch_input',
      WORKER_AGENT_STARTING_STAGE,
      'turn_start_unobserved',
      'authority_attached'
    ]) {
      const { sessionId, taskId, dispatchId } = seedUnknownStructuredWorker(stage)
      records.set(sessionId, {
        sessionId,
        provider: 'codex',
        purpose: 'chat',
        location: {
          executionHostId: LOCAL_EXECUTION_HOST_ID,
          wslDistro: null,
          workspaceId: 'folder:ws',
          workspaceKind: 'folder'
        },
        ownerObservation: { claimStatus: 'released' },
        providerHandleChain: []
      })
      const restartedRuntime = {
        getExistingOrchestrationDb: () => db,
        getRuntimeId: () => 'rt-restarted'
      }
      expect(
        shouldSuppressPassiveStructuredTabRestore(restartedRuntime, sessionId, [undefined])
      ).toBe(false)
      observeChatWorkerWorking(sessionId, deps)
      expect(db.getWorkerDispatch(dispatchId)?.state).toBe('ready')
      expect(db.getDispatchContextById(dispatchId)?.status).toBe('dispatched')
      expect(db.getTask(taskId)?.status).toBe('dispatched')
    }
  })
})
