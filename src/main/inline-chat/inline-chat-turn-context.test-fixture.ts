import type { AgentJournalMessageItem } from '../../shared/agent-session/journal/agent-session-journal-types'
import type { AgentSessionRecord } from '../../shared/agent-session/lifecycle/agent-session-record'
import {
  agentSessionLeaseFixture,
  agentSessionRecordFixture
} from '../../shared/agent-session/lifecycle/records/agent-session-record.test-fixture'
import type { AgentSessionProviderHandleLink } from '../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle'
import type { TurnEndedRows } from '../native-chat/agent-session-wire/structured-agent-session-turn-context'
import type { CreateInlineChatAnchorInput, InlineChatDatabase } from './inline-chat-database'
import {
  parseInlineChatDeliveredInstructionsContext,
  type InlineChatDeliveredInstructionsContext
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

export function readPersistedContext(db: InlineChatDatabase, sessionId: string) {
  return parseInlineChatDeliveredInstructionsContext(
    db.getThreadBySessionId(sessionId)!.deliveredInstructionsContext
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
