import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentJournalMessageItem } from '../../shared/agent-session/journal/agent-session-journal-types'
import type { AgentSessionRecord } from '../../shared/agent-session/lifecycle/agent-session-record'
import {
  agentSessionLeaseFixture,
  agentSessionRecordFixture
} from '../../shared/agent-session/lifecycle/records/agent-session-record.test-fixture'
import type { AgentSessionProviderHandleLink } from '../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle'
import { LOCAL_EXECUTION_HOST_ID } from '../../shared/execution-host/execution-host'
import { localBotHomeFilesystem } from '../bots/bot-home'
import { createBotMemoryRecord } from '../bots/bot-memory-record'
import { botStructuredSessionWiring } from '../bots/bot-structured-session-wiring'
import { NO_BOT_CHAT_JOURNAL } from '../bots/bot-turn-rows'
import { AgentSessionJournal } from '../native-chat/agent-session-journal/journal-store'
import type {
  StructuredAgentSessionTurnContext,
  TurnEndedRows,
  TurnEndedVerdict
} from '../native-chat/agent-session-wire/structured-agent-session-turn-context'
import type { AgentSessionReserveRequest } from '../runtime/agent-session/ownership/agent-session-reservation-admission'
import {
  closeTestAgentSessionDatabase,
  openTestAgentSessionDatabase
} from '../runtime/agent-session/records/agent-session-record-store-test-harness'
import type { InlineChatDatabaseClient } from './db-worker/inline-chat-db-client-interface'
import type { CreateInlineChatAnchorInput } from './inline-chat-database-types'
import {
  parseInlineChatDeliveredInstructionsContext,
  routeStructuredAgentSessionTurnContext,
  type InlineChatDeliveredInstructionsContext,
  type InlineChatTurnContextDatabase
} from './inline-chat-turn-context'

export const COMMIT_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
export const COMMIT_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
export const LINES_SHA = '1111111111111111111111111111111111111111111111111111111111111111'
export const LINES_SHA_ALT = '2222222222222222222222222222222222222222222222222222222222222222'
export const REMOTE = 'git-remote:github.com/org/demo'
export const EMPTY_PREDICATES = {
  headAncestorShas: new Set<string>(),
  branchReachableShas: new Set<string>(),
  evaluatedTrackingShas: new Map<string, string>()
}

export function claudeLink(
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

export function makeRecord(
  overrides: Partial<AgentSessionRecord> = {},
  fence = 1
): AgentSessionRecord {
  const sessionId = overrides.sessionId ?? 'sess_inline_0001'
  return {
    ...agentSessionRecordFixture(
      agentSessionLeaseFixture({ sessionId, runtimeFence: fence, provenHandleLinkId: null })
    ),
    providerHandleChain: [],
    purpose: 'inline-chat',
    ...overrides
  }
}

export const emptyReadItems = (): Promise<TurnEndedRows> =>
  Promise.resolve({ items: [], openerIds: new Map() })

export async function readPersistedContext(db: InlineChatDatabaseClient, sessionId: string) {
  return parseInlineChatDeliveredInstructionsContext(
    (await db.getThreadBySessionId(sessionId))!.deliveredInstructionsContext
  )
}

export function claudeCtx(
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

export function makeReanchorInput(
  anchorId: string,
  anchorFilePath: string,
  selectedRawText: string
) {
  return {
    anchorId,
    remoteKeys: [REMOTE],
    anchorKind: 'commit' as const,
    originCommitSha: COMMIT_B,
    anchorFilePath,
    startLine: 15,
    startCol: 1,
    endLine: 17,
    endCol: 18,
    selectedRawText,
    selectedLinesSha256: LINES_SHA_ALT
  }
}

export function makeAnchorInput(
  overrides: Partial<CreateInlineChatAnchorInput> = {}
): CreateInlineChatAnchorInput {
  return {
    repoCommonDirKey: '/repos/demo/.git',
    remoteKeys: [REMOTE],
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

export function createRootThread(
  db: InlineChatDatabaseClient,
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

export function textUserMessage(text: string): AgentJournalMessageItem {
  return { kind: 'message', role: 'user', blocks: [{ type: 'text', text }] }
}

export function imageUserMessage(caption: string): AgentJournalMessageItem {
  return {
    kind: 'message',
    role: 'user',
    blocks: [
      { type: 'image-ref', path: '/tmp/screenshot.png' },
      { type: 'text', text: caption }
    ]
  }
}

export const SAMPLE_SEED_CONTEXT_JSON = JSON.stringify({
  sourceWorkspaceId: 'ws-origin',
  sourceWorktreeIdentityKey: 'wt2:origin',
  sourceThreadId: 'thread-origin',
  throughItemId: 'item-2',
  turns: [
    { role: 'user', text: 'What does total compute?' },
    { role: 'assistant', text: 'It returns items.length.' }
  ]
})

export function makeBotStubTurnContext(): {
  botEvents: string[]
  botContext: StructuredAgentSessionTurnContext
} {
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
  return { botEvents, botContext }
}

export function makeReadOnlyDbView(db: InlineChatDatabaseClient): InlineChatTurnContextDatabase {
  return {
    isOpen: () => db.isOpen(),
    readOnly: true,
    getThreadBySessionId: (id) => db.getThreadBySessionId(id),
    getAnchorById: (id) => db.getAnchorById(id),
    updateThreadDeliveredInstructions: () =>
      Promise.reject(new Error('read-only db must not be written'))
  }
}

export function makeBusyDbView(): InlineChatTurnContextDatabase {
  return {
    isOpen: () => true,
    readOnly: false,
    getThreadBySessionId: () => Promise.reject(new Error('SQLITE_BUSY')),
    getAnchorById: () => Promise.resolve(null),
    updateThreadDeliveredInstructions: () => Promise.resolve(false)
  }
}

export async function openTempSessionJournal(
  record: AgentSessionRecord,
  providerHandle: AgentSessionProviderHandleLink['handle']
) {
  const stateDirectory = await mkdtemp(join(tmpdir(), 'orca-inline-turn-context-'))
  const journalDb = await openTestAgentSessionDatabase(stateDirectory)
  const journal = await AgentSessionJournal.open({
    database: journalDb,
    identity: {
      sessionId: record.sessionId,
      workspaceId: record.location.workspaceId,
      hostId: LOCAL_EXECUTION_HOST_ID,
      agent: 'claude',
      providerHandle
    }
  })
  return {
    journal,
    close: async () => {
      await journal.close()
      await closeTestAgentSessionDatabase(stateDirectory)
      await rm(stateDirectory, { recursive: true, force: true })
    }
  }
}

export function makeBotWiringHostHarness(
  getRecord: (sessionId: string) => AgentSessionRecord | null,
  inlineChat: () => StructuredAgentSessionTurnContext | null
) {
  const botReplied: string[] = []
  const botEnded: string[] = []
  const botHandedOver: string[] = []
  const botDeps = botStructuredSessionWiring({
    store: () => ({ getBots: () => [], getRepos: () => [] }),
    bots: {
      endFirstRun: () => Promise.resolve(),
      memory: createBotMemoryRecord(localBotHomeFilesystem),
      setHome: () => Promise.reject(new Error('setHome not used in inline-chat turn context test'))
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
      getRecord,
      inlineChat,
      fallback: botDeps.turnContext
    })
  }
  return { hostDeps, botHandedOver, botEnded, botReplied }
}

let tabReserveOpSeq = 0
export const makeTabReserveRequest = (
  sessionId: string,
  opTag: string,
  surfaceTabId?: string,
  purpose?: AgentSessionReserveRequest['purpose']
): AgentSessionReserveRequest => {
  const now = 1_800_000_000_000
  const opId = `${now}-${(++tabReserveOpSeq).toString(16).padStart(32, '0')}`
  return {
    ...agentSessionRecordFixture(agentSessionLeaseFixture({ sessionId })),
    ...(surfaceTabId !== undefined ? { surfaceTabId } : {}),
    ...(purpose !== undefined ? { purpose } : {}),
    expectedFence: null,
    spawnToken: `spawn-${opTag}`,
    claimKeyId: 'claim-1',
    handoffOperationId: null,
    probe: { outcome: 'pid-absent' },
    operation: { callerKey: 'caller', operationId: opId, fingerprint: `fp:${opTag}:${opId}` },
    now
  }
}
