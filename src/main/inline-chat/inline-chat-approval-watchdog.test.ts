// @orca-isolated-worker -- Owns temporary esbuild bundle and real worker_threads for fencing/abort suites.
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type {
  AgentSessionCancelResult,
  AgentSessionMutationResult
} from '../../shared/agent-session/agent-session-wire'
import { refuse } from '../../shared/agent-session/failures/agent-session-wire-refusals'
import { agentJournalItemKey } from '../../shared/agent-session/journal/agent-session-journal-item-key'
import { parseAgentSessionOperationTimestamp } from '../../shared/agent-session/lifecycle/operations/agent-session-host-authority'
import { codexProviderHandle } from '../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle-encoding'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import { setStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import {
  HOST_TEST_NOW,
  HOST_TEST_SESSION
} from '../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import {
  APPROVAL,
  leaveUnfinishedWork
} from '../native-chat/agent-session-wire/host/testing/structured-agent-session-leftover-settlement.test-fixture'
import {
  createQueuedMessageTestRig,
  type QueuedMessageTestRig
} from '../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig.test-fixture'
import { eventually } from '../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig-provider.test-fixture'
import { deleteOrcaChat } from '../native-chat/chat-deletion/orca-chat-delete'
import { closeStructuredAgentSessionChild } from '../runtime/agent-session/lifecycle/structured-agent-session-close'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import type * as StructuredSessionCreateModule from '../runtime/rpc/methods/structured-sessions/creation/structured-agent-session-create'
import { spawnWorkerThread } from '../worker-threads/worker-thread-spawn'
import { withR14TabStore } from './inline-chat-git-rename-tracker.test-fixture'
import { InlineChatDbWorkerClient } from './db-worker/inline-chat-db-worker-client'
import { InlineChatEventBus } from './inline-chat-event-bus'
import {
  buildInlineChatWatchdogCancelEnvelope,
  createInlineChatApprovalWatchdog,
  DEFAULT_INLINE_CHAT_APPROVAL_TIMEOUT_MS,
  INLINE_CHAT_APPROVAL_WATCHDOG_CALLER,
  sweepOrphanedInlineChatSessions,
  type InlineChatApprovalWatchdogHost,
  type InlineChatPendingApprovalPrompt
} from './inline-chat-lifecycle-maintenance'
import {
  createFakeClock,
  DB_CREATED_AT,
  makeAnchorInput,
  makeInlineRecord,
  QUIET_LOGGER,
  type CleanupRegistry
} from './inline-chat-lifecycle-maintenance.test-fixture'
import {
  branchInlineChatServiceThread,
  forkInlineChatServiceThread
} from './inline-chat-service-branch-delete'
import {
  createInlineChatAnchorOrThread,
  type InlineChatServiceMutationContext
} from './inline-chat-service-create'
import { createInlineChatSessionBridge } from './inline-chat-session-bridge'

type AsyncOverride = ((...args: unknown[]) => Promise<unknown>) | null

const { prepareCreateState, commitCreateState } = vi.hoisted(
  (): {
    prepareCreateState: { override: AsyncOverride }
    commitCreateState: { override: AsyncOverride }
  } => ({
    prepareCreateState: { override: null },
    commitCreateState: { override: null }
  })
)

vi.mock(
  '../runtime/rpc/methods/structured-sessions/creation/structured-agent-session-create',
  async (importOriginal) => {
    const actual = await importOriginal<typeof StructuredSessionCreateModule>()
    return {
      ...actual,
      prepareStructuredAgentSessionCreateForWorktree: (
        ...args: Parameters<typeof actual.prepareStructuredAgentSessionCreateForWorktree>
      ) =>
        prepareCreateState.override
          ? prepareCreateState.override(...args)
          : actual.prepareStructuredAgentSessionCreateForWorktree(...args),
      commitStructuredAgentSessionCreate: (
        ...args: Parameters<typeof actual.commitStructuredAgentSessionCreate>
      ) =>
        commitCreateState.override
          ? commitCreateState.override(...args)
          : actual.commitStructuredAgentSessionCreate(...args)
    }
  }
)

let workerBundleRoot = ''
let workerBundlePath = ''
const workerTempDirs: string[] = []
const workerClients: InlineChatDbWorkerClient[] = []
const cleanupCallbacks: CleanupRegistry = []

beforeAll(async () => {
  workerBundleRoot = mkdtempSync(join(tmpdir(), 'orca-ic-wd-bundle-'))
  await build({
    entryPoints: [resolve('src/main/inline-chat/db-worker/inline-chat-db-worker-entry.ts')],
    outdir: workerBundleRoot,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    logLevel: 'silent'
  })
  workerBundlePath = join(workerBundleRoot, 'inline-chat-db-worker-entry.js')
})

afterAll(() => {
  if (workerBundleRoot) {
    rmSync(workerBundleRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

afterEach(async () => {
  prepareCreateState.override = null
  commitCreateState.override = null
  vi.restoreAllMocks()
  setStructuredAgentSessionHost(null)
  await cleanupCallbacks
    .splice(0)
    .toReversed()
    .reduce<Promise<void>>((chain, fn) => chain.then(() => fn()), Promise.resolve())
  for (const client of workerClients.splice(0)) {
    client.dispose()
    await client.retired().catch(() => {})
  }
  for (const dir of workerTempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

describe('InlineChatApprovalWatchdog (15-minute unviewed pending-approval timeout)', () => {
  async function createPendingApprovalRig(): Promise<{
    rig: QueuedMessageTestRig
    approvalItemId: string
  }> {
    const rig = await createQueuedMessageTestRig({
      attach: { purpose: 'inline-chat' }
    })
    cleanupCallbacks.push(() => rig.dispose())
    await eventually(() =>
      expect(rig.host.collaboratorsForTests().sessions.get(HOST_TEST_SESSION)?.child?.phase).toBe(
        'ready'
      )
    )
    rig.adapter.routePromptCancel = () => ({ kind: 'dismiss' })
    await leaveUnfinishedWork(rig, { prompt: true })
    const approvalItemId = agentJournalItemKey(APPROVAL)
    const item = await rig.host.approvalPrompt(HOST_TEST_SESSION, approvalItemId)
    expect(item?.body.kind).toBe('approval')
    if (item?.body.kind === 'approval') {
      expect(item.body.resolution.state).toBe('pending')
    }
    return { rig, approvalItemId }
  }

  it('cancels a real pending approval prompt at 15m00s (not 14m59s) with a deterministic idempotent envelope', async () => {
    const { rig, approvalItemId } = await createPendingApprovalRig()
    const fake = createFakeClock(HOST_TEST_NOW)
    const cancelled: { sessionId: string; prompt: InlineChatPendingApprovalPrompt }[] = []

    const watchdog = createInlineChatApprovalWatchdog({
      getHost: () => rig.host,
      clock: fake.clock,
      onWatchdogCancelled: (sessionId, prompt) => {
        cancelled.push({ sessionId, prompt })
      },
      logger: QUIET_LOGGER
    })
    cleanupCallbacks.push(() => watchdog.dispose())

    const prompt = { turnId: 'unfinished', itemId: approvalItemId, expectedRevision: 1 }
    watchdog.onPendingApproval(HOST_TEST_SESSION, prompt)
    expect(watchdog.isTimerArmed(HOST_TEST_SESSION)).toBe(true)

    fake.advanceBy(DEFAULT_INLINE_CHAT_APPROVAL_TIMEOUT_MS - 1_000)
    await watchdog.whenIdle()
    expect(cancelled).toEqual([])
    const beforeExpiry = await rig.host.approvalPrompt(HOST_TEST_SESSION, approvalItemId)
    expect(beforeExpiry?.body.kind === 'approval' && beforeExpiry.body.resolution.state).toBe(
      'pending'
    )

    fake.advanceBy(1_000)
    await watchdog.whenIdle()
    const afterExpiry = await rig.host.approvalPrompt(HOST_TEST_SESSION, approvalItemId)
    expect(afterExpiry?.body.kind).toBe('approval')
    if (afterExpiry?.body.kind === 'approval') {
      expect(afterExpiry.body.resolution.state).toBe('cancelled')
      expect(afterExpiry.body.resolution.resolvedBy).toBe(
        INLINE_CHAT_APPROVAL_WATCHDOG_CALLER.callerKey
      )
    }
    expect(cancelled).toEqual([{ sessionId: HOST_TEST_SESSION, prompt }])

    const expectedEnvelope = buildInlineChatWatchdogCancelEnvelope({
      sessionId: HOST_TEST_SESSION,
      prompt,
      timestampMs: HOST_TEST_NOW,
      expectedRuntimeFence: rig.store.getRecord(HOST_TEST_SESSION)?.lease.runtimeFence ?? null
    })
    expect(parseAgentSessionOperationTimestamp(expectedEnvelope.clientOperationId)).toBe(
      HOST_TEST_NOW
    )
    const replay = await rig.host.cancel(INLINE_CHAT_APPROVAL_WATCHDOG_CALLER, {
      envelope: expectedEnvelope,
      turnId: prompt.turnId,
      prompt: { itemId: prompt.itemId, expectedRevision: prompt.expectedRevision }
    })
    expect(replay.ok).toBe(true)
    if (replay.ok) {
      expect(replay.replayed).toBe(true)
    }
  })

  it('resets the 15-minute clock on re-subscribe at minute 14 and fires 15 minutes after unsubscribe', async () => {
    const { rig, approvalItemId } = await createPendingApprovalRig()
    const fake = createFakeClock(HOST_TEST_NOW)
    const watchdog = createInlineChatApprovalWatchdog({
      getHost: () => rig.host,
      clock: fake.clock,
      logger: QUIET_LOGGER
    })
    cleanupCallbacks.push(() => watchdog.dispose())

    const prompt = { turnId: 'unfinished', itemId: approvalItemId, expectedRevision: 1 }
    watchdog.onPendingApproval(HOST_TEST_SESSION, prompt)

    fake.advanceBy(14 * 60 * 1_000)
    await rig.host.subscribe({
      id: 'inline-window-1',
      sessionId: HOST_TEST_SESSION,
      emit: () => {}
    })
    expect(rig.host.getSessionSubscriberCount(HOST_TEST_SESSION)).toBe(1)
    watchdog.onSubscriberCountChanged(HOST_TEST_SESSION, 1)
    expect(watchdog.isTimerArmed(HOST_TEST_SESSION)).toBe(false)

    fake.advanceBy(2 * 60 * 1_000)
    await watchdog.whenIdle()
    const whileSubscribed = await rig.host.approvalPrompt(HOST_TEST_SESSION, approvalItemId)
    expect(whileSubscribed?.body.kind === 'approval' && whileSubscribed.body.resolution.state).toBe(
      'pending'
    )

    rig.host.unsubscribe(HOST_TEST_SESSION, 'inline-window-1')
    expect(rig.host.getSessionSubscriberCount(HOST_TEST_SESSION)).toBe(0)
    watchdog.onSubscriberCountChanged(HOST_TEST_SESSION, 0)
    expect(watchdog.isTimerArmed(HOST_TEST_SESSION)).toBe(true)

    fake.advanceBy(DEFAULT_INLINE_CHAT_APPROVAL_TIMEOUT_MS - 1_000)
    await watchdog.whenIdle()
    const atFresh14m59s = await rig.host.approvalPrompt(HOST_TEST_SESSION, approvalItemId)
    expect(atFresh14m59s?.body.kind === 'approval' && atFresh14m59s.body.resolution.state).toBe(
      'pending'
    )

    fake.advanceBy(1_000)
    await watchdog.whenIdle()
    const atFresh15m00s = await rig.host.approvalPrompt(HOST_TEST_SESSION, approvalItemId)
    expect(atFresh15m00s?.body.kind === 'approval' && atFresh15m00s.body.resolution.state).toBe(
      'cancelled'
    )
  })

  it('aborts and re-arms on async subscriber bounce during isPromptStillPending, handles revision replacement, terminal/transient refusals, throws, cancelled=false, and fail-closed purpose check', async () => {
    const fake = createFakeClock(HOST_TEST_NOW)
    let subscriberCount = 0
    let throwOnGetHost = false
    let nextCancelOutcome: AgentSessionMutationResult<AgentSessionCancelResult> | Error = {
      ok: true,
      replayed: false,
      fence: 1,
      cursor: { epoch: 'e1', sequence: 1 },
      value: { turnId: 'turn-1', cancelled: true }
    }
    const cancelPayloads: {
      sessionId: string
      prompt?: { itemId: string; expectedRevision: number }
    }[] = []
    const callbackSessions: string[] = []

    const storelessHost: InlineChatApprovalWatchdogHost = {
      getSessionSubscriberCount: () => 0,
      cancel: () =>
        Promise.resolve({
          ok: true,
          replayed: false,
          fence: 1,
          cursor: { epoch: 'e1', sequence: 1 },
          value: { cancelled: true }
        })
    }
    const storelessWatchdog = createInlineChatApprovalWatchdog({
      getHost: () => storelessHost,
      clock: fake.clock,
      logger: QUIET_LOGGER
    })
    cleanupCallbacks.push(() => storelessWatchdog.dispose())
    storelessWatchdog.onPendingApproval('session-unknown', {
      turnId: 'turn-1',
      itemId: 'item-1',
      expectedRevision: 1
    })
    expect(storelessWatchdog.hasPendingApproval('session-unknown')).toBe(false)

    const host: InlineChatApprovalWatchdogHost = {
      getSessionSubscriberCount: () => subscriberCount,
      deps: {
        store: {
          getRecord: (id) => makeInlineRecord(id)
        }
      },
      cancel: (_caller, params) => {
        cancelPayloads.push({ sessionId: params.envelope.sessionId, prompt: params.prompt })
        if (nextCancelOutcome instanceof Error) {
          return Promise.reject(nextCancelOutcome)
        }
        return Promise.resolve(nextCancelOutcome)
      }
    }

    const watchdog = createInlineChatApprovalWatchdog({
      getHost: () => {
        if (throwOnGetHost) {
          throw new Error('host temporarily unavailable')
        }
        return host
      },
      clock: fake.clock,
      onWatchdogCancelled: (sessionId) => {
        callbackSessions.push(sessionId)
      },
      logger: QUIET_LOGGER
    })
    cleanupCallbacks.push(() => watchdog.dispose())

    // 1. Async subscriber bounce (0 -> 1 -> 0) while isPromptStillPending is in flight.
    let resolveBounce: (stillPending: boolean) => void = () => {}
    const bounceWatchdog = createInlineChatApprovalWatchdog({
      getHost: () => host,
      clock: fake.clock,
      isPromptStillPending: () =>
        new Promise<boolean>((resolve) => {
          resolveBounce = resolve
        }),
      onWatchdogCancelled: (sessionId) => {
        callbackSessions.push(sessionId)
      },
      logger: QUIET_LOGGER
    })
    cleanupCallbacks.push(() => bounceWatchdog.dispose())
    bounceWatchdog.onPendingApproval('session-bounce', {
      turnId: 'turn-1',
      itemId: 'item-bounce',
      expectedRevision: 1
    })
    fake.advanceBy(DEFAULT_INLINE_CHAT_APPROVAL_TIMEOUT_MS)
    subscriberCount = 1
    bounceWatchdog.onSubscriberCountChanged('session-bounce', 1)
    subscriberCount = 0
    bounceWatchdog.onSubscriberCountChanged('session-bounce', 0)
    resolveBounce(true)
    await bounceWatchdog.whenIdle()
    expect(cancelPayloads).toEqual([])
    expect(bounceWatchdog.hasPendingApproval('session-bounce')).toBe(true)
    expect(bounceWatchdog.isTimerArmed('session-bounce')).toBe(true)

    fake.advanceBy(DEFAULT_INLINE_CHAT_APPROVAL_TIMEOUT_MS)
    resolveBounce(true)
    await bounceWatchdog.whenIdle()
    expect(cancelPayloads).toEqual([
      { sessionId: 'session-bounce', prompt: { itemId: 'item-bounce', expectedRevision: 1 } }
    ])
    expect(bounceWatchdog.hasPendingApproval('session-bounce')).toBe(false)

    // 2. Prompt revision replacement resets the 15-minute clock and uses the new revision.
    cancelPayloads.length = 0
    watchdog.onPendingApproval('session-rev', {
      turnId: 'turn-1',
      itemId: 'item-rev',
      expectedRevision: 1
    })
    fake.advanceBy(10 * 60 * 1_000)
    watchdog.onPendingApproval('session-rev', {
      turnId: 'turn-1',
      itemId: 'item-rev',
      expectedRevision: 2
    })
    fake.advanceBy(14 * 60 * 1_000 + 59 * 1_000)
    await watchdog.whenIdle()
    expect(cancelPayloads).toEqual([])
    fake.advanceBy(1_000)
    await watchdog.whenIdle()
    expect(cancelPayloads).toEqual([
      { sessionId: 'session-rev', prompt: { itemId: 'item-rev', expectedRevision: 2 } }
    ])

    // 3. Terminal refusals delete entry and do not re-arm.
    nextCancelOutcome = {
      ok: false,
      refusal: refuse(
        'agent_session_already_resolved',
        { reason: 'promptAlreadyResolved' },
        'already resolved'
      )
    }
    watchdog.onPendingApproval('session-terminal', {
      turnId: 'turn-1',
      itemId: 'item-terminal',
      expectedRevision: 1
    })
    fake.advanceBy(DEFAULT_INLINE_CHAT_APPROVAL_TIMEOUT_MS)
    await watchdog.whenIdle()
    expect(watchdog.hasPendingApproval('session-terminal')).toBe(false)
    expect(watchdog.isTimerArmed('session-terminal')).toBe(false)

    nextCancelOutcome = {
      ok: false,
      refusal: refuse('agent_session_operation_invalid', { reason: 'promptGone' }, 'prompt gone')
    }
    watchdog.onPendingApproval('session-gone', {
      turnId: 'turn-1',
      itemId: 'item-gone',
      expectedRevision: 1
    })
    fake.advanceBy(DEFAULT_INLINE_CHAT_APPROVAL_TIMEOUT_MS)
    await watchdog.whenIdle()
    expect(watchdog.hasPendingApproval('session-gone')).toBe(false)

    // 4. Transient refusal and thrown host/cancel errors re-arm cleanly without unhandled rejection.
    nextCancelOutcome = {
      ok: false,
      refusal: refuse('agent_session_operation_invalid', { reason: 'cancelNotSaved' }, 'retryable')
    }
    watchdog.onPendingApproval('session-transient', {
      turnId: 'turn-1',
      itemId: 'item-transient',
      expectedRevision: 1
    })
    fake.advanceBy(DEFAULT_INLINE_CHAT_APPROVAL_TIMEOUT_MS)
    await watchdog.whenIdle()
    expect(watchdog.hasPendingApproval('session-transient')).toBe(true)
    expect(watchdog.isTimerArmed('session-transient')).toBe(true)

    nextCancelOutcome = new Error('transient cancel exception')
    fake.advanceBy(DEFAULT_INLINE_CHAT_APPROVAL_TIMEOUT_MS)
    await watchdog.whenIdle()
    expect(watchdog.hasPendingApproval('session-transient')).toBe(true)
    expect(watchdog.isTimerArmed('session-transient')).toBe(true)

    throwOnGetHost = true
    fake.advanceBy(DEFAULT_INLINE_CHAT_APPROVAL_TIMEOUT_MS)
    await watchdog.whenIdle()
    throwOnGetHost = false
    watchdog.onSubscriberCountChanged('session-transient', 0)
    expect(watchdog.isTimerArmed('session-transient')).toBe(true)

    // 5. ok: true with cancelled: false deletes entry without invoking onWatchdogCancelled.
    callbackSessions.length = 0
    nextCancelOutcome = {
      ok: true,
      replayed: true,
      fence: 1,
      cursor: { epoch: 'e1', sequence: 2 },
      value: { turnId: 'turn-1', cancelled: false }
    }
    fake.advanceBy(DEFAULT_INLINE_CHAT_APPROVAL_TIMEOUT_MS)
    await watchdog.whenIdle()
    expect(watchdog.hasPendingApproval('session-transient')).toBe(false)
    expect(callbackSessions).toEqual([])
  })

  it('P1-3: never closes a replacement host when the registry host swaps during prepareChatDelete or queued-work withdrawal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orca-ic-p1-3-'))
    workerTempDirs.push(dir)
    const nowMs = DB_CREATED_AT + 120_000
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: deleteOrcaChat reads only these runtime fields.
    const runtime = {
      ensureStructuredAgentSessionHost: async () => {},
      bots: { list: () => [] },
      getOrchestrationDb: () => {
        throw new Error('no orchestration db')
      }
    } as unknown as OrcaRuntimeService

    for (const swapPhase of ['prepareChatDelete', 'queueWithdrawal'] as const) {
      const dbPath = join(dir, `inline-${swapPhase}.db`)
      const client = new InlineChatDbWorkerClient(() =>
        spawnWorkerThread(workerBundlePath, { name: 'orca-inline-chat-db' })
      )
      workerClients.push(client)
      const db = await client.openDatabase(dbPath, { now: () => DB_CREATED_AT })
      const base = makeInlineRecord(`codex-orphan-${swapPhase}`)
      const codexOrphan = {
        ...base,
        provider: 'codex',
        providerHandleChain: [
          {
            ...base.providerHandleChain[0]!,
            linkId: 'link-codex-1',
            handle: codexProviderHandle('019fd532-7c11-7a90-b6de-4e1a2c3d9999')
          }
        ]
      }
      const replacementClose = vi.fn(async () => {
        throw new Error('replacement host close must never be invoked')
      })
      const oldClose = vi.fn(async () => {})
      let swapped = false
      const prepareChatDelete = vi.fn(async () => {
        if (swapPhase === 'prepareChatDelete') {
          swapped = true
          setStructuredAgentSessionHost(replacementHost)
        }
      })
      const withdrawSpy = vi.fn(async () => {})
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: replacement host stub recording forbidden close calls.
      const replacementHost = {
        deps: {
          store: {
            readOnly: false,
            listRecords: () => [],
            getRecord: () => null,
            getConversation: () => null,
            listConversations: () => [],
            getVisibleSessionTabIndex: () => ({ present: true, sessionIds: [] }),
            isSessionUnreadable: () => false
          },
          logger: QUIET_LOGGER
        },
        reads: {
          agentRunning: () => false,
          agentStarting: () => false,
          startWindingDown: () => false
        },
        getSessionTabId: () => null,
        close: replacementClose
      } as unknown as StructuredAgentSessionHost
      const fakeJournal = {
        write: async () => ({ value: { value: null } }),
        markQueueReopen: async () => {},
        queuedMessages: {
          list: async () => {
            if (swapPhase === 'queueWithdrawal') {
              swapped = true
              setStructuredAgentSessionHost(replacementHost)
            }
            return [{ messageId: 'queued-msg-1', state: 'waiting' }]
          },
          withdraw: withdrawSpy
        }
      }
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: loaded tabless Codex orphan host stub exercising real deleteOrcaChat and closeStructuredAgentSessionChild.
      const oldHost = {
        deps: {
          store: {
            readOnly: false,
            listRecords: () => [codexOrphan],
            getRecord: (id: string) => (id === codexOrphan.sessionId ? codexOrphan : null),
            getConversation: () => null,
            listConversations: () => [],
            getVisibleSessionTabIndex: () => ({ present: true, sessionIds: [] }),
            isSessionUnreadable: () => false,
            forgetChat: vi.fn(async () => true)
          },
          adapter: { prepareChatDelete },
          logger: QUIET_LOGGER
        },
        hasSession: (id: string) => id === codexOrphan.sessionId,
        isSessionTabVisible: () => false,
        getSessionTabId: () => null,
        getSessionSubscriberCount: () => 0,
        reads: {
          agentRunning: () => false,
          agentStarting: () => false,
          startWindingDown: () => false
        },
        conversation: async () => ({ journal: fakeJournal }),
        serialize: async (_id: string, work: () => Promise<unknown>) => work(),
        close: oldClose,
        mutations: { removeStatus: vi.fn() }
      } as unknown as StructuredAgentSessionHost

      setStructuredAgentSessionHost(oldHost)
      const warnings: unknown[][] = []
      const res = await sweepOrphanedInlineChatSessions({
        inlineChatDb: db,
        deleteSession: (sessionId, fence) => deleteOrcaChat(runtime, sessionId, fence),
        now: () => nowMs,
        logger: { warn: (...args: unknown[]) => warnings.push(args) }
      })
      expect(warnings.filter((args) => String(args[0]).includes('threw'))).toEqual([])
      expect(swapped).toBe(true)
      expect(res.sweptSessionIds).toEqual([])
      expect(replacementClose).not.toHaveBeenCalled()
      expect(oldClose).not.toHaveBeenCalled()
      if (swapPhase === 'queueWithdrawal') {
        expect(withdrawSpy).not.toHaveBeenCalled()
        expect(prepareChatDelete).not.toHaveBeenCalled()
      } else {
        expect(prepareChatDelete).toHaveBeenCalledTimes(1)
      }
      setStructuredAgentSessionHost(replacementHost)
      const direct = await closeStructuredAgentSessionChild(codexOrphan.sessionId, {
        runtime,
        expectedHost: oldHost
      })
      expect(direct.stopped).toBe(false)
      expect(direct.closeAttempted).toBe(false)
      expect(replacementClose).not.toHaveBeenCalled()
      await db.close()
    }
  })

  it('P2-10: aborts create, fork, and branch inside ensureHost and pre-commit prep, closes prepared fork resources, and keeps the shared DB worker healthy', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orca-ic-p2-10-'))
    workerTempDirs.push(dir)
    const dbPath = join(dir, 'inline-chats.db')
    const client = new InlineChatDbWorkerClient(() =>
      spawnWorkerThread(workerBundlePath, { name: 'orca-inline-chat-db' })
    )
    workerClients.push(client)
    const db = await client.openDatabase(dbPath, { now: () => DB_CREATED_AT })
    const seeded = await db.createAnchorAndThread(makeAnchorInput(5), {
      sessionId: 'source-sess-1',
      forkKind: 'root',
      originWorkspaceId: `folder::${dir}`,
      originWorktreeIdentityKey: 'wt2:local:folder-1',
      title: 'Source thread'
    })
    const sourceRecord = makeInlineRecord('source-sess-1')
    const preparedClose = vi.fn(async () => {})
    const commitSpy = vi.fn(async () => ({ ok: true, replayed: false }))
    commitCreateState.override = commitSpy

    let serializeEntered = false
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: minimal host fixture for create/fork/branch abort checks.
    const host = {
      deps: {
        store: {
          getRecord: (id: string) => (id === 'source-sess-1' ? sourceRecord : null),
          getConversation: () => null
        },
        journalDatabase: { stateDirectory: dir }
      },
      serializeCreateIntent: async (_k: string, _e: unknown, work: () => Promise<unknown>) => {
        serializeEntered = true
        return work()
      },
      journalReads: async () => ({
        contextFloor: async () => null,
        canonicalItemId: async (id: string) => id,
        visitItems: async () => {},
        input: async () => ({ results: [] })
      })
    } as unknown as StructuredAgentSessionHost

    const makeCtx = (
      ensureHost: () => Promise<StructuredAgentSessionHost>
    ): InlineChatServiceMutationContext => {
      const worktreeId = `folder::${dir}`
      const folderRepo = { id: 'folder', path: dir, kind: 'folder' }
      const storeStub = {
        getRepos: () => [folderRepo],
        getRepo: (id: string) => (id === 'folder' ? folderRepo : undefined),
        getWorktreeMeta: () => undefined,
        getSettings: () => ({})
      }
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: local folder runtime fixture for service abort regression.
      const runtime = {
        resolveRuntimeFileTarget: async () => ({
          route: { kind: 'local' },
          executionHostId: 'local',
          worktree: {
            id: worktreeId,
            repoId: 'folder',
            path: dir,
            identity: { key: 'wt2:local:folder-1' }
          }
        }),
        requireStore: () => storeStub,
        store: storeStub
      } as unknown as OrcaRuntimeService
      const bridge = createInlineChatSessionBridge({
        runtime,
        ensureHost,
        db,
        logger: QUIET_LOGGER,
        now: () => DB_CREATED_AT + 1_000
      })
      return {
        runtime,
        platform: process.platform,
        eventBus: new InlineChatEventBus(),
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: folder workspace skips git repo identity lookup.
        repoIdentityResolver: {} as never,
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: minimal turn-context controller stub.
        turnContextController: {
          setInstructionsForThread: () => {},
          forgetSession: () => {},
          clearSession: () => {}
        } as never,
        requireWritableDb: async () => db,
        ensureHost,
        ensureSessionBridge: () => bridge,
        metadataContext: () => ({
          host: null,
          openedStore: null,
          domainDbPath: null,
          sqliteAvailable: true,
          liveStates: new Map(),
          logger: QUIET_LOGGER
        }),
        forgetSession: vi.fn()
      }
    }

    // 1. Create aborted inside ensureHost.
    const createCtrl = new AbortController()
    await expect(
      createInlineChatAnchorOrThread(
        makeCtx(async () => {
          createCtrl.abort()
          return host
        }),
        {
          anchorId: seeded.anchor.id,
          worktree: `folder::${dir}`,
          agent: 'claude',
          clientOperationId: 'abort-create'
        },
        undefined,
        createCtrl.signal
      )
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(serializeEntered).toBe(false)
    expect(commitSpy).not.toHaveBeenCalled()

    // 2. Fork aborted inside ensureHost and during prepareCreate (closes prepared resources).
    const forkEnsureCtrl = new AbortController()
    await expect(
      forkInlineChatServiceThread(
        makeCtx(async () => {
          forkEnsureCtrl.abort()
          return host
        }),
        {
          worktree: `folder::${dir}`,
          sourceThreadId: seeded.thread.id,
          throughItemId: 'item-1',
          clientOperationId: 'abort-fork-1'
        },
        undefined,
        forkEnsureCtrl.signal
      )
    ).rejects.toMatchObject({ name: 'AbortError' })

    const forkPrepCtrl = new AbortController()
    prepareCreateState.override = async () => {
      forkPrepCtrl.abort()
      return { host, attachParams: { fork: { prepared: { close: preparedClose } } }, tab: null }
    }
    await expect(
      forkInlineChatServiceThread(
        makeCtx(async () => host),
        {
          worktree: `folder::${dir}`,
          sourceThreadId: seeded.thread.id,
          throughItemId: 'item-1',
          clientOperationId: 'abort-fork-2'
        },
        undefined,
        forkPrepCtrl.signal
      )
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(preparedClose).toHaveBeenCalledTimes(1)
    expect(commitSpy).not.toHaveBeenCalled()

    // 3. Branch aborted inside ensureHost and during readInlineChatBranchSeed.
    const branchEnsureCtrl = new AbortController()
    await expect(
      branchInlineChatServiceThread(
        makeCtx(async () => {
          branchEnsureCtrl.abort()
          return host
        }),
        {
          worktree: `folder::${dir}`,
          sourceThreadId: seeded.thread.id,
          clientOperationId: 'abort-branch-1'
        },
        undefined,
        branchEnsureCtrl.signal
      )
    ).rejects.toMatchObject({ name: 'AbortError' })

    const branchSeedCtrl = new AbortController()
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: host whose journalReads aborts caller signal mid-seed.
    const seedAbortHost = {
      ...host,
      journalReads: async () => {
        branchSeedCtrl.abort()
        return {
          contextFloor: async () => null,
          canonicalItemId: async (id: string) => id,
          visitItems: async () => {},
          input: async () => ({ results: [] })
        }
      }
    } as unknown as StructuredAgentSessionHost
    await expect(
      branchInlineChatServiceThread(
        makeCtx(async () => seedAbortHost),
        {
          worktree: `folder::${dir}`,
          sourceThreadId: seeded.thread.id,
          clientOperationId: 'abort-branch-2'
        },
        undefined,
        branchSeedCtrl.signal
      )
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(commitSpy).not.toHaveBeenCalled()
    expect(await db.listThreadsForAnchor(seeded.anchor.id)).toHaveLength(1)

    // 4. Shared DB worker stays healthy for subsequent operations.
    expect((await db.renameThread(seeded.thread.id, 'Still Healthy'))?.title).toBe('Still Healthy')
    await db.close()
  })

  it('Stage 1 R14 P1-1d: derived protected tab blocks ordinary founding while allowing inline-chat background founding', async () => {
    await withR14TabStore(
      undefined,
      async ({ db, openStore, chats: { e }, derivedTab, req, refusal, taken }) => {
        const tabE = derivedTab(e)
        db.exec(`INSERT INTO agent_session_tabs VALUES ('${tabE}',X'FFFE',0)`)
        const store = openStore()
        const sql = `SELECT hex(CAST(session_id AS BLOB)) AS h FROM agent_session_tabs WHERE tab_id='${tabE}'`
        const r1 = await refusal(() => store.founding.prepare(req(e, 'ord-p')))
        const r2 = await refusal(() => store.founding.commit(req(e, 'ord-c')))
        const ok = await store.founding.commit(req(e, 'inl-c', undefined, 'inline-chat'))
        expect([
          r1,
          r2,
          ok.disposition,
          store.isSessionInBackground(e),
          db.prepare(sql).get()?.h
        ]).toEqual([taken, taken, 'created', true, 'FFFE'])
      }
    )
  })
})
