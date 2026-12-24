import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import {
  formatOrcaSessionAddress,
  isOrcaSessionId
} from '../../../../../../shared/agent-session/identity/orca-session-address'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../../shared/execution-host/execution-host'
import { setStructuredAgentSessionHost } from '../../../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { OrchestrationDb } from '../../../../orchestration/db/orchestration-db'
import {
  mintStructuredWorkerHandle,
  mintStructuredWorkerPaneKey,
  structuredWorkerIdentities,
  structuredWorkerProcessIncarnation
} from '../../../../orchestration/terminal-authority/structured-sessions/structured-worker-identity'
import { authorizeDispatchBriefAccess } from '../../../../orchestration/workers/launch/dispatch-brief-delivery'
import {
  WORKER_TAB_PUBLISH_UNKNOWN_STAGE,
  workerStartEnteredDelivery
} from '../../../../orchestration/workers/turn-stops/worker-start-delivery-state'
import { checkWorkerMailbox } from './check-worker'
import { CheckMailReconciliation } from './check-mail-reconciliation'
import { selectBareRecipientOwner } from './recipient-owner-selection'
import {
  assertDispatchMailboxDeliverable,
  resolveBareOrchestrationRecipient,
  type SendRecipientWarning
} from './recipient-routing'
import {
  admitImmediateDispatchDelivery,
  admitQueuedTerminalDelivery,
  filterReadableGroupRecipients
} from './send-delivery-admission'
import { sendPointToPointMessage } from './send-point-to-point'

const CHAT = 'orca_session_id:chat-a'

const select = (senderCoordinates: boolean) =>
  selectBareRecipientOwner({
    handle: CHAT,
    senderRunId: 'run-r',
    boundRuns: () => [],
    dispatches: () => [],
    ownerRunIds: () => ['run-r'],
    chatRecipient: true,
    senderCoordinates: () => senderCoordinates,
    fallback: () => ({ ok: true, to: CHAT, runId: 'run-r' })
  })

describe('mail to a live chat from a Run it once coordinated', () => {
  it('follows the Run when a worker there sends it', () => {
    expect(select(false)).toEqual({ ok: true, to: 'run:run-r', runId: 'run-r' })
  })

  it("leaves the Run to reach the chat when that Run's coordinator sends it", () => {
    expect(select(true)).toEqual({ ok: true, to: CHAT, runId: undefined })
  })
})

describe('undelivered start_unknown structured worker send, check, and brief invariants', () => {
  let db: OrchestrationDb | undefined
  const handlesToForget: string[] = []

  afterEach(() => {
    for (const h of handlesToForget.splice(0)) {
      structuredWorkerIdentities.forget(h)
    }
    setStructuredAgentSessionHost(null)
    db?.close()
    db = undefined
  })

  function seedStructuredWorker(
    d: OrchestrationDb,
    runId: string,
    kind: 'undelivered' | 'starting' | 'delivered-unknown' | 'legacy-unknown' | 'ready'
  ) {
    const sessionId = randomUUID()
    if (!isOrcaSessionId(sessionId)) {
      throw new Error('expected valid OrcaSessionId')
    }
    const handle = mintStructuredWorkerHandle()
    handlesToForget.push(handle)
    const paneKey = mintStructuredWorkerPaneKey(sessionId)
    const inc = structuredWorkerProcessIncarnation(sessionId)
    const task = d.createTask({ runId, spec: `task-${kind}` })
    const { dispatch } = d.createStartingWorkerDispatch({
      creator: { kind: 'system' },
      maxDepth: 5,
      taskId: task.id,
      startOptions: {},
      runtimeEpoch: 'rt-1'
    })
    const effects =
      kind === 'delivered-unknown'
        ? [{ kind: 'dispatch_input', role: 'agent', id: handle }]
        : [{ kind: 'terminal', role: 'agent', action: 'created', id: handle, sessionId }]
    d.prepareStartingWorkerAuthority({
      dispatchId: dispatch.id,
      handle,
      paneKey,
      processIncarnation: inc,
      worktreeId: 'folder:ws',
      setupState: 'not_applicable',
      effects,
      hostScope: JSON.stringify({ kind: 'local', hostId: 'local' }),
      ...(kind === 'undelivered' ? { stage: WORKER_TAB_PUBLISH_UNKNOWN_STAGE } : {}),
      terminalOwnership: 'created'
    })
    if (kind === 'undelivered') {
      d.markWorkerStartUnknown(dispatch.id, WORKER_TAB_PUBLISH_UNKNOWN_STAGE, 'tab unconfirmed')
    } else if (kind === 'delivered-unknown') {
      d.markWorkerStartUnknown(dispatch.id, 'dispatch_input', 'turn unseen')
    } else if (kind === 'legacy-unknown') {
      d.markWorkerStartUnknown(dispatch.id, 'authority_attached', 'legacy start')
    } else if (kind === 'ready') {
      d.markWorkerDispatchReady(dispatch.id)
    }
    return { sessionId, handle, paneKey, inc, task, dispatchId: dispatch.id }
  }

  it('refuses send storage and active check/consume for undelivered terminal_create start_unknown without deleting unread mail or blocking legal targets', async () => {
    db = new OrchestrationDb(':memory:')
    const run = db.createRun({
      objective: 'r3 send/check invariant',
      coordinatorHandle: 'term_coord',
      coordinatorPaneKey: 'tab_c:leaf_c'
    })
    const undelivered = seedStructuredWorker(db, run.id, 'undelivered')
    const starting = seedStructuredWorker(db, run.id, 'starting')
    const deliveredUnknown = seedStructuredWorker(db, run.id, 'delivered-unknown')
    const legacyUnknown = seedStructuredWorker(db, run.id, 'legacy-unknown')
    const ready = seedStructuredWorker(db, run.id, 'ready')

    const termTask = db.createTask({ runId: run.id, spec: 'normal terminal worker' })
    const termDispatch = db.createStartingWorkerDispatch({
      creator: { kind: 'system' },
      maxDepth: 5,
      taskId: termTask.id,
      startOptions: {}
    }).dispatch
    db.prepareStartingWorkerAuthority({
      dispatchId: termDispatch.id,
      handle: 'term_worker_1',
      paneKey: 'tab_t:11111111-1111-4111-8111-111111111111',
      processIncarnation: 'term:1',
      worktreeId: 'folder:ws',
      setupState: 'not_applicable',
      effects: [],
      terminalOwnership: 'created'
    })
    db.markWorkerStartUnknown(termDispatch.id, 'agent_readiness', 'terminal readiness unknown')

    const makeRecord = (sessionId: string) => ({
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
    const records = new Map<string, ReturnType<typeof makeRecord>>(
      [undelivered, starting, deliveredUnknown, legacyUnknown, ready].map((w) => [
        w.sessionId,
        makeRecord(w.sessionId)
      ])
    )
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Mail routing only reads tab visibility and conversation records from this private-field host.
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

    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: The in-memory dispatch paths only need the DB, caller identity and mailbox operations supplied here.
    const runtime = {
      getOrchestrationDb: () => db!,
      getLiveTerminalPaneKey: (h: string) =>
        h === 'term_worker_1' ? 'tab_t:11111111-1111-4111-8111-111111111111' : null,
      getTerminalPaneKey: () => null,
      getTerminalProcessIncarnation: () => null,
      verifyOrchestrationCompatibilityCaller: () => null,
      hasMessageWaiterFor: () => false,
      readTerminalMailHold: () => null,
      notifyMessageArrived: () => {},
      waitForMessage: async () => 'timed_out' as const
    } as never

    // Item 1: legal brief inspection & brief_fetched_at stamping stays allowed, yet does NOT unlock delivery.
    const undeliveredRow = db.getDispatchContextById(undelivered.dispatchId)!
    const briefAccess = authorizeDispatchBriefAccess({
      dispatch: undeliveredRow,
      db,
      runtime,
      ctx: {
        orchestrationCaller: {
          address: undelivered.handle,
          terminalHandle: undelivered.handle,
          paneKey: undelivered.paneKey,
          orcaSessionId: undelivered.sessionId,
          sessionId: undelivered.sessionId,
          workspaceId: 'folder:ws'
        }
      }
    })
    expect(briefAccess).toEqual({ stampFetched: true })
    db.recordDispatchBriefFetched(undelivered.dispatchId)
    expect(
      workerStartEnteredDelivery(
        db.getWorkerDispatch(undelivered.dispatchId),
        db.getDispatchContextById(undelivered.dispatchId)
      )
    ).toBe(false)

    // Item 2A: bare routing, dispatch deliverability, queued/immediate/group admission, and point-to-point send all refuse before storage.
    const undeliveredSessionAddr = formatOrcaSessionAddress(undelivered.sessionId)
    const undeliveredDispatchAddr = `dispatch:${undelivered.dispatchId}`
    for (const target of [undeliveredSessionAddr, undelivered.sessionId, undelivered.handle]) {
      expect(resolveBareOrchestrationRecipient({ runtime, db, handle: target })).toMatchObject({
        ok: false,
        code: 'dispatch_inactive'
      })
    }
    expect(() =>
      assertDispatchMailboxDeliverable(runtime, db!, undelivered.dispatchId)
    ).toThrowError(expect.objectContaining({ code: 'dispatch_inactive' }))
    for (const target of [undeliveredDispatchAddr, undeliveredSessionAddr, undelivered.handle]) {
      expect(() => admitQueuedTerminalDelivery(runtime, db!, target, 'status', false)).toThrowError(
        expect.objectContaining({ code: 'dispatch_inactive' })
      )
      expect(() =>
        sendPointToPointMessage({
          params: { subject: 'ping', body: 'hi', type: 'status', priority: 'normal', to: target },
          runtime,
          db: db!,
          from: 'term_coord',
          to: target,
          dispatchId: undefined,
          messageRunId: run.id,
          senderPaneKey: undefined,
          legacyCoordinatorRunId: undefined,
          resolveProcessIncarnation: () => undefined,
          revalidateLegacyCoordinator: undefined,
          recordMutationReceipt: undefined,
          markWorkerDoneMutationEffectFree: undefined,
          takenByWaiter: false,
          sentSessionRequest: null,
          mutationReceiptKey: undefined,
          withSendWarnings: (r) => r
        })
      ).toThrowError(expect.objectContaining({ code: 'dispatch_inactive' }))
    }
    await expect(
      admitImmediateDispatchDelivery(
        { runtime },
        undeliveredDispatchAddr,
        'status',
        undelivered.dispatchId
      )
    ).rejects.toMatchObject({ code: 'dispatch_inactive' })

    const groupWarnings: SendRecipientWarning[] = []
    const keptGroup = filterReadableGroupRecipients(
      { runtime, db, warnings: groupWarnings, messageType: 'status' },
      [
        { to: undeliveredDispatchAddr, runId: run.id },
        { to: `dispatch:${ready.dispatchId}`, runId: run.id }
      ]
    )
    expect(keptGroup).toEqual([{ to: `dispatch:${ready.dispatchId}`, runId: run.id }])
    expect(groupWarnings).toMatchObject([
      { code: 'recipient_unreachable', recipient: undeliveredDispatchAddr }
    ])
    expect(db.getAllMessagesForHandle(undeliveredDispatchAddr)).toEqual([])
    expect(db.getAllMessagesForHandle(undeliveredSessionAddr)).toEqual([])
    expect(db.getAllMessagesForHandle(undelivered.handle)).toEqual([])

    // Item 2B: active read/consume via checkWorkerMailbox and mailbox-consumer refuses while preserving pre-existing unread mail untouched.
    const preExistingDispatchMsg = db.insertMessage({
      from: 'term_coord',
      to: undeliveredDispatchAddr,
      subject: 'pre-existing dispatch mail',
      runId: run.id
    })
    const preExistingDirectMsg = db.insertMessage({
      from: 'term_coord',
      to: undelivered.handle,
      subject: 'pre-existing direct mail',
      runId: run.id
    })
    const activeRow = db.getDispatchContextById(undelivered.dispatchId)!
    for (const checkParams of [
      { terminal: undelivered.handle },
      { terminal: undelivered.handle, peek: true },
      { terminal: undelivered.handle, all: true },
      { terminal: undelivered.handle, wait: true }
    ]) {
      const reconciliation = new CheckMailReconciliation(runtime, db, {
        kind: 'session',
        sessionId: undelivered.sessionId
      })
      try {
        await expect(
          checkWorkerMailbox({
            params: checkParams,
            runtime,
            db,
            handle: undelivered.handle,
            paneKey: undelivered.paneKey,
            typeFilter: undefined,
            signal: undefined,
            reconciliation,
            reader: undefined,
            activeDispatch: activeRow,
            remoteAttachment: undefined,
            processIncarnation: () => undelivered.inc
          })
        ).rejects.toMatchObject({ code: 'dispatch_inactive' })
      } finally {
        reconciliation.dispose()
      }
    }
    expect(() =>
      db!.getOrCreateMailboxDelivery({
        runId: run.id,
        mailboxHandle: undeliveredDispatchAddr,
        consumerGeneration: activeRow.consumer_generation,
        consumerSource: 'dispatch'
      })
    ).toThrowError(expect.objectContaining({ code: 'dispatch_inactive' }))
    expect(() =>
      db!.takeMailboxDelivery({
        runId: run.id,
        mailboxHandle: undeliveredDispatchAddr,
        consumerGeneration: activeRow.consumer_generation,
        consumerSource: 'dispatch',
        taker: { kind: 'orca' }
      })
    ).toThrowError(expect.objectContaining({ code: 'dispatch_inactive' }))

    // Pre-existing unread messages remain untouched, unread, and unmoved.
    expect(db.getMessageById(preExistingDispatchMsg.id)).toMatchObject({
      read: 0,
      to_handle: undeliveredDispatchAddr
    })
    expect(db.getMessageById(preExistingDirectMsg.id)).toMatchObject({
      read: 0,
      to_handle: undelivered.handle
    })
    expect(db.hasOutstandingMailboxDelivery(undeliveredDispatchAddr)).toBe(false)

    // Positive controls: coordinator Run, normal starting/pending, delivered start_unknown, legacy authority_attached, and normal terminal remain deliverable & consumable.
    const coordMsg = db.insertMessage({
      from: ready.handle,
      to: `run:${run.id}`,
      subject: 'coordinator mail',
      runId: run.id
    })
    expect(admitQueuedTerminalDelivery(runtime, db, `run:${run.id}`, 'status', false)).toBe(false)
    const coordTaken = db.takeMailboxDelivery({
      runId: run.id,
      mailboxHandle: `run:${run.id}`,
      consumerGeneration: run.consumer_generation,
      taker: { kind: 'orca' }
    })
    expect(coordTaken?.messages.map((m) => m.id)).toEqual([coordMsg.id])

    for (const legalId of [
      starting.dispatchId,
      deliveredUnknown.dispatchId,
      legacyUnknown.dispatchId,
      ready.dispatchId,
      termDispatch.id
    ]) {
      const legalAddr = `dispatch:${legalId}`
      expect(() => assertDispatchMailboxDeliverable(runtime, db!, legalId)).not.toThrow()
      expect(admitQueuedTerminalDelivery(runtime, db, legalAddr, 'status', false)).toBe(false)
      const legalRow = db.getDispatchContextById(legalId)!
      const mail = db.insertMessage({
        from: 'term_coord',
        to: legalAddr,
        subject: `ok-${legalId}`,
        runId: run.id
      })
      const batch = db.getOrCreateMailboxDelivery({
        runId: run.id,
        mailboxHandle: legalAddr,
        consumerGeneration: legalRow.consumer_generation,
        consumerSource: 'dispatch'
      })
      expect(batch?.messages.map((m) => m.id)).toEqual([mail.id])
    }
  })
})
