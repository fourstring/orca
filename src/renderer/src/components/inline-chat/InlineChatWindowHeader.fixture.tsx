import type {
  ResolvedInlineAnchor,
  ResolvedInlineChatThread
} from '../../../../shared/inline-chat/inline-chat-types'
import { getInlineChatCopy } from '@/i18n/inline-chat-copy'
import { useTranslate } from '@/i18n/use-translate'
import { defineFixture } from '../../component-fixtures/component-fixture'
import { InlineChatWindowHeader } from './InlineChatWindowHeader'

const noop = (): void => {}
const noopSelect = (_anchorId: string, _threadId: string, _sessionId: string): void => {}
const noopRename = (_threadId: string, _title: string): void => {}
const noopDelete = (_threadId: string): void => {}
const noopBranch = (_threadId: string): void => {}

const BASE_TIME = 1_760_000_000_000

const WORKING_ROOT_THREAD: ResolvedInlineChatThread = {
  threadId: 'thread-root-1',
  anchorId: 'anchor-commit-1',
  sessionId: 'session-root-1',
  parentThreadId: null,
  forkSourceItemId: null,
  forkKind: 'root',
  originWorkspaceId: 'ws-main',
  originWorktreeIdentityKey: 'wt2:main',
  isForeignWorktree: false,
  agentId: 'claude',
  supportsPermissionMode: true,
  liveState: 'working',
  title: 'Why does hunk mapping skip empty insertions?',
  messageCount: 4,
  createdAt: BASE_TIME,
  updatedAt: BASE_TIME + 10_000
}

const NATIVE_FORK_THREAD: ResolvedInlineChatThread = {
  threadId: 'thread-fork-1',
  anchorId: 'anchor-commit-1',
  sessionId: 'session-fork-1',
  parentThreadId: 'thread-root-1',
  forkSourceItemId: 'item-2',
  forkKind: 'native-fork',
  originWorkspaceId: 'ws-main',
  originWorktreeIdentityKey: 'wt2:main',
  isForeignWorktree: false,
  agentId: 'claude',
  supportsPermissionMode: true,
  liveState: 'waiting-approval',
  title: 'Check EOF no-newline edge case',
  messageCount: 6,
  createdAt: BASE_TIME + 20_000,
  updatedAt: BASE_TIME + 25_000
}

const CROSS_WORKTREE_CHILD_THREAD: ResolvedInlineChatThread = {
  threadId: 'thread-branch-1',
  anchorId: 'anchor-commit-1',
  sessionId: 'session-branch-1',
  parentThreadId: 'thread-fork-1',
  forkSourceItemId: 'item-5',
  forkKind: 'cross-worktree-branch',
  originWorkspaceId: 'ws-feature',
  originWorktreeIdentityKey: 'wt2:feature',
  isForeignWorktree: true,
  agentId: 'codex',
  supportsPermissionMode: true,
  liveState: 'idle',
  title: 'Follow-up in release-branch worktree',
  messageCount: 2,
  createdAt: BASE_TIME + 40_000,
  updatedAt: BASE_TIME + 42_000
}

const OVERLAPPING_UNCOMMITTED_THREAD: ResolvedInlineChatThread = {
  threadId: 'thread-uncommitted-1',
  anchorId: 'anchor-uncommitted-2',
  sessionId: 'session-uncommitted-1',
  parentThreadId: null,
  forkSourceItemId: null,
  forkKind: 'root',
  originWorkspaceId: 'ws-main',
  originWorktreeIdentityKey: 'wt2:main',
  isForeignWorktree: false,
  agentId: 'claude',
  supportsPermissionMode: true,
  liveState: 'idle',
  title: 'Should uncommitted edits guard null HEAD?',
  messageCount: 3,
  createdAt: BASE_TIME + 50_000,
  updatedAt: BASE_TIME + 55_000
}

const ANCHORED_COMMIT_ANCHOR: ResolvedInlineAnchor = {
  anchorId: 'anchor-commit-1',
  anchorKind: 'commit',
  uncommittedSource: null,
  originCommitSha: 'a1b2c3d4e5f6789012345678901234567890abcd',
  originCommitSubject: 'fix(inline-chat): preserve half-open Monaco column ranges',
  originCommitTimestamp: BASE_TIME - 60_000,
  baseCommitSha: null,
  anchorFilePath: 'src/shared/inline-chat/git-hunk-line-mapper.ts',
  originalRange: { startLine: 12, startCol: 1, endLine: 18, endCol: 34 },
  selectedRawText: 'const nextOffset = offset + newCount',
  selectedVisibleText: null,
  visibleTextOccurrence: null,
  mdBlockStartLine: null,
  mdBlockEndLine: null,
  isFromHistoricalCommit: true,
  isAncestorCommit: true,
  resolution: {
    kind: 'anchored',
    currentStartLine: 14,
    currentStartCol: 1,
    currentEndLine: 20,
    currentEndCol: 34
  },
  threads: [WORKING_ROOT_THREAD, NATIVE_FORK_THREAD, CROSS_WORKTREE_CHILD_THREAD]
}

const OVERLAPPING_UNCOMMITTED_ANCHOR: ResolvedInlineAnchor = {
  anchorId: 'anchor-uncommitted-2',
  anchorKind: 'uncommitted',
  uncommittedSource: 'working-tree',
  originCommitSha: null,
  originCommitSubject: null,
  originCommitTimestamp: null,
  baseCommitSha: 'a1b2c3d4e5f6789012345678901234567890abcd',
  anchorFilePath: 'src/shared/inline-chat/git-hunk-line-mapper.ts',
  originalRange: { startLine: 16, startCol: 1, endLine: 24, endCol: 18 },
  selectedRawText: 'if (headSha === null) return null',
  selectedVisibleText: null,
  visibleTextOccurrence: null,
  mdBlockStartLine: null,
  mdBlockEndLine: null,
  isFromHistoricalCommit: false,
  isAncestorCommit: true,
  resolution: {
    kind: 'anchored',
    currentStartLine: 16,
    currentStartCol: 1,
    currentEndLine: 24,
    currentEndCol: 18
  },
  threads: [OVERLAPPING_UNCOMMITTED_THREAD]
}

const SINGLE_WORKING_ANCHOR: ResolvedInlineAnchor = {
  ...ANCHORED_COMMIT_ANCHOR,
  threads: [WORKING_ROOT_THREAD]
}

const UNANCHORED_FOREIGN_THREAD: ResolvedInlineChatThread = {
  ...CROSS_WORKTREE_CHILD_THREAD,
  threadId: 'thread-foreign-1',
  anchorId: 'anchor-unanchored-1',
  parentThreadId: null,
  forkKind: 'root',
  title: 'Audit retry backoff after rebase',
  liveState: 'idle',
  isForeignWorktree: true
}

const UNANCHORED_COMMIT_ANCHOR: ResolvedInlineAnchor = {
  ...ANCHORED_COMMIT_ANCHOR,
  anchorId: 'anchor-unanchored-1',
  originCommitSha: '9f8e7d6c5b4a32109876543210fedcba98765432',
  originCommitSubject: 'refactor(inline-chat): extract hunk line projector',
  resolution: {
    kind: 'unanchored',
    reason: 'modified-in-commit'
  },
  threads: [UNANCHORED_FOREIGN_THREAD]
}

const NO_APPROVAL_THREAD: ResolvedInlineChatThread = {
  ...WORKING_ROOT_THREAD,
  threadId: 'thread-pi-1',
  anchorId: 'anchor-pi-1',
  agentId: 'pi',
  supportsPermissionMode: false,
  liveState: 'idle',
  title: 'Explain cache invalidation order'
}

const NO_APPROVAL_ANCHOR: ResolvedInlineAnchor = {
  ...ANCHORED_COMMIT_ANCHOR,
  anchorId: 'anchor-pi-1',
  threads: [NO_APPROVAL_THREAD]
}

const SINGLE_ANCHOR_LIST = [SINGLE_WORKING_ANCHOR]
const OVERLAPPING_ANCHORS = [ANCHORED_COMMIT_ANCHOR, OVERLAPPING_UNCOMMITTED_ANCHOR]
const UNANCHORED_LIST = [UNANCHORED_COMMIT_ANCHOR]
const NO_APPROVAL_LIST = [NO_APPROVAL_ANCHOR]

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 150))

async function openTreeSwitcher(frame: HTMLElement): Promise<void> {
  const trigger = frame.querySelector<HTMLElement>('[data-inline-chat-switcher-trigger="true"]')
  trigger?.click()
  await settle()
}

export const defaultAnchored = defineFixture({
  width: 420,
  render: () => (
    <div className="bg-background">
      <InlineChatWindowHeader
        mode="thread"
        anchors={SINGLE_ANCHOR_LIST}
        activeAnchor={SINGLE_WORKING_ANCHOR}
        activeThread={WORKING_ROOT_THREAD}
        onSelectThread={noopSelect}
        onNewThread={noop}
        onRenameThread={noopRename}
        onDeleteThread={noopDelete}
        onMinimize={noop}
        onClose={noop}
      />
    </div>
  )
})

export const treeSwitcherOpen = defineFixture({
  width: 420,
  render: () => (
    <div className="min-h-80 bg-background">
      <InlineChatWindowHeader
        mode="thread"
        anchors={OVERLAPPING_ANCHORS}
        activeAnchor={ANCHORED_COMMIT_ANCHOR}
        activeThread={NATIVE_FORK_THREAD}
        onSelectThread={noopSelect}
        onNewThread={noop}
        onRenameThread={noopRename}
        onDeleteThread={noopDelete}
        onMinimize={noop}
        onClose={noop}
      />
    </div>
  ),
  interact: openTreeSwitcher
})

export const unanchoredAndForeignWorktree = defineFixture({
  width: 420,
  render: () => (
    <div className="bg-background">
      <InlineChatWindowHeader
        mode="thread"
        anchors={UNANCHORED_LIST}
        activeAnchor={UNANCHORED_COMMIT_ANCHOR}
        activeThread={UNANCHORED_FOREIGN_THREAD}
        onSelectThread={noopSelect}
        onNewThread={noop}
        onRenameThread={noopRename}
        onDeleteThread={noopDelete}
        onBranchInWorkspace={noopBranch}
        onMinimize={noop}
        onClose={noop}
      />
    </div>
  )
})

function NoApprovalAndDeleteRefusedFixture(): React.JSX.Element {
  const t = useTranslate()
  const copy = getInlineChatCopy(t)
  return (
    <div className="bg-background">
      <InlineChatWindowHeader
        mode="thread"
        anchors={NO_APPROVAL_LIST}
        activeAnchor={NO_APPROVAL_ANCHOR}
        activeThread={NO_APPROVAL_THREAD}
        errorMessage={copy.deleteRefused}
        onDismissError={noop}
        onSelectThread={noopSelect}
        onNewThread={noop}
        onRenameThread={noopRename}
        onDeleteThread={noopDelete}
        onMinimize={noop}
        onClose={noop}
      />
    </div>
  )
}

export const noApprovalAndDeleteRefused = defineFixture({
  width: 420,
  render: () => <NoApprovalAndDeleteRefusedFixture />
})
