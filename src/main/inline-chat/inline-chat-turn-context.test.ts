import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { LOCAL_EXECUTION_HOST_ID } from '../../shared/execution-host/execution-host'
import { localBotHomeFilesystem } from '../bots/bot-home'
import { createBotMemoryRecord } from '../bots/bot-memory-record'
import { botStructuredSessionWiring } from '../bots/bot-structured-session-wiring'
import { NO_BOT_CHAT_JOURNAL } from '../bots/bot-turn-rows'
import type { AgentJournalSubmission } from '../../shared/agent-session/journal/agent-session-journal-types'
import { AGENT_JOURNAL_THREAD_SCOPE } from '../../shared/agent-session/journal/agent-session-journal-types'
import type { AgentSessionRecord } from '../../shared/agent-session/lifecycle/agent-session-record'
import type { AgentSessionProviderHandleLink } from '../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle'
import { agentSessionInstructionsContext } from '../runtime/agent-session/records/agent-session-instructions-receipt'
import {
  closeTestAgentSessionDatabase,
  openTestAgentSessionDatabase
} from '../runtime/agent-session/records/agent-session-record-store-test-harness'
import { AgentSessionJournal } from '../native-chat/agent-session-journal/journal-store'
import { structuredAgentSessionRideAlong } from '../native-chat/agent-session-wire/structured-agent-session-ride-along'
import type {
  StructuredAgentSessionTurnContext,
  TurnEndedVerdict
} from '../native-chat/agent-session-wire/structured-agent-session-turn-context'
import { InlineChatDatabase } from './inline-chat-database'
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
  makeReanchorInput,
  makeRecord,
  readPersistedContext,
  textUserMessage
} from './inline-chat-turn-context.test-fixture'

const openDatabases: InlineChatDatabase[] = []

afterEach(() => {
  while (openDatabases.length > 0) {
    openDatabases.pop()?.close()
  }
})

function openMemoryDb(): InlineChatDatabase {
  const db = InlineChatDatabase.open(':memory:', { now: () => 1_700_000_000_000 })
  openDatabases.push(db)
  return db
}

describe('inline-chat-turn-context state machine', () => {
  it('computes fixed 64-hex SHA-256 keys invariant to smooth promotion and trunk keep-alive but sensitive to semantic changes', () => {
    const db = openMemoryDb()
    const created = createRootThread(db, 'sess_promote_0001', {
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
    const promoted = db.promoteUncommittedAnchor({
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
    db.upsertTrunkTracking(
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
    const afterKeepAlive = db.getAnchorById(created.anchor.id)!
    expect(computeInlineChatAnchorInstructionsKey(afterKeepAlive, created.thread)).toBe(beforeKey)
    expect(
      computeInlineChatAnchorInstructionsKey(afterKeepAlive, created.thread, 'unanchored')
    ).not.toBe(beforeKey)

    // Manual reanchor increments reanchorEpoch and changes instructionsKey.
    const reanchored = db.reanchorAnchor(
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
      ]
    ]
    for (const [overrides, reason] of sendCases) {
      expect(decide(overrides)).toEqual({ decision: 'send', reason })
    }
    expect(
      decide({ persistedContext: claudeCtx(null), hostHeldKey: null, canBackfillHandleRoot: true })
    ).toEqual({ decision: 'backfill-handle-root', nextContext: base })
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
    const db = openMemoryDb()
    const seedJson = JSON.stringify({
      sourceWorkspaceId: 'ws-origin',
      sourceWorktreeIdentityKey: 'wt2:origin',
      sourceThreadId: 'thread-origin',
      throughItemId: 'item-2',
      turns: [
        { role: 'user', text: 'What does total compute?' },
        { role: 'assistant', text: 'It returns items.length.' }
      ]
    })
    const created = createRootThread(db, 'sess_inline_0001', {}, seedJson)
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

    // Receipt written before chain link forged -> persisted handleRootId is null.
    launchPlan!.given({ instructionsRecorded: true })
    expect(db.getThreadBySessionId('sess_inline_0001')!.deliveredInstructionsKey).toBe(
      launchPlan!.instructionsKey
    )
    expect(readPersistedContext(db, 'sess_inline_0001')).toEqual(claudeCtx(null))

    // Provider mints [firstLink(root-x)] after Turn 1 -> Turn 2 lazily backfills handleRootId without resending.
    records.set(
      'sess_inline_0001',
      makeRecord({
        sessionId: 'sess_inline_0001',
        providerHandleChain: [claudeLink('link-x', 'root-x')]
      })
    )
    expect(
      await turnContext.plan('sess_inline_0001', textUserMessage('Follow up'), null)
    ).toBeNull()
    expect(readPersistedContext(db, 'sess_inline_0001')).toEqual(claudeCtx('claude:"root-x"'))

    // Resume fails and starts brand-new underlying session Y -> Turn 3 forces resend and updates handleRootId to Y.
    records.set(
      'sess_inline_0001',
      makeRecord({
        sessionId: 'sess_inline_0001',
        providerHandleChain: [claudeLink('link-y', 'root-y', 'created', 2)]
      })
    )
    const turn3Plan = await turnContext.plan(
      'sess_inline_0001',
      textUserMessage('After resume failure'),
      launchPlan!.instructionsKey
    )
    expect(turn3Plan?.instructionsKey).toBe(launchPlan!.instructionsKey)
    turn3Plan!.given({ instructionsRecorded: true })
    expect(readPersistedContext(db, 'sess_inline_0001')).toEqual(claudeCtx('claude:"root-y"'))

    // native-fork child inherits deliveredInstructionsKey + forked head root Z -> Turn 1 skips resend.
    const forkedRecord = makeRecord({
      sessionId: 'sess_inline_fork_1',
      providerHandleChain: [claudeLink('link-z', 'root-z')]
    })
    records.set('sess_inline_fork_1', forkedRecord)
    const forkedKey = computeInlineChatAnchorInstructionsKey(created.anchor, {
      seedContextJson: null
    })
    db.createThreadOnAnchor(created.anchor.id, {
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
    const db = openMemoryDb()
    createRootThread(db, 'sess_midturn_001')
    const records = new Map<string, AgentSessionRecord>([
      ['sess_midturn_001', makeRecord({ sessionId: 'sess_midturn_001', providerHandleChain: [] })]
    ])
    const turnContext = createInlineChatTurnContext({
      getRecord: (id) => records.get(id) ?? null,
      getDatabase: () => db
    })

    // Stale-fence failure with instructionsRecorded=false must NOT persist.
    const planAttempt1 = await turnContext.plan(
      'sess_midturn_001',
      textUserMessage('First try'),
      null
    )
    expect(planAttempt1).not.toBeNull()
    records.set(
      'sess_midturn_001',
      makeRecord(
        {
          sessionId: 'sess_midturn_001',
          providerHandleChain: [claudeLink('link-stale', 'root-stale', 'created', 2)]
        },
        2
      )
    )
    planAttempt1!.given({ instructionsRecorded: false })
    expect(db.getThreadBySessionId('sess_midturn_001')!.deliveredInstructionsKey).toBeNull()

    // Reset to empty chain at fence 3; chain forges during Turn 1 at the same live fence 3.
    const fence3Base = makeRecord({ sessionId: 'sess_midturn_001', providerHandleChain: [] }, 3)
    records.set('sess_midturn_001', fence3Base)
    const planAttempt2 = await turnContext.plan(
      'sess_midturn_001',
      textUserMessage('Second try'),
      null
    )
    expect(planAttempt2).not.toBeNull()
    records.set('sess_midturn_001', {
      ...fence3Base,
      providerHandleChain: [claudeLink('link-mid', 'root-mid', 'created', 3)]
    })
    planAttempt2!.given({ instructionsRecorded: false })

    expect(db.getThreadBySessionId('sess_midturn_001')!.deliveredInstructionsKey).toBe(
      planAttempt2!.instructionsKey
    )
    expect(readPersistedContext(db, 'sess_midturn_001')).toEqual(claudeCtx('claude:"root-mid"'))
    // Turn 2 skips resend even though host record instructionsKey stayed null.
    expect(await turnContext.plan('sess_midturn_001', textUserMessage('Turn 2'), null)).toBeNull()

    // P1: given({ instructionsRecorded: true }) must still refuse persistence on fence bump or handle transition Y -> Z.
    const sessionY = makeRecord(
      {
        sessionId: 'sess_midturn_001',
        providerHandleChain: [claudeLink('link-y', 'root-y', 'created', 4)]
      },
      4
    )
    records.set('sess_midturn_001', sessionY)
    const planY = await turnContext.plan('sess_midturn_001', textUserMessage('Try on Y'), null)
    expect(planY).not.toBeNull()
    records.set(
      'sess_midturn_001',
      makeRecord(
        { sessionId: 'sess_midturn_001', providerHandleChain: sessionY.providerHandleChain },
        5
      )
    )
    planY!.given({ instructionsRecorded: true })
    expect(readPersistedContext(db, 'sess_midturn_001')).toEqual(claudeCtx('claude:"root-mid"'))
    records.set('sess_midturn_001', {
      ...sessionY,
      providerHandleChain: [claudeLink('link-z', 'root-z', 'created', 4)]
    })
    planY!.given({ instructionsRecorded: true })
    expect(readPersistedContext(db, 'sess_midturn_001')).toEqual(claudeCtx('claude:"root-mid"'))

    // P1: persisted handleRootId === null must force resend when chain has replaces or supersedesKey.
    const thread = db.getThreadBySessionId('sess_midturn_001')!
    db.updateThreadDeliveredInstructions(
      thread.id,
      planY!.instructionsKey!,
      serializeInlineChatDeliveredInstructionsContext(claudeCtx(null))
    )
    const replacedChain: AgentSessionProviderHandleLink[] = [
      claudeLink('link-x1', 'root-x1', 'created', 4),
      {
        ...claudeLink('link-y2', 'root-y2', 'created', 4),
        replaces: {
          reason: 'restore-failed-catch-up',
          key: 'claude:["root-x1",null]',
          replacedAt: 4
        }
      }
    ]
    records.set('sess_midturn_001', { ...sessionY, providerHandleChain: replacedChain })
    expect(
      await turnContext.plan('sess_midturn_001', textUserMessage('After replaces'), null)
    ).not.toBeNull()
    records.set('sess_midturn_001', {
      ...sessionY,
      providerHandleChain: [
        {
          ...claudeLink('link-y3', 'root-y3', 'created', 4),
          supersedesKey: 'claude:["root-x1",null]'
        }
      ]
    })
    expect(
      await turnContext.plan('sess_midturn_001', textUserMessage('After supersedes'), null)
    ).not.toBeNull()
  })

  it('routes all 7 TurnContext callbacks synchronously by record.purpose without leaking inline-chat into bot state', async () => {
    const db = openMemoryDb()
    createRootThread(db, 'sess_inline_route')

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

    const botEvents: string[] = []
    const botContext: StructuredAgentSessionTurnContext = {
      plan: (sessionId, _message, held, clientMessageId) =>
        Promise.resolve({
          text: `bot-plan:${sessionId}:${held ?? 'none'}:${clientMessageId ?? 'none'}`,
          instructionsKey: 'bot-key-1',
          given: ({ instructionsRecorded }) =>
            botEvents.push(`plan-given:${sessionId}:${instructionsRecorded}`)
        }),
      launchUpdate: (sessionId, _message, held) =>
        Promise.resolve({
          text: `bot-launch:${sessionId}:${held ?? 'none'}`,
          instructionsKey: 'bot-key-1',
          given: ({ instructionsRecorded }) =>
            botEvents.push(`launch-given:${sessionId}:${instructionsRecorded}`)
        }),
      launchedInstructions: (sessionId) => ({ key: `bot-launched:${sessionId}`, rebuilt: true }),
      mentions: (sessionId) => Promise.resolve(`bot-mentions:${sessionId}`),
      handedOver: (sessionId) => void botEvents.push(`handedOver:${sessionId}`),
      turnEnded: (sessionId, turnId, _readItems, _writeNote, ended?: TurnEndedVerdict) =>
        void botEvents.push(`turnEnded:${sessionId}:${turnId}:${ended?.outcome ?? 'none'}`),
      turnReplied: (sessionId, turnId) => void botEvents.push(`turnReplied:${sessionId}:${turnId}`)
    }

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
    expect(db.getThreadBySessionId('sess_inline_route')!.deliveredInstructionsKey).toBe(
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
    router.turnReplied?.('sess_inline_route', 'turn-1')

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
    router.turnReplied?.('sess_bot_route', 'turn-2')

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
    degradedRouter.turnReplied?.('sess_inline_route', 'turn-3')
    expect(botEvents).toHaveLength(5)
  })

  it('integrates cleanly with real structuredAgentSessionRideAlong for both text and image-attachment turns', async () => {
    const db = openMemoryDb()
    createRootThread(db, 'sess_ride_along')
    const linkRa = claudeLink('link-ra', 'ra-root-1', 'created', 1)
    let record = makeRecord({ sessionId: 'sess_ride_along', providerHandleChain: [linkRa] })
    const turnContext = routeStructuredAgentSessionTurnContext({
      getRecord: (id) => (id === record.sessionId ? record : null),
      inlineChat: createInlineChatTurnContext({
        getRecord: (id) => (id === record.sessionId ? record : null),
        getDatabase: () => db
      })
    })
    const stateDirectory = await mkdtemp(join(tmpdir(), 'orca-inline-turn-context-'))
    const journalDb = await openTestAgentSessionDatabase(stateDirectory)
    const journal = await AgentSessionJournal.open({
      database: journalDb,
      identity: {
        sessionId: 'sess_ride_along',
        workspaceId: record.location.workspaceId,
        hostId: LOCAL_EXECUTION_HOST_ID,
        agent: 'claude',
        providerHandle: linkRa.handle
      }
    })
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
            instructions: (key: string, ctx: string) => {
              if (ctx !== agentSessionInstructionsContext(record)) {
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
      expect(db.getThreadBySessionId('sess_ride_along')!.deliveredInstructionsKey).toBe(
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
      await journal.close()
      await closeTestAgentSessionDatabase(stateDirectory)
      await rm(stateDirectory, { recursive: true, force: true })
    }
  })

  it('re-reads thread/anchor after async resolveAnchorState, tolerates malformed seed_context_json and read-only DB, and preserves botStructuredSessionWiring readOnlySession', async () => {
    const db = openMemoryDb()
    const created = createRootThread(db, 'sess_live_state', {}, '{malformed-seed-json')
    expect(parseInlineChatSeedContext('{malformed-seed-json')).toBeNull()
    let record = makeRecord({ sessionId: 'sess_live_state', providerHandleChain: [] })
    let resolveMode: 'diff-left' | 'reanchor-during-await' | 'delete-during-await' = 'diff-left'
    const turnContext = createInlineChatTurnContext({
      getRecord: (id) => (id === record.sessionId ? record : null),
      getDatabase: () => db,
      resolveAnchorState: async ({ anchor }) => {
        await Promise.resolve()
        if (resolveMode === 'reanchor-during-await') {
          db.reanchorAnchor(
            makeReanchorInput(anchor.id, 'src/renamed.ts', 'const refreshed = true')
          )
          return {
            resolution: { kind: 'unanchored', reason: 'modified-in-commit' },
            currentHeadSha: COMMIT_B
          }
        }
        if (resolveMode === 'delete-during-await') {
          db.deleteThreadBySessionId('sess_live_state')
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

    // Malformed seed_context_json degrades cleanly without breaking turn planning.
    const turn1 = await turnContext.plan(
      'sess_live_state',
      textUserMessage('Check diff left'),
      null
    )
    expect(turn1).not.toBeNull()
    expect(turn1!.text).toContain('Diff-Left snapshot')
    expect(turn1!.text).toContain('L14:1-L16:18 (originally L10:1-L12:18)')
    expect(turn1!.text).not.toContain('<referenced_prior_conversation')
    turn1!.given({ instructionsRecorded: true })

    // Read-only DB handles backfill-handle-root without throwing or mutating SQLite.
    record = { ...record, providerHandleChain: [claudeLink('link-ro', 'root-ro')] }
    const readOnlyTurnContext = createInlineChatTurnContext({
      getRecord: (id) => (id === record.sessionId ? record : null),
      getDatabase: () => ({
        isOpen: () => db.isOpen(),
        readOnly: true,
        getThreadBySessionId: (id: string) => db.getThreadBySessionId(id),
        getAnchorById: (id: string) => db.getAnchorById(id),
        updateThreadDeliveredInstructions: () => {
          throw new Error('read-only db must not be written')
        }
      })
    })
    expect(
      await readOnlyTurnContext.plan('sess_live_state', textUserMessage('Backfill on RO'), null)
    ).toBeNull()

    // P2: re-reads fresh anchor after await resolveAnchorState so concurrent reanchor updates key & prompt.
    resolveMode = 'reanchor-during-await'
    const turn2 = await turnContext.plan(
      'sess_live_state',
      textUserMessage('Did the anchor drift?'),
      turn1!.instructionsKey
    )
    expect(turn2).not.toBeNull()
    expect(turn2!.instructionsKey).not.toBe(turn1!.instructionsKey)
    expect(turn2!.text).toContain('File: src/renamed.ts')
    expect(turn2!.text).toContain('const refreshed = true')
    expect(turn2!.text).toContain('Unanchored snapshot (modified-in-commit)')

    // Concurrent deletion during await resolveAnchorState returns null safely.
    resolveMode = 'delete-during-await'
    expect(await turnContext.plan('sess_live_state', textUserMessage('Deleted'), null)).toBeNull()
    expect(db.getAnchorById(created.anchor.id)).toBeNull()

    // Real botStructuredSessionWiring spread + router preserves readOnlySession and handles throwing inlineChat getter safely.
    const botReplied: string[] = []
    const botEnded: string[] = []
    const botHandedOver: string[] = []
    const botDeps = botStructuredSessionWiring({
      store: () => ({ getBots: () => [], getRepos: () => [] }),
      bots: {
        endFirstRun: () => Promise.resolve(),
        memory: createBotMemoryRecord(localBotHomeFilesystem)
      },
      chats: NO_BOT_CHAT_JOURNAL,
      work: {
        turnNote: () => Promise.resolve(null),
        handedOver: (sessionId) => botHandedOver.push(sessionId),
        turnEnded: (sessionId) => botEnded.push(sessionId)
      },
      lookAround: {
        botOfLook: (sessionId) => (sessionId === 'sess_look_bot' ? 'bot-1' : null),
        botOfTidyUp: () => null,
        lookTurnIsQuiet: () => false
      },
      turnReplied: (sessionId, turnId) => botReplied.push(`${sessionId}:${turnId}`)
    })
    const hostDeps = {
      ...botDeps,
      turnContext: routeStructuredAgentSessionTurnContext({
        getRecord: (id) => (id === record.sessionId ? record : null),
        inlineChat: () => {
          throw new Error('sqlite unavailable')
        },
        fallback: botDeps.turnContext
      })
    }

    expect(hostDeps.readOnlySession('sess_look_bot')).toBe('look-around')
    expect(hostDeps.readOnlySession('sess_live_state')).toBeNull()
    expect(hostDeps.turnContext.launchedInstructions?.('sess_live_state')).toBeNull()
    expect(
      await hostDeps.turnContext.plan('sess_live_state', textUserMessage('Safe fail'), null)
    ).toBeNull()
    hostDeps.turnContext.handedOver?.('sess_live_state', textUserMessage('Inline'))
    hostDeps.turnContext.turnEnded?.('sess_live_state', 't-inline', emptyReadItems)
    hostDeps.turnContext.turnReplied?.('sess_live_state', 't-inline')
    expect(botHandedOver).toEqual([])
    expect(botEnded).toEqual([])
    expect(botReplied).toEqual([])

    hostDeps.turnContext.handedOver?.('sess_look_bot', textUserMessage('Bot'))
    hostDeps.turnContext.turnEnded?.('sess_look_bot', 't-bot', emptyReadItems)
    hostDeps.turnContext.turnReplied?.('sess_look_bot', 't-bot')
    expect(botHandedOver).toEqual(['sess_look_bot'])
    expect(botEnded).toEqual(['sess_look_bot'])
    expect(botReplied).toEqual(['sess_look_bot:t-bot'])
  })
})
