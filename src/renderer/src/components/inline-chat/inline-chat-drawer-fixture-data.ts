import type {
  ResolveInlineChatsForFileResult,
  ResolvedInlineAnchor,
  ResolvedInlineChatThread
} from '../../../../shared/inline-chat/inline-chat-types'
import { getDefaultSettings } from '../../../../shared/orca-profiles/constants'
import {
  makeRepo,
  makeWorktree
} from '@/components/worktree-jump/worktree-jump-palette-test-fixtures'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { buildInlineChatFileResolutionKey } from '@/store/slices/inline-chat/inline-chat-store-keys'
import type { InlineChatDrawerAnchorItem } from './InlineChatFileDrawer'

export const FIXTURE_BASE_TIME = 1_760_000_000_000
export const FIXTURE_CURRENT_PATH = 'src/shared/inline-chat/git-hunk-line-mapper.ts'

function makeThread(
  overrides: Partial<ResolvedInlineChatThread> &
    Pick<ResolvedInlineChatThread, 'threadId' | 'anchorId' | 'sessionId' | 'title' | 'liveState'>
): ResolvedInlineChatThread {
  return {
    parentThreadId: null,
    forkSourceItemId: null,
    forkKind: 'root',
    originWorkspaceId: 'ws-main',
    originWorktreeIdentityKey: 'wt2:main',
    isForeignWorktree: false,
    agentId: 'claude',
    supportsPermissionMode: true,
    messageCount: 3,
    createdAt: FIXTURE_BASE_TIME,
    updatedAt: FIXTURE_BASE_TIME + 12_000,
    ...overrides
  }
}

function makeAnchor(
  overrides: Partial<ResolvedInlineAnchor> &
    Pick<
      ResolvedInlineAnchor,
      'anchorId' | 'anchorKind' | 'originalRange' | 'selectedRawText' | 'resolution' | 'threads'
    >
): ResolvedInlineAnchor {
  return {
    uncommittedSource: null,
    originCommitSha: 'a1b2c3d4e5f6789012345678901234567890abcd',
    originCommitSubject: 'fix(inline-chat): preserve half-open Monaco column ranges',
    originCommitTimestamp: FIXTURE_BASE_TIME - 60_000,
    baseCommitSha: null,
    anchorFilePath: FIXTURE_CURRENT_PATH,
    selectedVisibleText: null,
    visibleTextOccurrence: null,
    mdBlockStartLine: null,
    mdBlockEndLine: null,
    isFromHistoricalCommit: true,
    isAncestorCommit: true,
    ...overrides
  }
}

const WORKING_THREAD = makeThread({
  threadId: 'thread-work-1',
  anchorId: 'anchor-anchored-1',
  sessionId: 'session-work-1',
  parentThreadId: 'thread-wait-1',
  forkSourceItemId: 'item-3',
  forkKind: 'native-fork',
  liveState: 'working',
  title: 'Trace Myers diff compact backoff',
  createdAt: FIXTURE_BASE_TIME + 15_000,
  updatedAt: FIXTURE_BASE_TIME + 18_000
})

const WAITING_THREAD = makeThread({
  threadId: 'thread-wait-1',
  anchorId: 'anchor-anchored-1',
  sessionId: 'session-wait-1',
  liveState: 'waiting-approval',
  title: 'Verify EOF no-newline offset boundary',
  messageCount: 5
})

export const FIXTURE_ANCHORED_COMMIT = makeAnchor({
  anchorId: 'anchor-anchored-1',
  anchorKind: 'commit',
  originalRange: { startLine: 12, startCol: 1, endLine: 18, endCol: 34 },
  selectedRawText:
    'if (hunk.oldCount === 0 && hunk.oldStart < range.startLine) {\n  offset += hunk.newCount\n}',
  resolution: {
    kind: 'anchored',
    currentStartLine: 14,
    currentStartCol: 1,
    currentEndLine: 20,
    currentEndCol: 34
  },
  // Working placed first so card title verifies waiting-approval priority matches Open target.
  threads: [WORKING_THREAD, WAITING_THREAD]
})

const ANCHORED_UNCOMMITTED = makeAnchor({
  anchorId: 'anchor-anchored-2',
  anchorKind: 'uncommitted',
  uncommittedSource: 'working-tree',
  originCommitSha: null,
  originCommitSubject: null,
  originCommitTimestamp: null,
  baseCommitSha: 'a1b2c3d4e5f6789012345678901234567890abcd',
  originalRange: { startLine: 42, startCol: 1, endLine: 45, endCol: 18 },
  selectedRawText: 'if (headSha === null) {\n  return { kind: "uncommitted" }\n}',
  isFromHistoricalCommit: false,
  resolution: {
    kind: 'anchored',
    currentStartLine: 42,
    currentStartCol: 1,
    currentEndLine: 45,
    currentEndCol: 18
  },
  threads: [
    makeThread({
      threadId: 'thread-uncommitted-1',
      anchorId: 'anchor-anchored-2',
      sessionId: 'session-uncommitted-1',
      agentId: 'codex',
      liveState: 'idle',
      title: 'Guard null headSha on unborn repositories',
      messageCount: 2,
      createdAt: FIXTURE_BASE_TIME + 25_000,
      updatedAt: FIXTURE_BASE_TIME + 28_000
    })
  ]
})

const RENAMED_UNANCHORED = makeAnchor({
  anchorId: 'anchor-unanchored-1',
  anchorKind: 'commit',
  originCommitSha: '9f8e7d6c5b4a32109876543210fedcba98765432',
  originCommitSubject: 'refactor(inline-chat): extract hunk projector after git mv',
  originCommitTimestamp: FIXTURE_BASE_TIME - 120_000,
  anchorFilePath: 'src/shared/inline-chat/legacy-hunk-mapper.ts',
  originalRange: { startLine: 88, startCol: 3, endLine: 91, endCol: 22 },
  selectedRawText: 'const compacted = compactBoundaryHunks(lines, rawHunks)\nreturn compacted',
  resolution: { kind: 'unanchored', reason: 'modified-in-commit' },
  threads: [
    makeThread({
      threadId: 'thread-unanchored-1',
      anchorId: 'anchor-unanchored-1',
      sessionId: 'session-unanchored-1',
      originWorkspaceId: 'ws-feature',
      originWorktreeIdentityKey: 'wt2:feature',
      isForeignWorktree: true,
      liveState: 'idle',
      title: 'Why was hunk compaction disabled here?',
      messageCount: 4,
      createdAt: FIXTURE_BASE_TIME - 40_000,
      updatedAt: FIXTURE_BASE_TIME - 35_000
    })
  ]
})

const ORIGINAL_ONLY_DELETED = makeAnchor({
  anchorId: 'anchor-original-only-1',
  anchorKind: 'commit',
  originCommitSha: '3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e',
  originCommitSubject: 'feat(inline-chat): validate POSIX paths before git diff',
  originCommitTimestamp: FIXTURE_BASE_TIME - 80_000,
  originalRange: { startLine: 105, startCol: 1, endLine: 108, endCol: 2 },
  selectedRawText:
    'function parseLegacyPath(raw: string): string {\n  return raw.replace(/\\\\/g, "/")\n}',
  resolution: {
    kind: 'anchored',
    currentStartLine: 105,
    currentStartCol: 1,
    currentEndLine: 108,
    currentEndCol: 2
  },
  threads: [
    makeThread({
      threadId: 'thread-deleted-1',
      anchorId: 'anchor-original-only-1',
      sessionId: 'session-deleted-1',
      liveState: 'idle',
      title: 'Check fallback before removing legacy path parser',
      createdAt: FIXTURE_BASE_TIME - 10_000,
      updatedAt: FIXTURE_BASE_TIME - 5_000
    })
  ]
})

const COMMIT_MISSING_UNANCHORED: ResolvedInlineAnchor = {
  ...RENAMED_UNANCHORED,
  anchorId: 'anchor-commit-missing-1',
  anchorFilePath: FIXTURE_CURRENT_PATH,
  originCommitSha: 'deadbeef0123456789abcdef0123456789abcdef',
  originCommitSubject: 'wip(inline-chat): experimental branch anchor before squash',
  resolution: { kind: 'unanchored', reason: 'commit-missing' }
}

const UNTITLED_WAITING_ANCHOR = makeAnchor({
  anchorId: 'anchor-untitled-waiting-1',
  anchorKind: 'commit',
  originalRange: { startLine: 26, startCol: 1, endLine: 29, endCol: 14 },
  selectedRawText: 'const next = resolvePreferredThread(anchor)',
  resolution: {
    kind: 'anchored',
    currentStartLine: 26,
    currentStartCol: 1,
    currentEndLine: 29,
    currentEndCol: 14
  },
  // Titled idle sibling placed first; untitled waiting thread wins and must show its own fallback.
  threads: [
    makeThread({
      threadId: 'thread-idle-named',
      anchorId: 'anchor-untitled-waiting-1',
      sessionId: 'session-idle-named',
      liveState: 'idle',
      title: 'Titled idle sibling that must not leak'
    }),
    makeThread({
      threadId: 'thread-wait-untitled',
      anchorId: 'anchor-untitled-waiting-1',
      sessionId: 'session-wait-untitled',
      liveState: 'waiting-approval',
      title: ''
    })
  ]
})

export const FIXTURE_ANCHORED_ITEMS: readonly InlineChatDrawerAnchorItem[] = [
  { anchor: FIXTURE_ANCHORED_COMMIT, side: null, isUnifiedOriginalOnly: false }
]
export const FIXTURE_UNTITLED_WAITING_ITEMS: readonly InlineChatDrawerAnchorItem[] = [
  { anchor: UNTITLED_WAITING_ANCHOR, side: 'modified', isUnifiedOriginalOnly: false }
]
export const FIXTURE_SINGLE_ANCHORED_MODIFIED: readonly InlineChatDrawerAnchorItem[] = [
  { anchor: ANCHORED_UNCOMMITTED, side: 'modified', isUnifiedOriginalOnly: false }
]
export const FIXTURE_ORIGINAL_ONLY_ITEMS: readonly InlineChatDrawerAnchorItem[] = [
  { anchor: ORIGINAL_ONLY_DELETED, side: 'original', isUnifiedOriginalOnly: true }
]
export const FIXTURE_UNANCHORED_ITEMS: readonly InlineChatDrawerAnchorItem[] = [
  { anchor: RENAMED_UNANCHORED, side: null, isUnifiedOriginalOnly: false }
]
export const FIXTURE_COMMIT_MISSING_ITEMS: readonly InlineChatDrawerAnchorItem[] = [
  { anchor: COMMIT_MISSING_UNANCHORED, side: 'modified', isUnifiedOriginalOnly: false }
]

const NARROW_ROOT = '/Users/you/projects/gtm'
const NARROW_HEAD = 'a1b2c3d4e5f6789012345678901234567890abcd'
const NARROW_REPO = { ...makeRepo(), path: NARROW_ROOT, displayName: 'gtm' }
const NARROW_WT = makeWorktree('wt-gtm', 'gtm', {
  path: NARROW_ROOT,
  head: NARROW_HEAD,
  isMainWorktree: true
})

export const NARROW_HEADER_FILE: OpenFile = {
  id: `${NARROW_ROOT}/copy/launch-copy-v3.md`,
  filePath: `${NARROW_ROOT}/copy/launch-copy-v3.md`,
  relativePath: 'copy/launch-copy-v3.md',
  worktreeId: NARROW_WT.id,
  language: 'markdown',
  isDirty: false,
  mode: 'edit'
}

const NARROW_REQ = {
  hostId: 'local' as const,
  worktree: NARROW_WT.id,
  filePath: NARROW_HEADER_FILE.relativePath,
  viewTarget: { kind: 'working-tree' as const, headSha: NARROW_HEAD },
  includeNonAncestorUnanchored: false
}
const NARROW_KEY = buildInlineChatFileResolutionKey(NARROW_REQ)
const NARROW_RESULT: ResolveInlineChatsForFileResult = {
  repoIdentity: { kind: 'git', repoCommonDirKey: 'repo:gtm', remoteKeys: [] },
  anchored: [FIXTURE_ANCHORED_COMMIT],
  unanchored: [RENAMED_UNANCHORED],
  hasHiddenNonAncestorUnanchored: false,
  renameLimitExceeded: false,
  renameLookupTimedOut: false
}

export const NARROW_HEADER_FIXTURE_STORE = {
  settings: getDefaultSettings('/home/fixture'),
  repos: [NARROW_REPO],
  worktreesByRepo: { [NARROW_REPO.id]: [NARROW_WT] },
  activeWorktreeId: NARROW_WT.id,
  openFiles: [NARROW_HEADER_FILE],
  activeFileId: NARROW_HEADER_FILE.id,
  gitStatusHeadByWorktree: { [NARROW_WT.id]: NARROW_HEAD },
  inlineChatCapabilitiesByHost: { local: { supported: true } },
  ensureInlineChatRepoSubscribed: () => () => {},
  inlineChatFileResolutions: {
    [NARROW_KEY]: {
      key: NARROW_KEY,
      request: NARROW_REQ,
      status: 'ready' as const,
      result: NARROW_RESULT,
      error: null,
      stale: false,
      generation: 1,
      updatedAt: FIXTURE_BASE_TIME
    }
  }
}
