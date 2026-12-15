import { describe, expect, it } from 'vitest'
import type { Repo } from '../../../../../shared/repository/repo-types'
import { FLOATING_TERMINAL_WORKTREE_ID } from '../../../../../shared/workspace/identity/floating-workspace-id'
import { composeWorktreeId } from '../../../../../shared/worktree/id'
import type { Worktree } from '../../../../../shared/worktree/types'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { findKnownWorktreeById } from '@/store/slices/worktrees/listing/detected-worktree-meta'
import {
  resolveInlineChatSelectionEligibility,
  type InlineChatEligibilityStoreState
} from './inline-chat-selection-eligibility'

const HEAD_SHA = '1111111111111111111111111111111111111111'
const BASE_SHA = '2222222222222222222222222222222222222222'
const COMMIT_SHA = '3333333333333333333333333333333333333333'
const PARENT_SHA = '4444444444444444444444444444444444444444'
const FRESH_SHA = '5555555555555555555555555555555555555555'
const LOCAL_WT_ID = composeWorktreeId('repo-local', '/code/app')

function makeWorktree(
  overrides: Partial<Worktree> & Pick<Worktree, 'id' | 'repoId' | 'path'>
): Worktree {
  return {
    displayName: 'app',
    comment: '',
    linkedIssue: null,
    linkedPR: null,
    linkedLinearIssue: null,
    isArchived: false,
    isUnread: false,
    isPinned: false,
    sortOrder: 0,
    lastActivityAt: 0,
    head: HEAD_SHA,
    branch: 'main',
    isBare: false,
    isMainWorktree: true,
    ...overrides
  }
}

function makeRepo(overrides: Partial<Repo> & Pick<Repo, 'id' | 'path'>): Repo {
  return { displayName: 'app', badgeColor: '#000', addedAt: 0, ...overrides }
}

function makeOpenFile(overrides: Partial<OpenFile> = {}): OpenFile {
  return {
    id: 'file-1',
    filePath: '/code/app/src/index.ts',
    relativePath: 'src/index.ts',
    worktreeId: LOCAL_WT_ID,
    language: 'typescript',
    isDirty: false,
    mode: 'edit',
    ...overrides
  }
}

function makeBaseState(
  overrides: Partial<InlineChatEligibilityStoreState> & {
    readonly worktreesByRepo?: Record<string, Worktree[]>
  } = {}
): InlineChatEligibilityStoreState {
  const directSshWorktreeId = composeWorktreeId('repo-direct-ssh', '/srv/app')
  const nestedSshWorktreeId = composeWorktreeId('repo-nested-ssh', '/srv/nested')
  const twinWorktreeId = composeWorktreeId('repo-twin', '/code/twin')
  const wslWorktreeId = composeWorktreeId('repo-wsl', '/home/dev/app')
  const remoteWorktreeId = composeWorktreeId('repo-remote', '/home/orca/app')

  const localWt = makeWorktree({
    id: LOCAL_WT_ID,
    repoId: 'repo-local',
    path: '/code/app',
    hostId: 'local'
  })
  const directSshWt = makeWorktree({
    id: directSshWorktreeId,
    repoId: 'repo-direct-ssh',
    path: '/srv/app',
    hostId: 'ssh:prod-box'
  })
  const nestedSshWt = makeWorktree({
    id: nestedSshWorktreeId,
    repoId: 'repo-nested-ssh',
    path: '/srv/nested',
    hostId: 'ssh:inner-box',
    runtimeOwnerEnvironmentId: 'env-1'
  })
  const twinLocalWt = makeWorktree({
    id: twinWorktreeId,
    repoId: 'repo-twin',
    path: '/code/twin',
    hostId: 'local',
    head: BASE_SHA
  })
  const twinRemoteWt = makeWorktree({
    id: twinWorktreeId,
    repoId: 'repo-twin',
    path: '/code/twin',
    hostId: 'runtime:env-1',
    runtimeOwnerEnvironmentId: 'env-1',
    head: COMMIT_SHA
  })
  const wslWt = makeWorktree({
    id: wslWorktreeId,
    repoId: 'repo-wsl',
    path: '/home/dev/app',
    hostId: 'runtime:wsl%3AUbuntu',
    runtimeOwnerEnvironmentId: 'wsl:Ubuntu'
  })
  const remoteWt = makeWorktree({
    id: remoteWorktreeId,
    repoId: 'repo-remote',
    path: '/home/orca/app',
    hostId: 'runtime:env-1',
    runtimeOwnerEnvironmentId: 'env-1'
  })

  const worktreesByRepo: Record<string, Worktree[]> = overrides.worktreesByRepo ?? {
    'repo-local': [localWt],
    'repo-direct-ssh': [directSshWt],
    'repo-nested-ssh': [nestedSshWt],
    'repo-twin': [twinLocalWt, twinRemoteWt],
    'repo-wsl': [wslWt],
    'repo-remote': [remoteWt]
  }
  const repos = [
    makeRepo({ id: 'repo-local', path: '/code/app', executionHostId: 'local' }),
    makeRepo({ id: 'folder-repo', path: '/notes', kind: 'folder', executionHostId: 'local' }),
    makeRepo({
      id: 'repo-direct-ssh',
      path: '/srv/app',
      connectionId: 'prod-box',
      executionHostId: 'ssh:prod-box'
    }),
    makeRepo({ id: 'repo-nested-ssh', path: '/srv/nested', executionHostId: 'runtime:env-1' }),
    makeRepo({ id: 'repo-twin', path: '/code/twin', executionHostId: 'local' }),
    makeRepo({ id: 'repo-twin', path: '/code/twin', executionHostId: 'runtime:env-1' }),
    makeRepo({ id: 'repo-wsl', path: '/home/dev/app', executionHostId: 'runtime:wsl%3AUbuntu' }),
    makeRepo({ id: 'repo-remote', path: '/home/orca/app', executionHostId: 'runtime:env-1' })
  ]
  const projectGroups = [
    {
      id: 'group-local',
      name: 'Local',
      repoIds: ['repo-local', 'folder-repo'],
      createdAt: 0,
      executionHostId: 'local' as const
    }
  ]
  const folderWorkspaces = [
    {
      id: 'notes',
      name: 'Notes',
      folderPath: '/notes',
      badgeColor: '#000',
      addedAt: 0,
      createdAt: 0,
      updatedAt: 0,
      lastActivityAt: 0,
      linkedTask: null,
      isArchived: false,
      isUnread: false,
      isPinned: false,
      sortOrder: 0,
      comment: '',
      executionHostId: 'local' as const,
      projectGroupId: 'group-local'
    }
  ]
  const catalogState = {
    repos,
    projectGroups,
    folderWorkspaces,
    worktreesByRepo,
    detectedWorktreesByRepo: {},
    floatingWorkspacePath: '/home/user'
  }

  const openFiles: OpenFile[] = []
  const activeFileId: string | null = null

  return {
    ...catalogState,
    openFiles,
    activeFileId,
    inlineChatCapabilitiesByHost: {},
    inlineChatFileResolutions: {},
    editorDrafts: {},
    gitStatusHeadByWorktree: {},
    gitBranchCompareSummaryByWorktree: {},
    ...overrides,
    worktreesByRepo,
    // Use the actual host-qualified production worktree resolver, never a host-ignorant test double.
    getKnownWorktreeById: (id, executionHostId) =>
      findKnownWorktreeById(catalogState, id, executionHostId)
  }
}

describe('inline-chat Spec §1 eligibility, host ownership, and viewTarget invariants', () => {
  it('keeps the edit-tab owner while using the renamed HEAD path and matching working-tree key', () => {
    const file = makeOpenFile()
    const state = makeBaseState({
      openFiles: [file],
      gitStatusByWorktree: {
        [LOCAL_WT_ID]: [
          { path: file.relativePath, area: 'staged', status: 'renamed', oldPath: 'src/old.ts' }
        ]
      }
    })
    const resolve = (side: 'original' | 'modified') =>
      resolveInlineChatSelectionEligibility({
        state,
        worktreeId: LOCAL_WT_ID,
        side,
        relativePath: file.relativePath,
        context: { fileId: file.id }
      })
    expect(resolve('original')).toMatchObject({
      fileId: file.id,
      filePath: 'src/old.ts',
      viewTarget: { kind: 'commit', commitSha: HEAD_SHA }
    })
    expect(resolve('modified')?.resolutionKey).toContain('src/old.ts')
  })

  it('fails closed on direct SSH, nested SSH, ambiguous twins, unresolved owners, and invalid PR/selector inputs', () => {
    const state = makeBaseState()
    const check = (
      worktreeId: string | null,
      context?: Parameters<typeof resolveInlineChatSelectionEligibility>[0]['context'],
      customState = state,
      side?: 'original' | 'modified'
    ) =>
      resolveInlineChatSelectionEligibility({
        state: customState,
        relativePath: 'src/index.ts',
        worktreeId,
        side,
        context
      })

    expect(check(composeWorktreeId('repo-direct-ssh', '/srv/app'))).toBeNull()
    expect(
      check(composeWorktreeId('repo-nested-ssh', '/srv/nested'), { runtimeEnvironmentId: 'env-1' })
    ).toBeNull()
    expect(check(composeWorktreeId('repo-twin', '/code/twin'))).toBeNull()
    expect(
      check(LOCAL_WT_ID, { runtimeEnvironmentId: 'unresolved-owner', worktreePath: '/code/app' })
    ).toBeNull()
    expect(check('github-pr:org/repo#42')).toBeNull()

    // Null/empty worktreeId must never wildcard onto a sibling open file.
    const siblingEdit = makeOpenFile({ id: 'sibling-edit', isDirty: true })
    expect(
      check(
        null,
        undefined,
        makeBaseState({
          openFiles: [siblingEdit],
          activeFileId: siblingEdit.id,
          editorDrafts: { 'sibling-edit': 'sibling draft' }
        }),
        'modified'
      )
    ).toBeNull()

    // PR diff rejects missing/empty/synthetic/unknown selectors, non-commit targets, and path mismatches.
    const invalidPrContexts = [
      { worktreePath: '/code/app', viewTarget: { kind: 'commit' as const, commitSha: COMMIT_SHA } },
      {
        worktreePath: '/code/app',
        worktreeSelector: 'id:',
        viewTarget: { kind: 'commit' as const, commitSha: COMMIT_SHA }
      },
      {
        worktreePath: '/code/app',
        worktreeSelector: 'id:not-owned',
        viewTarget: { kind: 'commit' as const, commitSha: COMMIT_SHA }
      },
      {
        worktreePath: '/code/app',
        worktreeSelector: 'id:github-pr:org/repo#42',
        viewTarget: { kind: 'commit' as const, commitSha: COMMIT_SHA }
      },
      {
        worktreePath: '/notes',
        worktreeSelector: 'id:folder:notes',
        viewTarget: { kind: 'commit' as const, commitSha: COMMIT_SHA }
      },
      {
        worktreePath: '/home/user',
        worktreeSelector: `id:${FLOATING_TERMINAL_WORKTREE_ID}`,
        viewTarget: { kind: 'commit' as const, commitSha: COMMIT_SHA }
      },
      {
        worktreePath: '/code/app',
        worktreeSelector: LOCAL_WT_ID,
        viewTarget: { kind: 'working-tree' as const, headSha: HEAD_SHA }
      },
      {
        worktreePath: '/wrong/path',
        worktreeSelector: LOCAL_WT_ID,
        viewTarget: { kind: 'commit' as const, commitSha: COMMIT_SHA }
      }
    ]
    for (const context of invalidPrContexts) {
      expect(check('github-pr:org/repo#42', context)).toBeNull()
    }

    // Non-PR empty or unknown selectors must also fail closed even with supplied path.
    for (const worktreeSelector of ['', 'id:', 'id:not-owned']) {
      expect(check(LOCAL_WT_ID, { worktreeSelector, worktreePath: '/code/app' })).toBeNull()
    }

    // PR diff WITH verified commit target + real matching host-qualified owner/path is allowed.
    const prWithLocalCommit = check('github-pr:org/repo#42', {
      worktreePath: '/code/app',
      worktreeSelector: LOCAL_WT_ID,
      viewTarget: { kind: 'commit', commitSha: COMMIT_SHA }
    })
    expect(prWithLocalCommit?.hostId).toBe('local')
    expect(prWithLocalCommit?.worktree).toBe(`id:${LOCAL_WT_ID}`)
    expect(prWithLocalCommit?.viewTarget).toEqual({ kind: 'commit', commitSha: COMMIT_SHA })
  })

  it('blocks every Spec §1 disabled view, unsupported host capability, and unsafe relative path', () => {
    const blockedOpenFiles: OpenFile[] = [
      makeOpenFile({ mode: 'conflict-review' }),
      makeOpenFile({ mode: 'check-details' }),
      makeOpenFile({ mode: 'git-graph' }),
      makeOpenFile({ isUntitled: true }),
      makeOpenFile({ externalSshTargetId: 'ssh-1' }),
      makeOpenFile({ terminalArtifactGrantId: 'grant-1' }),
      makeOpenFile({ lspExternalDefinitionToken: 'lsp-1' }),
      makeOpenFile({ csvPreviewOnly: true }),
      makeOpenFile({ liveTail: true }),
      makeOpenFile({
        conflict: {
          kind: 'conflict-editable',
          conflictKind: 'both_modified',
          conflictStatus: 'unresolved',
          conflictStatusSource: 'git'
        }
      })
    ]

    for (const openFile of blockedOpenFiles) {
      const state = makeBaseState({ openFiles: [openFile], activeFileId: openFile.id })
      expect(
        resolveInlineChatSelectionEligibility({
          state,
          relativePath: openFile.relativePath,
          worktreeId: openFile.worktreeId
        })
      ).toBeNull()
    }

    const baseState = makeBaseState({
      inlineChatCapabilitiesByHost: {
        'runtime:env-1': { supported: false, reason: 'sqlite-unavailable' }
      }
    })
    expect(
      resolveInlineChatSelectionEligibility({
        state: baseState,
        relativePath: 'src/index.ts',
        worktreeId: composeWorktreeId('repo-remote', '/home/orca/app')
      })
    ).toBeNull()

    for (const badPath of [
      '',
      '/etc/passwd',
      '../secret.ts',
      'src\\index.ts',
      'C:\\code\\a.ts',
      'image.png',
      'manual.pdf'
    ]) {
      expect(
        resolveInlineChatSelectionEligibility({
          state: baseState,
          relativePath: badPath,
          worktreeId: LOCAL_WT_ID
        })
      ).toBeNull()
    }

    expect(
      resolveInlineChatSelectionEligibility({
        state: baseState,
        relativePath: 'src/index.ts',
        worktreeId: LOCAL_WT_ID,
        context: { disabled: true }
      })
    ).toBeNull()

    // Valid SVG markup and colon/dash filenames are allowed.
    expect(
      resolveInlineChatSelectionEligibility({
        state: baseState,
        relativePath: 'icons/logo.svg',
        worktreeId: LOCAL_WT_ID
      })?.filePath
    ).toBe('icons/logo.svg')
    expect(
      resolveInlineChatSelectionEligibility({
        state: baseState,
        relativePath: '-x/:foo.ts',
        worktreeId: LOCAL_WT_ID
      })?.filePath
    ).toBe('-x/:foo.ts')
  })

  it('excludes conflict-review even when inactive, eliminates active/sibling guesses, and isolates twin hosts', () => {
    const conflictReviewTab = makeOpenFile({
      id: 'conflict-overview-1',
      mode: 'conflict-review',
      filePath: '/code/app',
      relativePath: '',
      conflictReview: {
        source: 'live-summary',
        snapshotTimestamp: 1,
        entries: [{ path: 'src/conflicted.ts', conflictKind: 'both_modified' }]
      }
    })
    const otherActiveTab = makeOpenFile({ id: 'other-active-1', relativePath: 'src/other.ts' })
    const conflictState = makeBaseState({
      openFiles: [conflictReviewTab, otherActiveTab],
      activeFileId: otherActiveTab.id
    })
    expect(
      resolveInlineChatSelectionEligibility({
        state: conflictState,
        relativePath: 'src/conflicted.ts',
        worktreeId: LOCAL_WT_ID
      })
    ).toBeNull()

    const editTab = makeOpenFile({ id: 'edit-1', isDirty: true })
    const commitCompare = {
      commitOid: COMMIT_SHA,
      parentOid: PARENT_SHA,
      compareRef: COMMIT_SHA,
      baseRef: PARENT_SHA,
      compareVersion: '1'
    }
    const commitDiffTab = makeOpenFile({
      id: 'diff-1',
      mode: 'diff',
      diffSource: 'commit',
      commitCompare
    })
    const previewTab = makeOpenFile({
      id: 'preview-1',
      mode: 'markdown-preview',
      isDirty: false,
      relativePath: 'docs/guide.md',
      filePath: '/code/app/docs/guide.md',
      markdownPreviewSourceFileId: 'edit-md-1'
    })
    const mdEditTab = makeOpenFile({
      id: 'edit-md-1',
      isDirty: true,
      relativePath: 'docs/guide.md',
      filePath: '/code/app/docs/guide.md'
    })
    const mdCommitDiffTab = makeOpenFile({
      id: 'diff-md-1',
      mode: 'diff',
      diffSource: 'commit',
      relativePath: 'docs/guide.md',
      filePath: '/code/app/docs/guide.md',
      commitCompare
    })

    const splitState = makeBaseState({
      openFiles: [editTab, commitDiffTab, previewTab, mdEditTab, mdCommitDiffTab],
      activeFileId: commitDiffTab.id,
      editorDrafts: { 'edit-1': 'unsaved edit' }
    })

    const resolvedEdit = resolveInlineChatSelectionEligibility({
      state: splitState,
      relativePath: 'src/index.ts',
      worktreeId: LOCAL_WT_ID
    })
    expect(resolvedEdit?.fileId).toBe('edit-1')
    expect(resolvedEdit?.viewTarget).toEqual({ kind: 'working-tree', headSha: HEAD_SHA })
    expect(resolvedEdit?.liveText).toBe('unsaved edit')

    // Unqualified diff side with BOTH editTab (ChangesModeView) and commitDiffTab is ambiguous -> fail closed.
    expect(
      resolveInlineChatSelectionEligibility({
        state: splitState,
        relativePath: 'src/index.ts',
        worktreeId: LOCAL_WT_ID,
        side: 'original'
      })
    ).toBeNull()

    // Explicit fileId resolves ChangesModeView (HEAD) even while sibling commit diff is active.
    const changesModeOriginal = resolveInlineChatSelectionEligibility({
      state: splitState,
      relativePath: 'src/index.ts',
      worktreeId: LOCAL_WT_ID,
      side: 'original',
      context: { fileId: editTab.id }
    })
    expect(changesModeOriginal?.fileId).toBe('edit-1')
    expect(changesModeOriginal?.viewTarget).toEqual({ kind: 'commit', commitSha: HEAD_SHA })

    // Explicit fileId resolves commit diff even while editTab is active.
    const commitDiffOriginal = resolveInlineChatSelectionEligibility({
      state: { ...splitState, activeFileId: editTab.id },
      relativePath: 'src/index.ts',
      worktreeId: LOCAL_WT_ID,
      side: 'original',
      context: { fileId: commitDiffTab.id }
    })
    expect(commitDiffOriginal?.fileId).toBe('diff-1')
    expect(commitDiffOriginal?.viewTarget).toEqual({ kind: 'commit', commitSha: PARENT_SHA })

    // Unqualified markdown-preview never inherits an active sibling commit diff.
    expect(
      resolveInlineChatSelectionEligibility({
        state: { ...splitState, activeFileId: mdCommitDiffTab.id },
        relativePath: 'docs/guide.md',
        worktreeId: LOCAL_WT_ID,
        defaultSurfaceKind: 'markdown-preview'
      })
    ).toBeNull()

    // Qualified markdown-preview resolves to working-tree and reflects dirty source even when preview.isDirty is false.
    const qualifiedPreview = resolveInlineChatSelectionEligibility({
      state: { ...splitState, activeFileId: mdCommitDiffTab.id },
      relativePath: 'docs/guide.md',
      worktreeId: LOCAL_WT_ID,
      defaultSurfaceKind: 'markdown-preview',
      context: { fileId: previewTab.id }
    })
    expect(qualifiedPreview?.fileId).toBe('preview-1')
    expect(qualifiedPreview?.viewTarget).toEqual({ kind: 'working-tree', headSha: HEAD_SHA })
    expect(qualifiedPreview?.isDirty).toBe(true)
    expect(qualifiedPreview?.dirtySourceFileId).toBe('edit-md-1')
    expect(qualifiedPreview?.liveText).toBeUndefined()

    // Stale/closed fileId or mismatched surface/path must fail closed.
    expect(
      resolveInlineChatSelectionEligibility({
        state: splitState,
        relativePath: 'src/index.ts',
        worktreeId: LOCAL_WT_ID,
        context: { fileId: 'closed-tab-id' }
      })
    ).toBeNull()
    expect(
      resolveInlineChatSelectionEligibility({
        state: splitState,
        relativePath: 'src/other.ts',
        worktreeId: LOCAL_WT_ID,
        context: { fileId: editTab.id }
      })
    ).toBeNull()
    expect(
      resolveInlineChatSelectionEligibility({
        state: splitState,
        relativePath: 'docs/guide.md',
        worktreeId: LOCAL_WT_ID,
        side: 'original',
        context: { fileId: previewTab.id }
      })
    ).toBeNull()

    // Same-path local/remote twins never share drafts across hosts.
    const twinWorktreeId = composeWorktreeId('repo-twin', '/code/twin')
    const remoteTwinTab = makeOpenFile({
      id: 'twin-remote',
      isDirty: true,
      filePath: '/code/twin/src/index.ts',
      worktreeId: twinWorktreeId,
      runtimeEnvironmentId: 'env-1'
    })
    const twinState = makeBaseState({
      openFiles: [remoteTwinTab],
      activeFileId: remoteTwinTab.id,
      editorDrafts: { 'twin-remote': 'remote dirty draft' }
    })
    const localTwinSelection = resolveInlineChatSelectionEligibility({
      state: twinState,
      relativePath: 'src/index.ts',
      worktreeId: twinWorktreeId,
      context: { runtimeEnvironmentId: null }
    })
    expect(localTwinSelection?.hostId).toBe('local')
    expect(localTwinSelection?.fileId).toBeNull()
    expect(localTwinSelection?.isDirty).toBe(false)
    expect(localTwinSelection?.liveText).toBeUndefined()

    const remoteTwinSelection = resolveInlineChatSelectionEligibility({
      state: twinState,
      relativePath: 'src/index.ts',
      worktreeId: twinWorktreeId,
      context: { fileId: remoteTwinTab.id, runtimeEnvironmentId: 'env-1' }
    })
    expect(remoteTwinSelection?.hostId).toBe('runtime:env-1')
    expect(remoteTwinSelection?.liveText).toBe('remote dirty draft')

    // Explicit liveText: null must not mask store draft or bypass dirty-source handling.
    const nullLiveTextEligible = resolveInlineChatSelectionEligibility({
      state: splitState,
      relativePath: 'src/index.ts',
      worktreeId: LOCAL_WT_ID,
      context: { fileId: editTab.id, liveText: null }
    })
    expect(nullLiveTextEligible?.isDirty).toBe(true)
    expect(nullLiveTextEligible?.liveText).toBe('unsaved edit')
  })

  it('derives Spec §4.2 viewTarget for folder, working-tree, index, commit, branch, and rejects missing SHAs', () => {
    const state = makeBaseState()
    expect(
      resolveInlineChatSelectionEligibility({
        state,
        relativePath: 'note.md',
        worktreeId: 'folder:notes'
      })?.viewTarget
    ).toEqual({ kind: 'folder' })
    expect(
      resolveInlineChatSelectionEligibility({
        state,
        relativePath: 'src/index.ts',
        worktreeId: composeWorktreeId('repo-wsl', '/home/dev/app')
      })
    ).toMatchObject({
      hostId: 'runtime:wsl%3AUbuntu',
      viewTarget: { kind: 'working-tree', headSha: HEAD_SHA }
    })

    const targetOf = (
      openFile: OpenFile,
      side: 'original' | 'modified',
      context?: Parameters<typeof resolveInlineChatSelectionEligibility>[0]['context']
    ) =>
      resolveInlineChatSelectionEligibility({
        state: makeBaseState({ openFiles: [openFile], activeFileId: openFile.id }),
        relativePath: 'src/index.ts',
        worktreeId: LOCAL_WT_ID,
        side,
        context
      })?.viewTarget

    const unstagedDiff = makeOpenFile({ mode: 'diff', diffSource: 'unstaged' })
    expect(targetOf(unstagedDiff, 'original')).toEqual({ kind: 'index', headSha: HEAD_SHA })
    expect(targetOf(unstagedDiff, 'modified')).toEqual({ kind: 'working-tree', headSha: HEAD_SHA })

    const stagedDiff = makeOpenFile({ mode: 'diff', diffSource: 'staged' })
    expect(targetOf(stagedDiff, 'original')).toEqual({ kind: 'commit', commitSha: HEAD_SHA })
    expect(targetOf(stagedDiff, 'modified')).toEqual({ kind: 'index', headSha: HEAD_SHA })

    const rootCommitDiff = makeOpenFile({
      mode: 'diff',
      diffSource: 'commit',
      commitCompare: {
        commitOid: COMMIT_SHA,
        parentOid: null,
        compareRef: COMMIT_SHA,
        baseRef: '',
        compareVersion: '1'
      }
    })
    expect(targetOf(rootCommitDiff, 'original')).toBeUndefined()
    expect(targetOf(rootCommitDiff, 'modified')).toEqual({ kind: 'commit', commitSha: COMMIT_SHA })

    const branchDiff = makeOpenFile({
      mode: 'diff',
      diffSource: 'branch',
      branchCompare: {
        baseRef: 'main',
        baseOid: PARENT_SHA,
        compareRef: 'HEAD',
        headOid: COMMIT_SHA,
        mergeBase: BASE_SHA,
        compareVersion: '1'
      }
    })
    expect(targetOf(branchDiff, 'original')).toEqual({ kind: 'commit', commitSha: BASE_SHA })
    expect(targetOf(branchDiff, 'modified')).toEqual({ kind: 'commit', commitSha: COMMIT_SHA })

    const stagedCombined = makeOpenFile({
      mode: 'diff',
      diffSource: 'combined-uncommitted',
      combinedAreaFilter: 'staged',
      relativePath: ''
    })
    expect(targetOf(stagedCombined, 'original', { combinedSectionArea: 'staged' })).toEqual({
      kind: 'commit',
      commitSha: HEAD_SHA
    })
    expect(targetOf(stagedCombined, 'modified', { combinedSectionArea: 'staged' })).toEqual({
      kind: 'index',
      headSha: HEAD_SHA
    })
    // Unstaged section inside a staged-filtered snapshot must refuse both sides (and omitted area).
    expect(
      targetOf(stagedCombined, 'original', { combinedSectionArea: 'unstaged' })
    ).toBeUndefined()
    expect(
      targetOf(stagedCombined, 'modified', { combinedSectionArea: 'unstaged' })
    ).toBeUndefined()
    expect(targetOf(stagedCombined, 'modified')).toBeUndefined()

    const unstagedCombined = makeOpenFile({
      mode: 'diff',
      diffSource: 'combined-uncommitted',
      combinedAreaFilter: 'unstaged',
      relativePath: ''
    })
    expect(targetOf(unstagedCombined, 'original', { combinedSectionArea: 'unstaged' })).toEqual({
      kind: 'index',
      headSha: HEAD_SHA
    })
    expect(targetOf(unstagedCombined, 'modified', { combinedSectionArea: 'unstaged' })).toEqual({
      kind: 'working-tree',
      headSha: HEAD_SHA
    })
    // Reverse transition: staged section inside an unstaged-filtered snapshot refuses both sides.
    expect(
      targetOf(unstagedCombined, 'original', { combinedSectionArea: 'staged' })
    ).toBeUndefined()
    expect(
      targetOf(unstagedCombined, 'modified', { combinedSectionArea: 'staged' })
    ).toBeUndefined()

    expect(
      targetOf(
        makeOpenFile({ mode: 'diff', diffSource: 'combined-uncommitted', relativePath: '' }),
        'modified',
        { combinedSectionArea: 'unstaged' }
      )
    ).toBeUndefined()
    expect(
      targetOf(
        makeOpenFile({ mode: 'diff', diffSource: 'combined-all', relativePath: '' }),
        'modified',
        { combinedSectionArea: 'unstaged' }
      )
    ).toBeUndefined()
  })

  it('uses only host-qualified HEAD for cross-host twins (real findKnownWorktreeById) and preserves fresh single-owner status', () => {
    const twinId = composeWorktreeId('repo-twin', '/code/twin')
    const remoteTwinEdit = makeOpenFile({
      id: 'twin-remote-edit',
      filePath: '/code/twin/src/index.ts',
      worktreeId: twinId,
      runtimeEnvironmentId: 'env-1'
    })
    const localTwinEdit = makeOpenFile({
      id: 'twin-local-edit',
      filePath: '/code/twin/src/index.ts',
      worktreeId: twinId,
      runtimeEnvironmentId: null
    })
    const twinState = makeBaseState({
      openFiles: [remoteTwinEdit, localTwinEdit],
      activeFileId: remoteTwinEdit.id,
      // Local status poll overwrote the id-only status & branch summary slots with BASE_SHA (222...).
      gitStatusHeadByWorktree: { [twinId]: BASE_SHA, [LOCAL_WT_ID]: FRESH_SHA },
      gitBranchCompareSummaryByWorktree: {
        [twinId]: {
          baseRef: 'main',
          baseOid: PARENT_SHA,
          compareRef: 'HEAD',
          headOid: BASE_SHA,
          mergeBase: PARENT_SHA,
          changedFiles: 0,
          status: 'ready'
        }
      }
    })

    // Remote twin (head = 333...) must NEVER borrow local's id-only status (222...).
    const remoteChangesOrig = resolveInlineChatSelectionEligibility({
      state: twinState,
      relativePath: 'src/index.ts',
      worktreeId: twinId,
      side: 'original',
      context: { fileId: remoteTwinEdit.id, runtimeEnvironmentId: 'env-1' }
    })
    expect(remoteChangesOrig?.viewTarget).toEqual({ kind: 'commit', commitSha: COMMIT_SHA })

    const localChangesOrig = resolveInlineChatSelectionEligibility({
      state: twinState,
      relativePath: 'src/index.ts',
      worktreeId: twinId,
      side: 'original',
      context: { fileId: localTwinEdit.id, runtimeEnvironmentId: null }
    })
    expect(localChangesOrig?.viewTarget).toEqual({ kind: 'commit', commitSha: BASE_SHA })

    // Single-owner worktree still prefers fresher gitStatusHeadByWorktree (555... over 111...).
    const singleOwnerEdit = makeOpenFile({ id: 'single-edit', worktreeId: LOCAL_WT_ID })
    const freshSingle = resolveInlineChatSelectionEligibility({
      state: { ...twinState, openFiles: [singleOwnerEdit] },
      relativePath: 'src/index.ts',
      worktreeId: LOCAL_WT_ID,
      side: 'original',
      context: { fileId: singleOwnerEdit.id }
    })
    expect(freshSingle?.viewTarget).toEqual({ kind: 'commit', commitSha: FRESH_SHA })

    // Remote twin with missing host-qualified HEAD fails closed instead of borrowing id-only 222....
    const missingHeadRemoteState = makeBaseState({
      worktreesByRepo: {
        'repo-twin': [
          makeWorktree({
            id: twinId,
            repoId: 'repo-twin',
            path: '/code/twin',
            hostId: 'local',
            head: BASE_SHA
          }),
          makeWorktree({
            id: twinId,
            repoId: 'repo-twin',
            path: '/code/twin',
            hostId: 'runtime:env-1',
            runtimeOwnerEnvironmentId: 'env-1',
            head: ''
          })
        ]
      },
      openFiles: [remoteTwinEdit],
      gitStatusHeadByWorktree: { [twinId]: BASE_SHA },
      gitBranchCompareSummaryByWorktree: twinState.gitBranchCompareSummaryByWorktree
    })
    expect(
      resolveInlineChatSelectionEligibility({
        state: missingHeadRemoteState,
        relativePath: 'src/index.ts',
        worktreeId: twinId,
        side: 'original',
        context: { fileId: remoteTwinEdit.id, runtimeEnvironmentId: 'env-1' }
      })
    ).toBeNull()
    expect(
      resolveInlineChatSelectionEligibility({
        state: missingHeadRemoteState,
        relativePath: 'src/index.ts',
        worktreeId: twinId,
        context: { fileId: remoteTwinEdit.id, runtimeEnvironmentId: 'env-1' }
      })
    ).toBeNull()
  })
})
