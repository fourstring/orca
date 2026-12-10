import { afterEach, describe, expect, it } from 'vitest'
import { LOCAL_EXECUTION_HOST_ID } from '../../shared/execution-host/execution-host'
import { localBotHomeFilesystem } from '../bots/bot-home'
import { createBotMemoryRecord } from '../bots/bot-memory-record'
import { botStructuredSessionWiring } from '../bots/bot-structured-session-wiring'
import type {
  AgentJournalMessageItem,
  AgentJournalSubmission
} from '../../shared/agent-session/journal/agent-session-journal-types'
import { AGENT_JOURNAL_THREAD_SCOPE } from '../../shared/agent-session/journal/agent-session-journal-types'
import {
  AGENT_SESSION_RECORD_SCHEMA_VERSION,
  type AgentSessionRecord
} from '../../shared/agent-session/lifecycle/agent-session-record'
import type { AgentSessionProviderHandleLink } from '../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle'
import { agentSessionInstructionsContext } from '../runtime/agent-session/records/agent-session-instructions-receipt'
import { structuredAgentSessionRideAlong } from '../native-chat/agent-session-wire/structured-agent-session-ride-along'
import type {
  StructuredAgentSessionTurnContext,
  TurnEndedRows,
  TurnEndedVerdict
} from '../native-chat/agent-session-wire/structured-agent-session-turn-context'
import { InlineChatDatabase, type CreateInlineChatAnchorInput } from './inline-chat-database'
import {
  buildInlineChatDeliveredInstructionsContext,
  computeInlineChatAnchorInstructionsKey,
  computeInlineChatInstructionsKey,
  createInlineChatTurnContext,
  deriveInlineChatInitialTitle,
  evaluateInlineChatInstructionsDelivery,
  extractActiveChainHeadHandleRootId,
  parseInlineChatDeliveredInstructionsContext,
  routeStructuredAgentSessionTurnContext,
  serializeInlineChatDeliveredInstructionsContext,
  type InlineChatDeliveredInstructionsContext,
  type InlineChatInstructionsDeliveryInput
} from './inline-chat-turn-context'

const COMMIT_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const COMMIT_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
const LINES_SHA = '1111111111111111111111111111111111111111111111111111111111111111'
const LINES_SHA_ALT = '2222222222222222222222222222222222222222222222222222222222222222'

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

function claudeLink(
  linkId: string,
  nativeId: string,
  origin: AgentSessionProviderHandleLink['origin'] = 'created',
  fence = 1
): AgentSessionProviderHandleLink {
  return {
    linkId,
    handle: { transport: 'claude-sdk', agent: 'claude', nativeId },
    origin,
    mintedAtFence: fence,
    observedAt: 1_700_000_000_000
  }
}

function makeRecord(overrides: Partial<AgentSessionRecord> = {}, fence = 1): AgentSessionRecord {
  const sessionId = overrides.sessionId ?? 'sess_inline_0001'
  return {
    schemaVersion: AGENT_SESSION_RECORD_SCHEMA_VERSION,
    sessionId,
    location: {
      executionHostId: LOCAL_EXECUTION_HOST_ID,
      wslDistro: null,
      workspaceId: 'ws-1',
      workspaceKind: 'git-worktree'
    },
    provider: 'claude',
    providerHandleChain: [],
    accountHome: { variable: 'CLAUDE_CONFIG_DIR', path: '/tmp/claude-home' },
    purpose: 'inline-chat',
    lease: {
      sessionId,
      runtimeKind: 'native',
      runtimeFence: fence,
      handoffStage: null,
      provenHandleLinkId: null,
      ownerProcess: {
        hostId: LOCAL_EXECUTION_HOST_ID,
        pid: 4242,
        processStartTimeMs: 1_700_000_000_000,
        spawnToken: 'spawn-token-1'
      },
      reservedSpawnToken: null,
      leaseDeadlineAt: 1_700_000_030_000,
      lastRenewedAt: 1_700_000_000_000,
      handoffOperationId: null,
      claimKeyId: 'claim-key-1',
      claimStatus: 'live',
      unreconciled: false,
      deathEvidence: null
    },
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides
  }
}

const emptyReadItems = async (): Promise<TurnEndedRows> => ({ items: [], openerIds: new Map() })

function readPersistedContext(db: InlineChatDatabase, sessionId: string) {
  return parseInlineChatDeliveredInstructionsContext(
    db.getThreadBySessionId(sessionId)!.deliveredInstructionsContext
  )
}

function claudeCtx(
  handleRootId: string | null,
  overrides: Partial<InlineChatDeliveredInstructionsContext> = {}
): InlineChatDeliveredInstructionsContext {
  return {
    provider: 'claude',
    providerContextBoundary: null,
    rewind: null,
    handleRootId,
    ...overrides
  }
}

function makeAnchorInput(
  overrides: Partial<CreateInlineChatAnchorInput> = {}
): CreateInlineChatAnchorInput {
  return {
    repoCommonDirKey: '/repos/demo/.git',
    remoteKeys: ['git-remote:github.com/org/demo'],
    anchorKind: 'commit',
    originCommitSha: COMMIT_A,
    originCommitSubject: 'feat: initial commit',
    originCommitTimestamp: 1_700_000_000,
    anchorFilePath: 'src/app.ts',
    startLine: 10,
    startCol: 1,
    endLine: 12,
    endCol: 18,
    selectedRawText: 'const total = items.length\nreturn total',
    selectedLinesSha256: LINES_SHA,
    ...overrides
  }
}

function createRootThread(
  db: InlineChatDatabase,
  sessionId: string,
  anchorOverrides: Partial<CreateInlineChatAnchorInput> = {},
  seedContextJson: string | null = null
) {
  return db.createAnchorAndThread(makeAnchorInput(anchorOverrides), {
    sessionId,
    forkKind: seedContextJson ? 'cross-worktree-branch' : 'root',
    originWorkspaceId: 'ws-1',
    originWorktreeIdentityKey: 'wt2:wt-1',
    seedContextJson
  })
}

function textUserMessage(text: string): AgentJournalMessageItem {
  return { kind: 'message', role: 'user', blocks: [{ type: 'text', text }] }
}

function imageUserMessage(caption: string): AgentJournalMessageItem {
  return {
    kind: 'message',
    role: 'user',
    blocks: [
      { type: 'image-ref', path: '/tmp/screenshot.png' },
      { type: 'text', text: caption }
    ]
  }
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
      {
        headAncestorShas: new Set(),
        branchReachableShas: new Set(),
        evaluatedTrackingShas: new Map()
      }
    )
    const afterKeepAlive = db.getAnchorById(created.anchor.id)!
    expect(computeInlineChatAnchorInstructionsKey(afterKeepAlive, created.thread)).toBe(beforeKey)

    // Status change (anchored -> unanchored) changes instructionsKey.
    const unanchoredKey = computeInlineChatAnchorInstructionsKey(
      afterKeepAlive,
      created.thread,
      'unanchored'
    )
    expect(unanchoredKey).not.toBe(beforeKey)

    // Manual reanchor increments reanchorEpoch and changes instructionsKey.
    const reanchored = db.reanchorAnchor({
      anchorId: created.anchor.id,
      remoteKeys: ['git-remote:github.com/org/demo'],
      anchorKind: 'commit',
      originCommitSha: COMMIT_B,
      anchorFilePath: 'src/app.ts',
      startLine: 15,
      startCol: 1,
      endLine: 17,
      endCol: 18,
      selectedRawText: 'const nextTotal = items.length',
      selectedLinesSha256: LINES_SHA_ALT
    })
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

  it('safely extracts active chain head handleRootId without throwing on empty chains', () => {
    expect(extractActiveChainHeadHandleRootId([])).toBeNull()
    expect(extractActiveChainHeadHandleRootId(null)).toBeNull()
    expect(extractActiveChainHeadHandleRootId(undefined)).toBeNull()

    const first = claudeLink('link-1', 'sess-root-1', 'created', 1)
    const second: AgentSessionProviderHandleLink = {
      ...claudeLink('link-2', 'sess-root-2', 'forked', 2),
      forkedFromKey: 'claude:["sess-root-1",null]'
    }
    expect(extractActiveChainHeadHandleRootId([first])).toBe('claude:"sess-root-1"')
    expect(extractActiveChainHeadHandleRootId([first, second])).toBe('claude:"sess-root-2"')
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
    expect(decide({ targetKey: keyB })).toEqual({ decision: 'send', reason: 'key-mismatch' })
    expect(decide({ persistedContext: null })).toEqual({
      decision: 'send',
      reason: 'missing-context'
    })
    expect(decide({ currentContext: claudeCtx('claude:"root-x"', { provider: 'codex' }) })).toEqual(
      { decision: 'send', reason: 'provider-changed' }
    )
    expect(
      decide({
        currentContext: claudeCtx('claude:"root-x"', { providerContextBoundary: 'clear-op-1' })
      })
    ).toEqual({ decision: 'send', reason: 'context-boundary-changed' })
    expect(
      decide({
        currentContext: claudeCtx('claude:"root-x"', { rewind: 'rewind-op-1:completed' })
      })
    ).toEqual({ decision: 'send', reason: 'rewind-changed' })
    // handleRootId null -> X (same session first chain forge) -> backfill without resending.
    expect(decide({ persistedContext: claudeCtx(null), hostHeldKey: null })).toEqual({
      decision: 'backfill-handle-root',
      nextContext: base
    })
    // handleRootId X -> Y (new underlying session / account switch) -> force send.
    expect(decide({ currentContext: claudeCtx('claude:"root-y"') })).toEqual({
      decision: 'send',
      reason: 'handle-root-changed'
    })
    // handleRootId X -> null (chain lost) -> conservative force send.
    expect(decide({ currentContext: claudeCtx(null) })).toEqual({
      decision: 'send',
      reason: 'handle-chain-lost'
    })
    // native-fork: inherits keyA + forked head root Z while host record instructionsKey is still null -> skip.
    expect(
      decide({
        persistedContext: claudeCtx('claude:"root-z"'),
        currentContext: claudeCtx('claude:"root-z"'),
        hostHeldKey: null
      })
    ).toEqual({ decision: 'skip' })
    // Conflicting non-null host held key -> send.
    expect(decide({ hostHeldKey: keyB })).toEqual({
      decision: 'send',
      reason: 'host-held-key-mismatch'
    })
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
      plan: async (sessionId, _message, held, clientMessageId) => ({
        text: `bot-plan:${sessionId}:${held ?? 'none'}:${clientMessageId ?? 'none'}`,
        instructionsKey: 'bot-key-1',
        given: ({ instructionsRecorded }) =>
          botEvents.push(`plan-given:${sessionId}:${instructionsRecorded}`)
      }),
      launchUpdate: async (sessionId, _message, held) => ({
        text: `bot-launch:${sessionId}:${held ?? 'none'}`,
        instructionsKey: 'bot-key-1',
        given: ({ instructionsRecorded }) =>
          botEvents.push(`launch-given:${sessionId}:${instructionsRecorded}`)
      }),
      launchedInstructions: (sessionId) => ({ key: `bot-launched:${sessionId}`, rebuilt: true }),
      mentions: async (sessionId) => `bot-mentions:${sessionId}`,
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
    let record = makeRecord({
      sessionId: 'sess_ride_along',
      providerHandleChain: [claudeLink('link-ra', 'ra-root-1', 'created', 1)]
    })
    const turnContext = routeStructuredAgentSessionTurnContext({
      getRecord: (id) => (id === record.sessionId ? record : null),
      inlineChat: createInlineChatTurnContext({
        getRecord: (id) => (id === record.sessionId ? record : null),
        getDatabase: () => db
      })
    })
    const emptyJournal = {
      reads: { automationResultNotes: async () => ({ items: [], submissions: [] }) },
      appendItem: async () => {
        throw new Error('unexpected note append')
      }
    } as never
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
        journal: emptyJournal,
        turnContext,
        record: () => record,
        recordRanOptions: Object.assign(async () => {}, {
          instructions: async (key: string, ctx: string) => {
            if (ctx !== agentSessionInstructionsContext(record)) {
              return false
            }
            record = { ...record, instructionsKey: key }
            return true
          }
        })
      },
      submission1,
      imageBody
    )

    await ride1.claim(1, AGENT_JOURNAL_THREAD_SCOPE)
    const sent1 = ride1.outgoing(imageBody)
    expect(sent1.blocks).toHaveLength(3)
    const firstBlock = sent1.blocks[0] as { type: string; text: string }
    expect(firstBlock.type).toBe('text')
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
      { sessionId: 'sess_ride_along', journal: emptyJournal, turnContext, record: () => record },
      { ...submission1, clientMessageId: 'cm-text-2' },
      textBody
    )
    await ride2.claim(1, AGENT_JOURNAL_THREAD_SCOPE)
    expect(ride2.outgoing(textBody)).toEqual(textBody)
  })

  it('supports live resolveAnchorState transitions, tolerates read-only DB writes, and preserves real botStructuredSessionWiring readOnlySession', async () => {
    const db = openMemoryDb()
    createRootThread(db, 'sess_live_state')
    let record = makeRecord({
      sessionId: 'sess_live_state',
      providerHandleChain: []
    })
    let liveUnanchored = false
    const turnContext = createInlineChatTurnContext({
      getRecord: (id) => (id === record.sessionId ? record : null),
      getDatabase: () => db,
      resolveAnchorState: () =>
        liveUnanchored
          ? {
              resolution: { kind: 'unanchored', reason: 'modified-in-commit' },
              currentHeadSha: COMMIT_B
            }
          : {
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
    })

    const turn1 = await turnContext.plan(
      'sess_live_state',
      textUserMessage('Check diff left'),
      null
    )
    expect(turn1).not.toBeNull()
    expect(turn1!.text).toContain('Diff-Left snapshot')
    expect(turn1!.text).toContain('L14:1-L16:18 (originally L10:1-L12:18)')
    turn1!.given({ instructionsRecorded: true })

    // Read-only DB handles backfill-handle-root without throwing or mutating SQLite.
    record = {
      ...record,
      providerHandleChain: [claudeLink('link-ro', 'root-ro', 'created', 1)]
    }
    const readOnlyDbView = {
      isOpen: () => db.isOpen(),
      readOnly: true,
      getThreadBySessionId: (id: string) => db.getThreadBySessionId(id),
      getAnchorById: (id: string) => db.getAnchorById(id),
      updateThreadDeliveredInstructions: () => {
        throw new Error('read-only db must not be written')
      }
    }
    const readOnlyTurnContext = createInlineChatTurnContext({
      getRecord: (id) => (id === record.sessionId ? record : null),
      getDatabase: () => readOnlyDbView
    })
    expect(
      await readOnlyTurnContext.plan('sess_live_state', textUserMessage('Backfill on RO'), null)
    ).toBeNull()

    // Live status transition anchored -> unanchored changes instructionsKey and forces resend with unanchored note.
    liveUnanchored = true
    const turn2 = await turnContext.plan(
      'sess_live_state',
      textUserMessage('Did the anchor drift?'),
      turn1!.instructionsKey
    )
    expect(turn2).not.toBeNull()
    expect(turn2!.instructionsKey).not.toBe(turn1!.instructionsKey)
    expect(turn2!.text).toContain('Unanchored snapshot (modified-in-commit)')

    // Real botStructuredSessionWiring spread + router preserves readOnlySession and handles throwing inlineChat getter safely.
    const botReplied: string[] = []
    const botEnded: string[] = []
    const botHandedOver: string[] = []
    const botDeps = botStructuredSessionWiring({
      store: () => ({ getBots: () => [], getRepos: () => [] }),
      bots: { endFirstRun: async () => {}, memory: createBotMemoryRecord(localBotHomeFilesystem) },
      chats: { readRecentTurns: async () => [] } as never,
      work: {
        turnNote: async () => null,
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
