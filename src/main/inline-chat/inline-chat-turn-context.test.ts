import { afterEach, describe, expect, it } from 'vitest'
import type { AgentJournalSubmission } from '../../shared/agent-session/journal/agent-session-journal-types'
import { AGENT_JOURNAL_THREAD_SCOPE } from '../../shared/agent-session/journal/agent-session-journal-types'
import type { AgentSessionRecord } from '../../shared/agent-session/lifecycle/agent-session-record'
import type { AgentSessionProviderHandleLink } from '../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle'
import { withR14TabStore } from './inline-chat-git-rename-tracker.test-fixture'
import { agentSessionInstructionsContext } from '../runtime/agent-session/records/agent-session-instructions-receipt'
import { structuredAgentSessionRideAlong } from '../native-chat/agent-session-wire/structured-agent-session-ride-along'
import type { InlineChatDatabaseClient } from './db-worker/inline-chat-db-client-interface'
import {
  closeInlineChatDbStores,
  openInProcessInlineChatDatabase
} from './db-worker/inline-chat-db-worker.test-fixture'
import {
  buildInlineChatDeliveredInstructionsContext,
  computeInlineChatAnchorInstructionsKey,
  computeInlineChatInstructionsKey,
  createInlineChatTurnContext,
  deriveInlineChatInitialTitle,
  evaluateInlineChatInstructionsDelivery,
  extractActiveChainHeadHandleRootId,
  isUnreplacedSingleRootChain,
  parseInlineChatDeliveredInstructionsContext,
  parseInlineChatSeedContext,
  routeStructuredAgentSessionTurnContext,
  serializeInlineChatDeliveredInstructionsContext,
  type InlineChatInstructionsDeliveryInput
} from './inline-chat-turn-context'
import {
  claudeCtx,
  claudeLink,
  COMMIT_A,
  COMMIT_B,
  createRootThread,
  EMPTY_PREDICATES,
  emptyReadItems,
  imageUserMessage,
  LINES_SHA,
  makeBotStubTurnContext,
  makeBotWiringHostHarness,
  makeBusyDbView,
  makeReadOnlyDbView,
  makeReanchorInput,
  makeRecord,
  openTempSessionJournal,
  readPersistedContext,
  SAMPLE_SEED_CONTEXT_JSON,
  textUserMessage
} from './inline-chat-turn-context.test-fixture'

const openDatabases: { dispose: () => Promise<void> }[] = []

afterEach(async () => {
  await Promise.all(openDatabases.splice(0).map((entry) => entry.dispose()))
  closeInlineChatDbStores()
})

async function openMemoryDb(): Promise<InlineChatDatabaseClient> {
  const { client, db } = await openInProcessInlineChatDatabase(':memory:', {
    now: () => 1_700_000_000_000
  })
  openDatabases.push({
    dispose: async () => {
      await db.close()
      client.dispose()
    }
  })
  return db
}

describe('inline-chat-turn-context state machine', () => {
  it('computes fixed 64-hex SHA-256 keys invariant to smooth promotion and trunk keep-alive but sensitive to semantic changes', async () => {
    const db = await openMemoryDb()
    const created = await createRootThread(db, 'sess_promote_0001', {
      anchorKind: 'uncommitted',
      uncommittedSource: 'working-tree',
      originCommitSha: null,
      originCommitSubject: null,
      originCommitTimestamp: null,
      baseCommitSha: COMMIT_A,
      ownerWorktreeKey: 'wt2:wt-1'
    })

    const beforeKey = computeInlineChatAnchorInstructionsKey(created.anchor, created.thread)
    expect(beforeKey).toMatch(/^[0-9a-f]{64}$/)

    // Smooth promotion keeps anchorId, range, file path, selectedLinesSha256, and reanchorEpoch.
    const promoted = await db.promoteUncommittedAnchor({
      anchorId: created.anchor.id,
      originCommitSha: COMMIT_B,
      originCommitSubject: 'feat: commit work',
      originCommitTimestamp: 1_700_000_500,
      anchorFilePath: created.anchor.anchorFilePath,
      startLine: created.anchor.startLine,
      startCol: created.anchor.startCol,
      endLine: created.anchor.endLine,
      endCol: created.anchor.endCol,
      remoteKeys: ['git-remote:github.com/org/demo']
    })
    expect(promoted).not.toBeNull()
    expect(computeInlineChatAnchorInstructionsKey(promoted!.anchor, created.thread)).toBe(beforeKey)

    // Silent trunk keep-alive only touches tracking rows, never altering instructionsKey.
    await db.upsertTrunkTracking(
      {
        anchorId: created.anchor.id,
        repoCommonDirKey: '/repos/demo/.git',
        branchRef: 'refs/heads/main',
        trackingCommitSha: COMMIT_B,
        trackingFilePath: 'src/app.ts',
        trackingStartLine: 20,
        trackingEndLine: 22
      },
      EMPTY_PREDICATES
    )
    const afterKeepAlive = (await db.getAnchorById(created.anchor.id))!
    expect(computeInlineChatAnchorInstructionsKey(afterKeepAlive, created.thread)).toBe(beforeKey)
    expect(
      computeInlineChatAnchorInstructionsKey(afterKeepAlive, created.thread, 'unanchored')
    ).not.toBe(beforeKey)

    // Manual reanchor increments reanchorEpoch and changes instructionsKey.
    const reanchored = await db.reanchorAnchor(
      makeReanchorInput(created.anchor.id, 'src/app.ts', 'const nextTotal = items.length')
    )
    expect(reanchored).not.toBeNull()
    expect(computeInlineChatAnchorInstructionsKey(reanchored!.anchor, created.thread)).not.toBe(
      beforeKey
    )

    // Length-safe JSON array serialization prevents delimiter-injection collisions.
    const baseKeyInput = {
      statusKind: 'anchored' as const,
      startLine: 1,
      startCol: 1,
      endLine: 1,
      endCol: 2,
      selectedLinesSha256: LINES_SHA,
      reanchorEpoch: 0,
      seedContextHash: ''
    }
    expect(
      computeInlineChatInstructionsKey({ ...baseKeyInput, anchorId: 'a|b', anchorFilePath: 'c' })
    ).not.toBe(
      computeInlineChatInstructionsKey({ ...baseKeyInput, anchorId: 'a', anchorFilePath: 'b|c' })
    )
  })

  it('safely extracts active chain head handleRootId and verifies single unreplaced root chains', () => {
    expect(extractActiveChainHeadHandleRootId([])).toBeNull()
    expect(extractActiveChainHeadHandleRootId(null)).toBeNull()
    expect(extractActiveChainHeadHandleRootId(undefined)).toBeNull()
    expect(isUnreplacedSingleRootChain([])).toBe(false)

    const first = claudeLink('link-1', 'sess-root-1', 'created', 1)
    const resumed = claudeLink('link-1b', 'sess-root-1', 'resumed', 2)
    const forked: AgentSessionProviderHandleLink = {
      ...claudeLink('link-2', 'sess-root-2', 'forked', 2),
      forkedFromKey: 'claude:["sess-root-1",null]'
    }
    const replaced: AgentSessionProviderHandleLink = {
      ...claudeLink('link-3', 'sess-root-3', 'created', 2),
      replaces: {
        reason: 'restore-failed-catch-up',
        key: 'claude:["sess-root-1",null]',
        replacedAt: 2
      }
    }
    const superseded: AgentSessionProviderHandleLink = {
      ...claudeLink('link-4', 'sess-root-4', 'created', 2),
      supersedesKey: 'claude:["sess-root-1",null]'
    }
    expect(extractActiveChainHeadHandleRootId([first])).toBe('claude:"sess-root-1"')
    expect(extractActiveChainHeadHandleRootId([first, forked])).toBe('claude:"sess-root-2"')
    expect([
      isUnreplacedSingleRootChain([first]),
      isUnreplacedSingleRootChain([first, resumed]),
      isUnreplacedSingleRootChain([first, forked]),
      isUnreplacedSingleRootChain([first, replaced]),
      isUnreplacedSingleRootChain([superseded])
    ]).toEqual([true, true, false, false, false])
  })

  it('evaluates every resend, backfill, and skip transition in the pure decision table', () => {
    const keyA = 'a'.repeat(64)
    const keyB = 'b'.repeat(64)
    const base = claudeCtx('claude:"root-x"')
    const decide = (overrides: Partial<InlineChatInstructionsDeliveryInput> = {}) =>
      evaluateInlineChatInstructionsDelivery({
        targetKey: keyA,
        currentContext: base,
        persistedKey: keyA,
        persistedContext: base,
        hostHeldKey: keyA,
        ...overrides
      })

    expect(parseInlineChatDeliveredInstructionsContext('{not-json')).toBeNull()
    expect(decide()).toEqual({ decision: 'skip' })
    const sendCases: [Partial<InlineChatInstructionsDeliveryInput>, string][] = [
      [{ targetKey: keyB }, 'key-mismatch'],
      [{ persistedContext: null }, 'missing-context'],
      [{ currentContext: claudeCtx('claude:"root-x"', { provider: 'codex' }) }, 'provider-changed'],
      [
        { currentContext: claudeCtx('claude:"root-x"', { providerContextBoundary: 'clear-op-1' }) },
        'context-boundary-changed'
      ],
      [
        { currentContext: claudeCtx('claude:"root-x"', { rewind: 'rewind-op-1:completed' }) },
        'rewind-changed'
      ],
      [{ currentContext: claudeCtx('claude:"root-y"') }, 'handle-root-changed'],
      [{ currentContext: claudeCtx(null) }, 'handle-chain-lost'],
      [{ hostHeldKey: keyB }, 'host-held-key-mismatch'],
      [{ persistedContext: claudeCtx(null), hostHeldKey: null }, 'handle-root-changed'],
      [
        { persistedContext: claudeCtx(null), hostHeldKey: null, canBackfillHandleRoot: false },
        'handle-root-changed'
      ],
      [
        {
          persistedContext: claudeCtx(null, { deliveredFence: 1 }),
          hostHeldKey: null,
          canBackfillHandleRoot: true,
          currentHeadMintedAtFence: 2
        },
        'handle-root-changed'
      ],
      [
        {
          persistedContext: claudeCtx(null, { deliveredFence: 1 }),
          currentContext: claudeCtx(null, { deliveredFence: 2 }),
          hostHeldKey: null,
          currentLeaseFence: 2
        },
        'process-fence-changed'
      ]
    ]
    for (const [overrides, reason] of sendCases) {
      expect(decide(overrides)).toEqual({ decision: 'send', reason })
    }
    expect(
      decide({
        persistedContext: claudeCtx(null, { deliveredFence: 1 }),
        hostHeldKey: null,
        canBackfillHandleRoot: true,
        currentHeadMintedAtFence: 1
      })
    ).toEqual({
      decision: 'backfill-handle-root',
      nextContext: claudeCtx('claude:"root-x"', { deliveredFence: 1 })
    })
    expect(
      decide({
        persistedContext: claudeCtx(null, { deliveredFence: 1 }),
        currentContext: claudeCtx(null, { deliveredFence: 1 }),
        hostHeldKey: null,
        currentLeaseFence: 1
      })
    ).toEqual({ decision: 'skip' })
    // native-fork: inherits keyA + forked head root Z while host record instructionsKey is still null -> skip.
    expect(
      decide({
        persistedContext: claudeCtx('claude:"root-z"'),
        currentContext: claudeCtx('claude:"root-z"'),
        hostHeldKey: null
      })
    ).toEqual({ decision: 'skip' })
  })

  it('derives <=60-char initial title cleanly from user message text', () => {
    expect(deriveInlineChatInitialTitle(textUserMessage('   Why\n\tdoes   this fail?  '))).toBe(
      'Why does this fail?'
    )
    const longPrompt = 'Explain '.repeat(12)
    const derived = deriveInlineChatInitialTitle(textUserMessage(longPrompt))
    expect(derived).not.toBeNull()
    expect([...derived!].length).toBeLessThanOrEqual(60)
    expect(deriveInlineChatInitialTitle(textUserMessage('   \n  '))).toBeNull()
  })
})

describe('createInlineChatTurnContext and routeStructuredAgentSessionTurnContext', () => {
  it('delivers prompt on plan and launchUpdate, persists receipt, lazily backfills null->X, resends on X->Y, and skips on native-fork', async () => {
    const db = await openMemoryDb()
    const created = await createRootThread(db, 'sess_inline_0001', {}, SAMPLE_SEED_CONTEXT_JSON)
    const records = new Map<string, AgentSessionRecord>([
      ['sess_inline_0001', makeRecord({ sessionId: 'sess_inline_0001', providerHandleChain: [] })]
    ])
    const turnContext = createInlineChatTurnContext({
      getRecord: (id) => records.get(id) ?? null,
      getDatabase: () => db,
      now: () => 1_700_000_100_000
    })

    // P1-B: launchedInstructions is always null synchronously.
    expect(turnContext.launchedInstructions?.('sess_inline_0001')).toBeNull()

    // Turn 1 via launchUpdate (image attachment send) delivers full read-only instructions, anchor selection, and seed context.
    const launchPlan = await turnContext.launchUpdate!(
      'sess_inline_0001',
      imageUserMessage('Inspect this screenshot'),
      null
    )
    expect(launchPlan).not.toBeNull()
    expect(launchPlan!.instructionsKey).toMatch(/^[0-9a-f]{64}$/)
    expect(launchPlan!.text).toContain('Default to read-only Q&A')
    expect(launchPlan!.text).toContain('<inline_chat_context>')
    expect(launchPlan!.text).toContain('const total = items.length')
    expect(launchPlan!.text).toContain('<referenced_prior_conversation read_only="true">')

    // Receipt written before chain link forged -> persisted handleRootId is null with deliveredFence 1.
    launchPlan!.given({ instructionsRecorded: true })
    expect((await db.getThreadBySessionId('sess_inline_0001'))!.deliveredInstructionsKey).toBe(
      launchPlan!.instructionsKey
    )
    expect(await readPersistedContext(db, 'sess_inline_0001')).toEqual(
      claudeCtx(null, { deliveredFence: 1 })
    )

    // Provider mints [firstLink(root-x)] at same fence 1 -> Turn 2 lazily backfills handleRootId without resending.
    records.set(
      'sess_inline_0001',
      makeRecord({
        sessionId: 'sess_inline_0001',
        providerHandleChain: [claudeLink('link-x', 'root-x', 'created', 1)]
      })
    )
    expect(
      await turnContext.plan('sess_inline_0001', textUserMessage('Follow up'), null)
    ).toBeNull()
    expect(await readPersistedContext(db, 'sess_inline_0001')).toEqual(
      claudeCtx('claude:"root-x"', { deliveredFence: 1 })
    )

    // Resume fails and starts brand-new underlying session Y -> Turn 3 forces resend and updates handleRootId to Y.
    records.set(
      'sess_inline_0001',
      makeRecord(
        {
          sessionId: 'sess_inline_0001',
          providerHandleChain: [claudeLink('link-y', 'root-y', 'created', 2)]
        },
        2
      )
    )
    const turn3Plan = await turnContext.plan(
      'sess_inline_0001',
      textUserMessage('After resume failure'),
      launchPlan!.instructionsKey
    )
    expect(turn3Plan?.instructionsKey).toBe(launchPlan!.instructionsKey)
    turn3Plan!.given({ instructionsRecorded: true })
    expect(await readPersistedContext(db, 'sess_inline_0001')).toEqual(
      claudeCtx('claude:"root-y"', { deliveredFence: 2 })
    )

    // native-fork child inherits deliveredInstructionsKey + forked head root Z -> Turn 1 skips resend.
    const forkedRecord = makeRecord({
      sessionId: 'sess_inline_fork_1',
      providerHandleChain: [claudeLink('link-z', 'root-z')]
    })
    records.set('sess_inline_fork_1', forkedRecord)
    const forkedKey = computeInlineChatAnchorInstructionsKey(created.anchor, {
      seedContextJson: null
    })
    await db.createThreadOnAnchor(created.anchor.id, {
      sessionId: 'sess_inline_fork_1',
      parentThreadId: created.thread.id,
      forkKind: 'native-fork',
      originWorkspaceId: 'ws-1',
      originWorktreeIdentityKey: 'wt2:wt-1',
      deliveredInstructionsKey: forkedKey,
      deliveredInstructionsContext: serializeInlineChatDeliveredInstructionsContext(
        buildInlineChatDeliveredInstructionsContext(forkedRecord)
      )
    })
    expect(
      await turnContext.plan('sess_inline_fork_1', textUserMessage('Branch question'), null)
    ).toBeNull()
  })

  it('persists handleRootId on same-turn P1-beta chain forge when instructionsRecorded is false, but refuses stale-fence writes', async () => {
    const db = await openMemoryDb()
    const sid = 'sess_midturn_001'
    await createRootThread(db, sid)
    let record = makeRecord({ sessionId: sid, providerHandleChain: [] })
    const setChain = (providerHandleChain: AgentSessionProviderHandleLink[], fence = 1) => {
      record = makeRecord({ sessionId: sid, providerHandleChain }, fence)
    }
    const turnContext = createInlineChatTurnContext({
      getRecord: (id) => (id === sid ? record : null),
      getDatabase: () => db
    })

    // Stale-fence failure with instructionsRecorded=false must NOT persist.
    const planAttempt1 = await turnContext.plan(sid, textUserMessage('First try'), null)
    expect(planAttempt1).not.toBeNull()
    setChain([claudeLink('link-stale', 'root-stale', 'created', 2)], 2)
    planAttempt1!.given({ instructionsRecorded: false })
    expect((await db.getThreadBySessionId(sid))!.deliveredInstructionsKey).toBeNull()

    // Reset to empty chain at fence 3; chain forges during Turn 1 at the same live fence 3.
    setChain([], 3)
    const planAttempt2 = await turnContext.plan(sid, textUserMessage('Second try'), null)
    expect(planAttempt2).not.toBeNull()
    setChain([claudeLink('link-mid', 'root-mid', 'created', 3)], 3)
    planAttempt2!.given({ instructionsRecorded: false })

    expect((await db.getThreadBySessionId(sid))!.deliveredInstructionsKey).toBe(
      planAttempt2!.instructionsKey
    )
    expect(await readPersistedContext(db, sid)).toEqual(
      claudeCtx('claude:"root-mid"', { deliveredFence: 3 })
    )
    // Turn 2 skips resend even though host record instructionsKey stayed null.
    expect(await turnContext.plan(sid, textUserMessage('Turn 2'), null)).toBeNull()

    // P1: given({ instructionsRecorded: true }) must still refuse persistence on fence bump or handle transition Y -> Z.
    const linkY = claudeLink('link-y', 'root-y', 'created', 4)
    setChain([linkY], 4)
    const planY = await turnContext.plan(sid, textUserMessage('Try on Y'), null)
    expect(planY).not.toBeNull()
    setChain([linkY], 5)
    planY!.given({ instructionsRecorded: true })
    expect(await readPersistedContext(db, sid)).toEqual(
      claudeCtx('claude:"root-mid"', { deliveredFence: 3 })
    )
    setChain([claudeLink('link-z', 'root-z', 'created', 4)], 4)
    planY!.given({ instructionsRecorded: true })
    expect(await readPersistedContext(db, sid)).toEqual(
      claudeCtx('claude:"root-mid"', { deliveredFence: 3 })
    )

    // P1/P2-2: persisted handleRootId === null must force resend on replaces, supersedesKey, or fence mismatch.
    const thread = (await db.getThreadBySessionId(sid))!
    await db.updateThreadDeliveredInstructions(
      thread.id,
      planY!.instructionsKey!,
      serializeInlineChatDeliveredInstructionsContext(claudeCtx(null, { deliveredFence: 4 }))
    )
    const checkResend = async (
      label: string,
      chain: AgentSessionProviderHandleLink[],
      fence: number
    ) => {
      setChain(chain, fence)
      expect(await turnContext.plan(sid, textUserMessage(label), null)).not.toBeNull()
    }
    const replacedLink = {
      ...claudeLink('link-y2', 'root-y2', 'created', 4),
      replaces: {
        reason: 'restore-failed-catch-up' as const,
        key: 'claude:["root-x1",null]',
        replacedAt: 4
      }
    }
    await checkResend(
      'After replaces',
      [claudeLink('link-x1', 'root-x1', 'created', 4), replacedLink],
      4
    )
    await checkResend(
      'After supersedes',
      [
        {
          ...claudeLink('link-y3', 'root-y3', 'created', 4),
          supersedesKey: 'claude:["root-x1",null]'
        }
      ],
      4
    )
    await checkResend('Null after restart', [], 5)
    await checkResend(
      'Minted at fence 5',
      [claudeLink('link-later', 'root-later', 'created', 5)],
      5
    )
    // Same deliveredFence 4 with single unreplaced root minted at fence 4 backfills cleanly.
    setChain([claudeLink('link-same', 'root-same', 'created', 4)], 4)
    expect(await turnContext.plan(sid, textUserMessage('Minted at fence 4'), null)).toBeNull()
    expect(await readPersistedContext(db, sid)).toEqual(
      claudeCtx('claude:"root-same"', { deliveredFence: 4 })
    )
  })

  it('routes all 7 TurnContext callbacks synchronously by record.purpose without leaking inline-chat into bot state', async () => {
    const db = await openMemoryDb()
    await createRootThread(db, 'sess_inline_route')

    const records = new Map<string, AgentSessionRecord>([
      [
        'sess_inline_route',
        makeRecord({
          sessionId: 'sess_inline_route',
          purpose: 'inline-chat',
          providerHandleChain: [claudeLink('link-inline', 'inline-root-1', 'created', 1)]
        })
      ],
      [
        'sess_bot_route',
        makeRecord({
          sessionId: 'sess_bot_route',
          purpose: undefined,
          providerHandleChain: [claudeLink('link-bot', 'bot-root-1', 'created', 1)]
        })
      ]
    ])

    const inlineEvents: string[] = []
    const inlineContext = createInlineChatTurnContext({
      getRecord: (id) => records.get(id) ?? null,
      getDatabase: () => db,
      onHandedOver: (sessionId) => inlineEvents.push(`handedOver:${sessionId}`),
      onTurnEnded: (sessionId, turnId, _readItems, _writeNote, ended) =>
        inlineEvents.push(`turnEnded:${sessionId}:${turnId}:${ended?.outcome ?? 'none'}`),
      onTurnReplied: (sessionId, turnId) => inlineEvents.push(`turnReplied:${sessionId}:${turnId}`)
    })

    const { botEvents, botContext } = makeBotStubTurnContext()

    const router = routeStructuredAgentSessionTurnContext({
      getRecord: (id) => records.get(id) ?? null,
      inlineChat: () => inlineContext,
      fallback: botContext
    })

    const message = textUserMessage('Explain this selection')

    // 1) Inline-chat session: launchedInstructions is null, prompt routes to inline chat, bot state stays completely untouched.
    expect(router.launchedInstructions?.('sess_inline_route')).toBeNull()
    expect(await router.mentions?.('sess_inline_route', message)).toBeNull()
    const inlinePlan = await router.plan('sess_inline_route', message, null, 'cm-1')
    expect(inlinePlan).not.toBeNull()
    expect(inlinePlan!.text).toContain('const total = items.length')
    inlinePlan!.given({ instructionsRecorded: true })
    expect((await db.getThreadBySessionId('sess_inline_route'))!.deliveredInstructionsKey).toBe(
      inlinePlan!.instructionsKey
    )
    expect(
      await router.launchUpdate?.(
        'sess_inline_route',
        imageUserMessage('img'),
        inlinePlan!.instructionsKey
      )
    ).toBeNull()
    router.handedOver?.('sess_inline_route', message)
    router.turnEnded?.('sess_inline_route', 'turn-1', emptyReadItems, undefined, {
      outcome: 'success'
    })
    router.turnReplied?.('sess_inline_route', 'turn-1', emptyReadItems)

    expect(botEvents).toEqual([])
    expect(inlineEvents).toEqual([
      'handedOver:sess_inline_route',
      'turnEnded:sess_inline_route:turn-1:success',
      'turnReplied:sess_inline_route:turn-1'
    ])

    // 2) Ordinary/bot session: all 7 callbacks delegate faithfully to botContext.
    expect(router.launchedInstructions?.('sess_bot_route')).toEqual({
      key: 'bot-launched:sess_bot_route',
      rebuilt: true
    })
    const botPlan = await router.plan('sess_bot_route', message, 'held-k', 'cm-2')
    expect(botPlan?.text).toBe('bot-plan:sess_bot_route:held-k:cm-2')
    botPlan?.given({ instructionsRecorded: true })
    const botLaunch = await router.launchUpdate?.('sess_bot_route', imageUserMessage('img'), null)
    expect(botLaunch?.text).toBe('bot-launch:sess_bot_route:none')
    botLaunch?.given({ instructionsRecorded: false })
    expect(await router.mentions?.('sess_bot_route', message)).toBe('bot-mentions:sess_bot_route')
    router.handedOver?.('sess_bot_route', message)
    router.turnEnded?.('sess_bot_route', 'turn-2', emptyReadItems, undefined, {
      outcome: 'success'
    })
    router.turnReplied?.('sess_bot_route', 'turn-2', emptyReadItems)

    expect(botEvents).toEqual([
      'plan-given:sess_bot_route:true',
      'launch-given:sess_bot_route:false',
      'handedOver:sess_bot_route',
      'turnEnded:sess_bot_route:turn-2:success',
      'turnReplied:sess_bot_route:turn-2'
    ])

    // 3) Absent inline-chat service (e.g. Node 18 without SQLite) degrades safely without leaking to botContext.
    const degradedRouter = routeStructuredAgentSessionTurnContext({
      getRecord: (id) => records.get(id) ?? null,
      inlineChat: () => null,
      fallback: botContext
    })
    expect(degradedRouter.launchedInstructions?.('sess_inline_route')).toBeNull()
    expect(await degradedRouter.plan('sess_inline_route', message, null)).toBeNull()
    expect(
      await degradedRouter.launchUpdate?.('sess_inline_route', imageUserMessage('img'), null)
    ).toBeNull()
    expect(await degradedRouter.mentions?.('sess_inline_route', message)).toBeNull()
    degradedRouter.handedOver?.('sess_inline_route', message)
    degradedRouter.turnEnded?.('sess_inline_route', 'turn-3', emptyReadItems)
    degradedRouter.turnReplied?.('sess_inline_route', 'turn-3', emptyReadItems)
    expect(botEvents).toHaveLength(5)
  })

  it('integrates cleanly with real structuredAgentSessionRideAlong for both text and image-attachment turns', async () => {
    const db = await openMemoryDb()
    await createRootThread(db, 'sess_ride_along')
    const linkRa = claudeLink('link-ra', 'ra-root-1', 'created', 1)
    let record = makeRecord({ sessionId: 'sess_ride_along', providerHandleChain: [linkRa] })
    const turnContext = routeStructuredAgentSessionTurnContext({
      getRecord: (id) => (id === record.sessionId ? record : null),
      inlineChat: createInlineChatTurnContext({
        getRecord: (id) => (id === record.sessionId ? record : null),
        getDatabase: () => db
      })
    })
    const { journal, close: closeJournal } = await openTempSessionJournal(record, linkRa.handle)
    try {
      const submission1: AgentJournalSubmission = {
        clientMessageId: 'cm-img-1',
        fence: 1,
        payloadFingerprint: 'fp-1',
        dispatchState: 'pending',
        providerItemId: null,
        reason: null,
        submittedAt: 1_700_000_000_000,
        resolvedAt: null
      }
      const imageBody = imageUserMessage('What is wrong in this screenshot?')
      const ride1 = structuredAgentSessionRideAlong(
        {
          sessionId: 'sess_ride_along',
          journal,
          turnContext,
          record: () => record,
          recordRanOptions: Object.assign(() => Promise.resolve(), {
            instructions: (key: string | undefined, ctx: string) => {
              if (key === undefined || ctx !== agentSessionInstructionsContext(record)) {
                return Promise.resolve(false)
              }
              record = { ...record, instructionsKey: key }
              return Promise.resolve(true)
            }
          })
        },
        submission1,
        imageBody
      )

      await ride1.claim(1, AGENT_JOURNAL_THREAD_SCOPE)
      const sent1 = ride1.outgoing(imageBody)
      expect(sent1.blocks).toHaveLength(3)
      const firstBlock = sent1.blocks[0]
      if (firstBlock?.type !== 'text') {
        throw new Error(`expected leading text block, got ${firstBlock?.type ?? 'undefined'}`)
      }
      expect(firstBlock.text).toContain('Default to read-only Q&A')
      expect(firstBlock.text).toContain('const total = items.length')
      await ride1.taken(1)
      expect(record.instructionsKey).toMatch(/^[0-9a-f]{64}$/)
      expect((await db.getThreadBySessionId('sess_ride_along'))!.deliveredInstructionsKey).toBe(
        record.instructionsKey
      )

      // Turn 2 with unchanged anchor and context sends the user's message with zero prepended instructions.
      const textBody = textUserMessage('Thanks, any edge cases?')
      const ride2 = structuredAgentSessionRideAlong(
        { sessionId: 'sess_ride_along', journal, turnContext, record: () => record },
        { ...submission1, clientMessageId: 'cm-text-2' },
        textBody
      )
      await ride2.claim(1, AGENT_JOURNAL_THREAD_SCOPE)
      expect(ride2.outgoing(textBody)).toEqual(textBody)
    } finally {
      await closeJournal()
    }
  })

  it('retries resolveAnchorState on concurrent reanchor, degrades on DB read errors, forwards message/clientMessageId, and preserves botStructuredSessionWiring readOnlySession', async () => {
    const db = await openMemoryDb()
    const created = await createRootThread(db, 'sess_live_state', {}, '{malformed-seed-json')
    expect(parseInlineChatSeedContext('{malformed-seed-json')).toBeNull()
    let record = makeRecord({ sessionId: 'sess_live_state', providerHandleChain: [] })
    let resolveMode:
      | 'diff-left'
      | 'reanchor-once-during-await'
      | 'churn-every-await'
      | 'delete-during-await' = 'diff-left'
    const seenResolveCalls: string[] = []
    let churnCounter = 0
    const turnContext = createInlineChatTurnContext({
      getRecord: (id) => (id === record.sessionId ? record : null),
      getDatabase: () => db,
      resolveAnchorState: async ({ anchor, message, clientMessageId }) => {
        await Promise.resolve()
        const firstText = message.blocks[0]?.type === 'text' ? message.blocks[0].text : ''
        seenResolveCalls.push(`${anchor.anchorFilePath}:${clientMessageId ?? 'none'}:${firstText}`)
        if (resolveMode === 'reanchor-once-during-await') {
          if (anchor.anchorFilePath === 'src/app.ts') {
            await db.reanchorAnchor(
              makeReanchorInput(anchor.id, 'src/renamed.ts', 'const refreshed = true')
            )
            // Stale pre-rename status must NOT be paired with src/renamed.ts.
            return {
              resolution: { kind: 'unanchored', reason: 'modified-in-commit' },
              isDiffOriginalSide: true,
              currentHeadSha: COMMIT_B
            }
          }
          return {
            resolution: {
              kind: 'anchored',
              currentStartLine: 15,
              currentStartCol: 1,
              currentEndLine: 17,
              currentEndCol: 18
            },
            currentHeadSha: COMMIT_B
          }
        }
        if (resolveMode === 'churn-every-await') {
          churnCounter += 1
          await db.reanchorAnchor(
            makeReanchorInput(
              anchor.id,
              `src/churn-${churnCounter}.ts`,
              `const churn = ${churnCounter}`
            )
          )
          return {
            resolution: { kind: 'unanchored', reason: 'modified-in-commit' },
            isDiffOriginalSide: true,
            currentHeadSha: COMMIT_B
          }
        }
        if (resolveMode === 'delete-during-await') {
          await db.deleteThreadBySessionId('sess_live_state')
          return null
        }
        return {
          resolution: {
            kind: 'anchored',
            currentStartLine: 14,
            currentStartCol: 1,
            currentEndLine: 16,
            currentEndCol: 18
          },
          isDiffOriginalSide: true,
          currentHeadSha: COMMIT_B
        }
      }
    })

    // Malformed seed_context_json degrades cleanly and message/clientMessageId forward into resolveAnchorState.
    const turn1 = await turnContext.plan(
      'sess_live_state',
      textUserMessage('Check diff left'),
      null,
      'cm-live-1'
    )
    expect(turn1).not.toBeNull()
    expect(turn1!.text).toContain('Diff-Left snapshot')
    expect(turn1!.text).toContain('L14:1-L16:18 (originally L10:1-L12:18)')
    expect(turn1!.text).not.toContain('<referenced_prior_conversation')
    expect(seenResolveCalls).toEqual(['src/app.ts:cm-live-1:Check diff left'])
    turn1!.given({ instructionsRecorded: true })

    // Read-only DB handles backfill-handle-root without throwing; throwing DB reads degrade to null with warning.
    record = { ...record, providerHandleChain: [claudeLink('link-ro', 'root-ro')] }
    const readOnlyTurnContext = createInlineChatTurnContext({
      getRecord: (id) => (id === record.sessionId ? record : null),
      getDatabase: () => makeReadOnlyDbView(db)
    })
    expect(
      await readOnlyTurnContext.plan('sess_live_state', textUserMessage('Backfill on RO'), null)
    ).toBeNull()

    const busyWarnings: string[] = []
    const busyTurnContext = createInlineChatTurnContext({
      getRecord: (id) => (id === record.sessionId ? record : null),
      getDatabase: () => makeBusyDbView(),
      logger: { warn: (msg) => void busyWarnings.push(msg) }
    })
    expect(
      await busyTurnContext.plan('sess_live_state', textUserMessage('Transient busy'), null)
    ).toBeNull()
    expect(busyWarnings).toHaveLength(1)

    // P2-1: concurrent reanchor during await retries resolveAnchorState once against src/renamed.ts (no stale unanchored status).
    seenResolveCalls.length = 0
    resolveMode = 'reanchor-once-during-await'
    const turn2 = await turnContext.plan(
      'sess_live_state',
      textUserMessage('Did anchor rename?'),
      turn1!.instructionsKey,
      'cm-live-2'
    )
    expect(turn2).not.toBeNull()
    expect(turn2!.instructionsKey).not.toBe(turn1!.instructionsKey)
    expect(seenResolveCalls).toEqual([
      'src/app.ts:cm-live-2:Did anchor rename?',
      'src/renamed.ts:cm-live-2:Did anchor rename?'
    ])
    expect(turn2!.text).toContain('File: src/renamed.ts')
    expect(turn2!.text).toContain('const refreshed = true')
    expect(turn2!.text).toContain('Status: anchored')
    expect(turn2!.text).not.toContain('Unanchored snapshot (modified-in-commit)')
    expect(turn2!.text).not.toContain('Diff-Left snapshot')

    // Continuous churn across retry drops stale view fields and falls back to defaultInlineChatAnchorResolution.
    resolveMode = 'churn-every-await'
    const turn3 = await turnContext.plan(
      'sess_live_state',
      textUserMessage('Churning'),
      turn2!.instructionsKey
    )
    expect(turn3).not.toBeNull()
    expect(turn3!.text).toContain('File: src/churn-2.ts')
    expect(turn3!.text).toContain('Status: anchored')
    expect(turn3!.text).not.toContain('Diff-Left snapshot')
    expect(turn3!.text).not.toContain('Unanchored snapshot')

    // Concurrent deletion during await resolveAnchorState returns null safely.
    resolveMode = 'delete-during-await'
    expect(await turnContext.plan('sess_live_state', textUserMessage('Deleted'), null)).toBeNull()
    expect(await db.getAnchorById(created.anchor.id)).toBeNull()

    // Real botStructuredSessionWiring spread + router preserves readOnlySession and handles throwing inlineChat getter safely.
    const { hostDeps, botHandedOver, botEnded, botReplied } = makeBotWiringHostHarness(
      (id) => (id === record.sessionId ? record : null),
      () => {
        throw new Error('sqlite unavailable')
      }
    )

    expect(hostDeps.readOnlySession('sess_look_bot')).toBe('look-around')
    expect(hostDeps.readOnlySession('sess_live_state')).toBeNull()
    expect(hostDeps.turnContext.launchedInstructions?.('sess_live_state')).toBeNull()
    expect(
      await hostDeps.turnContext.plan('sess_live_state', textUserMessage('Safe fail'), null)
    ).toBeNull()
    hostDeps.turnContext.handedOver?.('sess_live_state', textUserMessage('Inline'))
    hostDeps.turnContext.turnEnded?.('sess_live_state', 't-inline', emptyReadItems)
    hostDeps.turnContext.turnReplied?.('sess_live_state', 't-inline', emptyReadItems)
    expect(botHandedOver).toEqual([])
    expect(botEnded).toEqual([])
    expect(botReplied).toEqual([])

    hostDeps.turnContext.handedOver?.('sess_look_bot', textUserMessage('Bot'))
    hostDeps.turnContext.turnEnded?.('sess_look_bot', 't-bot', emptyReadItems)
    hostDeps.turnContext.turnReplied?.('sess_look_bot', 't-bot', emptyReadItems)
    expect(botHandedOver).toEqual(['sess_look_bot'])
    expect(botEnded).toEqual(['sess_look_bot'])
    expect(botReplied).toEqual(['sess_look_bot:t-bot'])
  })

  it('Stage 1 R14 P1-1c: duplicate session_id across two tab_ids protects both rows from overwrite/deletion while allowing unrelated writes', async () => {
    await withR14TabStore(
      undefined,
      async ({ db, openStore, chats: { a, c, e }, req, refusal, taken, mayHold, unverified }) => {
        db.exec(`INSERT INTO agent_session_tabs VALUES ('tab-1','${a}',0),('tab-2','${a}',1)`)
        const store = openStore()
        for (const t of ['tab-2', 'tab-1']) {
          const r1 = await refusal(() => store.setSessionTabVisibility(c, true, t))
          const r2 = await refusal(() => store.reserveOwner(req(e, t, t)))
          expect([r1, r2]).toEqual([taken, taken])
        }
        await store.setSessionTabVisibility(a, false)
        await store.setSessionTabVisibility(c, true, 'tab-c')
        const rows = db
          .prepare("SELECT tab_id||':'||session_id AS s FROM agent_session_tabs ORDER BY tab_id")
          .all()
          .map((r) => r.s)
        expect([rows, mayHold(db, a)]).toEqual([[`tab-1:${a}`, `tab-2:${a}`, `tab-c:${c}`], true])
        await unverified(openStore())
      }
    )
  })
})
