import { afterEach, describe, expect, it } from 'vitest'
import type {
  AgentSessionCancelResult,
  AgentSessionMutationResult
} from '../../shared/agent-session/agent-session-wire'
import { refuse } from '../../shared/agent-session/failures/agent-session-wire-refusals'
import { agentJournalItemKey } from '../../shared/agent-session/journal/agent-session-journal-item-key'
import { parseAgentSessionOperationTimestamp } from '../../shared/agent-session/lifecycle/operations/agent-session-host-authority'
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
import {
  buildInlineChatWatchdogCancelEnvelope,
  createInlineChatApprovalWatchdog,
  DEFAULT_INLINE_CHAT_APPROVAL_TIMEOUT_MS,
  INLINE_CHAT_APPROVAL_WATCHDOG_CALLER,
  type InlineChatApprovalWatchdogHost,
  type InlineChatPendingApprovalPrompt
} from './inline-chat-lifecycle-maintenance'
import {
  createFakeClock,
  makeInlineRecord,
  QUIET_LOGGER,
  type CleanupRegistry
} from './inline-chat-lifecycle-maintenance.test-fixture'

const cleanupCallbacks: CleanupRegistry = []

afterEach(async () => {
  setStructuredAgentSessionHost(null)
  await cleanupCallbacks
    .splice(0)
    .toReversed()
    .reduce<Promise<void>>((chain, fn) => chain.then(() => fn()), Promise.resolve())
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
})
