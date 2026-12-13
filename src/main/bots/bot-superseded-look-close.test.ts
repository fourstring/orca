import { afterEach, expect, it, vi } from 'vitest'
import { applyAgentSessionStatusEvent } from '../../shared/agent-session/view/agent-session-status-snapshot-fold'
import type { AgentSessionStatusSummary } from '../../shared/agent-session/agent-session-wire'
import { usageLimitStops } from '../../shared/bots/bot-usage-limit-stop'
import {
  HOST_TEST_NOW as NOW,
  HOST_TEST_SESSION as LOOK
} from '../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import {
  createQueuedMessageTestRig,
  type QueuedMessageTestRig
} from '../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig.test-fixture'
import { eventually } from '../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig-provider.test-fixture'
import { appendUsageLimitedTurn } from '../native-chat/agent-session-wire/host/testing/structured-agent-session-usage-limited-turn.test-fixture'
import { isUsageLimitChatOpen } from '../native-chat/agent-session-wire/recovery/structured-agent-session-usage-limit-disposition'
import { setStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import {
  captureStructuredSessionSurface,
  retireCapturedStructuredSessionSurface
} from '../runtime/agent-session/lifecycle/structured-agent-session-close'
import {
  closeStructuredSessionsForWorktree,
  createStructuredSweepProgress,
  retireStructuredSessionTabsForWorktree
} from '../runtime/workspaces/removal/structured-session-worktree-teardown'
import { supersededLimitedLooks } from './bot-look-around-failures'
import { closeSupersededLook } from './bot-superseded-look-close'

const RESET = NOW + 24 * 60 * 60_000
let rig: QueuedMessageTestRig | undefined
afterEach(async () => rig?.dispose())

it.each([true, false])(
  'a look a later finished look superseded leaves every reader without its stop (loaded: %s)',
  async (loaded) => {
    rig = await createQueuedMessageTestRig({
      usageLimitAutoContinue: {
        isEnabled: () => true,
        isWorkspaceAsleep: () => false,
        subscribe: () => () => {}
      }
    })
    const { host, store } = rig
    await eventually(() =>
      expect(host.collaboratorsForTests().sessions.get(LOOK)?.child?.phase).toBe('ready')
    )
    // A client's feed, folded as the desktop's and the phone's are.
    const feed = new Map<string, AgentSessionStatusSummary>()
    host.subscribeStatus({ id: 'reader', emit: (e) => void applyAgentSessionStatusEvent(feed, e) })
    // A look runs as a background chat, and its account's limit stops it.
    await host.setSessionTabVisibility(LOOK, false, undefined, { background: true })
    const { journal } = await host.conversation(LOOK)
    const fence = store.getRecord(LOOK)!.lease.runtimeFence
    await appendUsageLimitedTurn(journal, { fence, resetsAt: RESET })
    host.collaboratorsForTests().clientDelivery.publishStatus(LOOK)
    await eventually(() => expect(usageLimitStops(feed, NOW)).toHaveLength(1))
    expect((await host.readUsageLimitContinue(LOOK))?.state).toBe('scheduled')
    if (!loaded) {
      await host.close(LOOK, 'evict')
      expect(host.hasSession(LOOK)).toBe(false)
    }

    // The limit lifts early and a later look finishes.
    const runs = [
      {
        sessionId: LOOK,
        startedAt: 1,
        endedAt: 2,
        error: 'limit',
        usageLimited: { resetsAt: RESET }
      },
      { sessionId: 'look-2', startedAt: 3, endedAt: 4 }
    ]
    expect(supersededLimitedLooks(runs)).toEqual([LOOK])
    await closeSupersededLook(host, LOOK)

    await eventually(() => expect(usageLimitStops(feed, NOW)).toEqual([]))
    // Nor does Orca continue it at the reset: only open chats are.
    expect(isUsageLimitChatOpen(store, LOOK)).toBe(false)
  }
)

it('never closes or schedules usage-limit continuation for a purpose inline-chat background session', async () => {
  rig = await createQueuedMessageTestRig({
    attach: { purpose: 'inline-chat' },
    usageLimitAutoContinue: {
      isEnabled: () => true,
      isWorkspaceAsleep: () => false,
      subscribe: () => () => {}
    }
  })
  const { host, store } = rig
  await eventually(() =>
    expect(host.collaboratorsForTests().sessions.get(LOOK)?.child?.phase).toBe('ready')
  )
  await store.backfillBackgroundSessions(() => false)

  expect(store.isSessionInBackground(LOOK)).toBe(true)
  expect(isUsageLimitChatOpen(store, LOOK)).toBe(false)

  await closeSupersededLook(host, LOOK)

  expect(store.isSessionInBackground(LOOK)).toBe(true)
  expect(store.isSessionExplicitlyClosed(LOOK)).toBe(false)
  expect(host.reads.agentsStoppedByQuit()).toEqual([])

  // Worktree teardown stops the live child to release cwd locks while keeping background intact.
  setStructuredAgentSessionHost(host)
  try {
    const sessions = [{ sessionId: LOOK, agent: 'claude' as const }]
    const progress = createStructuredSweepProgress(sessions)
    // Prove the controlled clock keeps teardown deterministic even after 2027-01-15 (NOW + 10_001).
    const realDateNow = vi.spyOn(Date, 'now').mockReturnValue(NOW + 10_001)
    try {
      await closeStructuredSessionsForWorktree(progress, NOW + 10_000, { now: () => NOW })
    } finally {
      realDateNow.mockRestore()
    }
    await retireStructuredSessionTabsForWorktree(sessions)
    expect(progress.closed).toBe(1)
    expect(progress.unstopped).toEqual([])
    expect(host.hasSession(LOOK)).toBe(false)
    expect(store.isSessionInBackground(LOOK)).toBe(true)
    expect(store.isSessionExplicitlyClosed(LOOK)).toBe(false)
    expect(
      await retireCapturedStructuredSessionSurface(
        host,
        LOOK,
        captureStructuredSessionSurface(host, LOOK)
      )
    ).toEqual({ committed: false })
    expect(store.isSessionInBackground(LOOK)).toBe(true)
    expect(store.isSessionExplicitlyClosed(LOOK)).toBe(false)
  } finally {
    setStructuredAgentSessionHost(null)
  }
})
