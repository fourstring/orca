// @vitest-environment happy-dom
import * as monaco from 'monaco-editor/esm/vs/editor/editor.api.js'
import { afterEach, describe, expect, it } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import type { Repo } from '../../../../../shared/repository/repo-types'
import {
  InlineChatCreateParams,
  InlineChatReanchorParams
} from '../../../../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import { FLOATING_TERMINAL_WORKTREE_ID } from '../../../../../shared/workspace/identity/floating-workspace-id'
import { composeWorktreeId } from '../../../../../shared/worktree/id'
import type { Worktree } from '../../../../../shared/worktree/types'
import { useAppStore } from '@/store/index'
import { makeFolderWorkspace } from '@/store/folder-workspaces/folder-workspace.test-fixture'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { makeOpenFile as makeFixtureFile } from '@/store/slices/editor/types/open-file.test-fixture'
import { findKnownWorktreeById } from '@/store/slices/worktrees/listing/detected-worktree-meta'
import { makeWorktree as makeFixtureWorktree } from '@/store/slices/worktrees/worktree.test-fixture'
import { FIXTURE_UNANCHORED_ITEMS } from '@/components/inline-chat/inline-chat-drawer-data.test-fixture'
import { useSectionDraftSources } from '@/components/inline-chat/InlineChatSectionDrawer'
import { resolveEditorPanelInlineChatDrawerTarget } from '@/components/inline-chat/inline-chat-file-drawer-targets'
import { submitInlineChat } from '@/components/inline-chat/inline-chat-send'
import { canSubmitInlineChatDraft } from '@/components/inline-chat/inline-chat-submit-selection'
import { useInlineChatDrawerController } from '@/components/inline-chat/use-inline-chat-drawer-controller'
import { useInlineChatProjectionSource } from '@/components/inline-chat/use-inline-chat-floating-projection'
import { buildDiffViewerInlineChatSelectionMeta } from '../diff/monaco-view/diff-viewer-props'
import { useCombinedDiffSectionSelection } from '../diff/sections/use-combined-diff-section-selection'
import {
  captureCombinedSectionSource,
  stampCombinedDiffResult
} from '../loading/editor-panel-content-types'
import { installMonacoInlineChatActionBinding } from './inline-chat-monaco-action-binding'
import {
  resolveInlineChatSelectionEligibility,
  type InlineChatEligibilityStoreState
} from './inline-chat-selection-eligibility'

const [HEAD_SHA, BASE_SHA, COMMIT_SHA, PARENT_SHA, FRESH_SHA] = ['1', '2', '3', '4', '5'].map((c) =>
  c.repeat(40)
)
const LOCAL_WT_ID = composeWorktreeId('repo-local', '/code/app')

const makeWorktree = (o: Partial<Worktree> & Pick<Worktree, 'id' | 'repoId' | 'path'>): Worktree =>
  makeFixtureWorktree({ head: HEAD_SHA, branch: 'main', isMainWorktree: true, ...o })
const BASE_REPO = { displayName: 'app', badgeColor: '#000', addedAt: 0 }
const makeRepo = (o: Partial<Repo> & Pick<Repo, 'id' | 'path'>): Repo => ({ ...BASE_REPO, ...o })
const LOCAL_REPO = makeRepo({ id: 'repo-local', path: '/code/app', executionHostId: 'local' })
const wt = (r: string, p: string, hostId: Worktree['hostId'], env?: string, head = HEAD_SHA) =>
  makeWorktree({
    id: composeWorktreeId(r, p),
    repoId: r,
    path: p,
    hostId,
    head,
    ...(env ? { runtimeOwnerEnvironmentId: env } : {})
  })
const LOCAL_WT = wt('repo-local', '/code/app', 'local')
const makeOpenFile = (o: Partial<OpenFile> = {}): OpenFile =>
  makeFixtureFile({
    id: 'file-1',
    filePath: '/code/app/src/index.ts',
    relativePath: 'src/index.ts',
    worktreeId: LOCAL_WT_ID,
    ...o
  })

function makeBaseState(
  overrides: Partial<InlineChatEligibilityStoreState> & {
    readonly worktreesByRepo?: Record<string, Worktree[]>
  } = {}
): InlineChatEligibilityStoreState {
  const worktreesByRepo: Record<string, Worktree[]> = overrides.worktreesByRepo ?? {
    'repo-local': [LOCAL_WT],
    'repo-direct-ssh': [wt('repo-direct-ssh', '/srv/app', 'ssh:prod-box')],
    'repo-nested-ssh': [wt('repo-nested-ssh', '/srv/nested', 'ssh:inner-box', 'env-1')],
    'repo-twin': [
      wt('repo-twin', '/code/twin', 'local', undefined, BASE_SHA),
      wt('repo-twin', '/code/twin', 'runtime:env-1', 'env-1', COMMIT_SHA)
    ],
    'repo-wsl': [wt('repo-wsl', '/home/dev/app', 'runtime:wsl%3AUbuntu', 'wsl:Ubuntu')],
    'repo-remote': [wt('repo-remote', '/home/orca/app', 'runtime:env-1', 'env-1')]
  }
  const catalogState = {
    repos: [
      LOCAL_REPO,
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
    ],
    projectGroups: [
      {
        id: 'group-local',
        name: 'Local',
        repoIds: ['repo-local', 'folder-repo'],
        createdAt: 0,
        executionHostId: 'local' as const
      }
    ],
    folderWorkspaces: [
      makeFolderWorkspace({
        id: 'notes',
        name: 'Notes',
        folderPath: '/notes',
        executionHostId: 'local',
        projectGroupId: 'group-local'
      })
    ],
    worktreesByRepo,
    detectedWorktreesByRepo: {},
    floatingWorkspacePath: '/home/user'
  }
  return {
    ...catalogState,
    openFiles: [],
    activeFileId: null,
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

type EligInput = Parameters<typeof resolveInlineChatSelectionEligibility>[0]
const resolveElig = (
  state: InlineChatEligibilityStoreState,
  o: Partial<Omit<EligInput, 'state'>> = {}
) =>
  resolveInlineChatSelectionEligibility({
    state,
    relativePath: 'src/index.ts',
    worktreeId: LOCAL_WT_ID,
    ...o
  })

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
    expect(resolveElig(state, { side: 'original', context: { fileId: file.id } })).toMatchObject({
      fileId: file.id,
      filePath: 'src/old.ts',
      viewTarget: { kind: 'commit', commitSha: HEAD_SHA }
    })
    expect(
      resolveElig(state, { side: 'modified', context: { fileId: file.id } })?.resolutionKey
    ).toContain('src/old.ts')
  })

  it('fails closed on direct SSH, nested SSH, ambiguous twins, unresolved owners, and invalid PR/selector inputs', () => {
    const state = makeBaseState()
    const check = (
      worktreeId: string | null,
      context?: EligInput['context'],
      customState = state,
      side?: 'original' | 'modified'
    ) => resolveElig(customState, { worktreeId, side, context })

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
    const commitView = { kind: 'commit' as const, commitSha: COMMIT_SHA }
    for (const [worktreePath, worktreeSelector, viewTarget] of [
      ['/code/app', undefined, commitView],
      ['/code/app', 'id:', commitView],
      ['/code/app', 'id:not-owned', commitView],
      ['/code/app', 'id:github-pr:org/repo#42', commitView],
      ['/notes', 'id:folder:notes', commitView],
      ['/home/user', `id:${FLOATING_TERMINAL_WORKTREE_ID}`, commitView],
      ['/code/app', LOCAL_WT_ID, { kind: 'working-tree' as const, headSha: HEAD_SHA }],
      ['/wrong/path', LOCAL_WT_ID, commitView]
    ] as const) {
      expect(
        check('github-pr:org/repo#42', { worktreePath, worktreeSelector, viewTarget })
      ).toBeNull()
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
    const blockedSpecs: Partial<OpenFile>[] = [
      { mode: 'conflict-review' },
      { mode: 'check-details' },
      { mode: 'git-graph' },
      { isUntitled: true },
      { externalSshTargetId: 'ssh-1' },
      { terminalArtifactGrantId: 'grant-1' },
      { lspExternalDefinitionToken: 'lsp-1' },
      { csvPreviewOnly: true },
      { liveTail: true },
      {
        conflict: {
          kind: 'conflict-editable',
          conflictKind: 'both_modified',
          conflictStatus: 'unresolved',
          conflictStatusSource: 'git'
        }
      }
    ]
    for (const openFile of blockedSpecs.map(makeOpenFile)) {
      const state = makeBaseState({ openFiles: [openFile], activeFileId: openFile.id })
      expect(
        resolveElig(state, { relativePath: openFile.relativePath, worktreeId: openFile.worktreeId })
      ).toBeNull()
    }

    const baseState = makeBaseState({
      inlineChatCapabilitiesByHost: {
        'runtime:env-1': { supported: false, reason: 'sqlite-unavailable' }
      }
    })
    expect(
      resolveElig(baseState, { worktreeId: composeWorktreeId('repo-remote', '/home/orca/app') })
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
      expect(resolveElig(baseState, { relativePath: badPath })).toBeNull()
    }

    expect(resolveElig(baseState, { context: { disabled: true } })).toBeNull()

    // Valid SVG markup and colon/dash filenames are allowed.
    expect(resolveElig(baseState, { relativePath: 'icons/logo.svg' })?.filePath).toBe(
      'icons/logo.svg'
    )
    expect(resolveElig(baseState, { relativePath: '-x/:foo.ts' })?.filePath).toBe('-x/:foo.ts')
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
    expect(resolveElig(conflictState, { relativePath: 'src/conflicted.ts' })).toBeNull()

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
    const mdFile = (id: string, extra: Partial<OpenFile>) =>
      makeOpenFile({
        id,
        relativePath: 'docs/guide.md',
        filePath: '/code/app/docs/guide.md',
        ...extra
      })
    const previewTab = mdFile('preview-1', {
      mode: 'markdown-preview',
      isDirty: false,
      markdownPreviewSourceFileId: 'edit-md-1'
    })
    const mdEditTab = mdFile('edit-md-1', { isDirty: true })
    const mdCommitDiffTab = mdFile('diff-md-1', {
      mode: 'diff',
      diffSource: 'commit',
      commitCompare
    })

    const splitState = makeBaseState({
      openFiles: [editTab, commitDiffTab, previewTab, mdEditTab, mdCommitDiffTab],
      activeFileId: commitDiffTab.id,
      editorDrafts: { 'edit-1': 'unsaved edit' }
    })

    const resolvedEdit = resolveElig(splitState)
    expect(resolvedEdit?.fileId).toBe('edit-1')
    expect(resolvedEdit?.viewTarget).toEqual({ kind: 'working-tree', headSha: HEAD_SHA })
    expect(resolvedEdit?.liveText).toBe('unsaved edit')

    // Unqualified diff side with BOTH editTab (ChangesModeView) and commitDiffTab is ambiguous -> fail closed.
    expect(resolveElig(splitState, { side: 'original' })).toBeNull()

    // Explicit fileId resolves ChangesModeView (HEAD) even while sibling commit diff is active.
    const changesModeOriginal = resolveElig(splitState, {
      side: 'original',
      context: { fileId: editTab.id }
    })
    expect(changesModeOriginal?.fileId).toBe('edit-1')
    expect(changesModeOriginal?.viewTarget).toEqual({ kind: 'commit', commitSha: HEAD_SHA })

    // Explicit fileId resolves commit diff even while editTab is active.
    const commitDiffOriginal = resolveElig(
      { ...splitState, activeFileId: editTab.id },
      { side: 'original', context: { fileId: commitDiffTab.id } }
    )
    expect(commitDiffOriginal?.fileId).toBe('diff-1')
    expect(commitDiffOriginal?.viewTarget).toEqual({ kind: 'commit', commitSha: PARENT_SHA })

    // Unqualified markdown-preview never inherits an active sibling commit diff.
    const mdState = { ...splitState, activeFileId: mdCommitDiffTab.id }
    expect(
      resolveElig(mdState, {
        relativePath: 'docs/guide.md',
        defaultSurfaceKind: 'markdown-preview'
      })
    ).toBeNull()

    // Qualified markdown-preview resolves to working-tree and reflects dirty source even when preview.isDirty is false.
    const qualifiedPreview = resolveElig(mdState, {
      relativePath: 'docs/guide.md',
      defaultSurfaceKind: 'markdown-preview',
      context: { fileId: previewTab.id }
    })
    expect(qualifiedPreview?.fileId).toBe('preview-1')
    expect(qualifiedPreview?.viewTarget).toEqual({ kind: 'working-tree', headSha: HEAD_SHA })
    expect(qualifiedPreview?.isDirty).toBe(true)
    expect(qualifiedPreview?.dirtySourceFileId).toBe('edit-md-1')
    expect(qualifiedPreview?.liveText).toBeUndefined()

    // Stale/closed fileId or mismatched surface/path must fail closed.
    expect(resolveElig(splitState, { context: { fileId: 'closed-tab-id' } })).toBeNull()
    expect(
      resolveElig(splitState, { relativePath: 'src/other.ts', context: { fileId: editTab.id } })
    ).toBeNull()
    expect(
      resolveElig(splitState, {
        relativePath: 'docs/guide.md',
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
    const localTwinSelection = resolveElig(twinState, {
      worktreeId: twinWorktreeId,
      context: { runtimeEnvironmentId: null }
    })
    expect(localTwinSelection?.hostId).toBe('local')
    expect(localTwinSelection?.fileId).toBeNull()
    expect(localTwinSelection?.isDirty).toBe(false)
    expect(localTwinSelection?.liveText).toBeUndefined()

    const remoteTwinSelection = resolveElig(twinState, {
      worktreeId: twinWorktreeId,
      context: { fileId: remoteTwinTab.id, runtimeEnvironmentId: 'env-1' }
    })
    expect(remoteTwinSelection?.hostId).toBe('runtime:env-1')
    expect(remoteTwinSelection?.liveText).toBe('remote dirty draft')

    // Explicit liveText: null must not mask store draft or bypass dirty-source handling.
    const nullLiveTextEligible = resolveElig(splitState, {
      context: { fileId: editTab.id, liveText: null }
    })
    expect(nullLiveTextEligible?.isDirty).toBe(true)
    expect(nullLiveTextEligible?.liveText).toBe('unsaved edit')
  })

  it('derives Spec §4.2 viewTarget for folder, working-tree, index, commit, branch, and rejects missing SHAs', () => {
    const state = makeBaseState()
    expect(
      resolveElig(state, { relativePath: 'note.md', worktreeId: 'folder:notes' })?.viewTarget
    ).toEqual({ kind: 'folder' })
    expect(
      resolveElig(state, { worktreeId: composeWorktreeId('repo-wsl', '/home/dev/app') })
    ).toMatchObject({
      hostId: 'runtime:wsl%3AUbuntu',
      viewTarget: { kind: 'working-tree', headSha: HEAD_SHA }
    })

    const targetOf = (
      openFile: OpenFile,
      side: 'original' | 'modified',
      area?: 'staged' | 'unstaged'
    ) =>
      resolveElig(makeBaseState({ openFiles: [openFile], activeFileId: openFile.id }), {
        side,
        ...(area ? { context: { combinedSectionArea: area } } : {})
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

    const combinedOf = (
      diffSource: OpenFile['diffSource'],
      combinedAreaFilter?: OpenFile['combinedAreaFilter']
    ) => makeOpenFile({ mode: 'diff', diffSource, combinedAreaFilter, relativePath: '' })
    const stagedCombined = combinedOf('combined-uncommitted', 'staged')
    expect(targetOf(stagedCombined, 'original', 'staged')).toEqual({
      kind: 'commit',
      commitSha: HEAD_SHA
    })
    expect(targetOf(stagedCombined, 'modified', 'staged')).toEqual({
      kind: 'index',
      headSha: HEAD_SHA
    })
    // Unstaged section inside a staged-filtered snapshot must refuse both sides (and omitted area).
    expect(targetOf(stagedCombined, 'original', 'unstaged')).toBeUndefined()
    expect(targetOf(stagedCombined, 'modified', 'unstaged')).toBeUndefined()
    expect(targetOf(stagedCombined, 'modified')).toBeUndefined()

    const unstagedCombined = combinedOf('combined-uncommitted', 'unstaged')
    expect(targetOf(unstagedCombined, 'original', 'unstaged')).toEqual({
      kind: 'index',
      headSha: HEAD_SHA
    })
    expect(targetOf(unstagedCombined, 'modified', 'unstaged')).toEqual({
      kind: 'working-tree',
      headSha: HEAD_SHA
    })
    // Reverse transition: staged section inside an unstaged-filtered snapshot refuses both sides.
    expect(targetOf(unstagedCombined, 'original', 'staged')).toBeUndefined()
    expect(targetOf(unstagedCombined, 'modified', 'staged')).toBeUndefined()
    expect(targetOf(combinedOf('combined-uncommitted'), 'modified', 'unstaged')).toBeUndefined()
    expect(targetOf(combinedOf('combined-all'), 'modified', 'unstaged')).toBeUndefined()
  })

  it('uses only host-qualified HEAD for cross-host twins (real findKnownWorktreeById) and preserves fresh single-owner status', () => {
    const twinId = composeWorktreeId('repo-twin', '/code/twin')
    const twinFile = (id: string, runtimeEnvironmentId: string | null) =>
      makeOpenFile({
        id,
        filePath: '/code/twin/src/index.ts',
        worktreeId: twinId,
        runtimeEnvironmentId
      })
    const remoteTwinEdit = twinFile('twin-remote-edit', 'env-1')
    const localTwinEdit = twinFile('twin-local-edit', null)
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
    const remoteCtx = { fileId: remoteTwinEdit.id, runtimeEnvironmentId: 'env-1' }
    const localCtx = { fileId: localTwinEdit.id, runtimeEnvironmentId: null }
    // Remote twin (head = 333...) must NEVER borrow local's id-only status (222...).
    expect(
      resolveElig(twinState, { worktreeId: twinId, side: 'original', context: remoteCtx })
        ?.viewTarget
    ).toEqual({ kind: 'commit', commitSha: COMMIT_SHA })
    expect(
      resolveElig(twinState, { worktreeId: twinId, side: 'original', context: localCtx })
        ?.viewTarget
    ).toEqual({ kind: 'commit', commitSha: BASE_SHA })

    // Single-owner worktree still prefers fresher gitStatusHeadByWorktree (555... over 111...).
    const singleOwnerEdit = makeOpenFile({ id: 'single-edit', worktreeId: LOCAL_WT_ID })
    expect(
      resolveElig(
        { ...twinState, openFiles: [singleOwnerEdit] },
        { side: 'original', context: { fileId: singleOwnerEdit.id } }
      )?.viewTarget
    ).toEqual({ kind: 'commit', commitSha: FRESH_SHA })

    // Remote twin with missing host-qualified HEAD fails closed instead of borrowing id-only 222....
    const twinWt = (hostId: Worktree['hostId'], head: string, env?: string) =>
      makeWorktree({
        id: twinId,
        repoId: 'repo-twin',
        path: '/code/twin',
        hostId,
        head,
        ...(env ? { runtimeOwnerEnvironmentId: env } : {})
      })
    const missingHeadRemoteState = makeBaseState({
      worktreesByRepo: {
        'repo-twin': [twinWt('local', BASE_SHA), twinWt('runtime:env-1', '', 'env-1')]
      },
      openFiles: [remoteTwinEdit],
      gitStatusHeadByWorktree: { [twinId]: BASE_SHA },
      gitBranchCompareSummaryByWorktree: twinState.gitBranchCompareSummaryByWorktree
    })
    expect(
      resolveElig(missingHeadRemoteState, {
        worktreeId: twinId,
        side: 'original',
        context: remoteCtx
      })
    ).toBeNull()
    expect(
      resolveElig(missingHeadRemoteState, { worktreeId: twinId, context: remoteCtx })
    ).toBeNull()
  })
})

describe('real Monaco UTF-8 BOM inline-chat proof across single and combined diff views', () => {
  const initial = useAppStore.getState()
  const [rel, indexOid] = ['new.ts', 'c'.repeat(40)]
  const [bomOriginal, bomBody] = ['\uFEFFheader\nfoo first\n', '\uFEFFheader\nfoo other\n']
  const bomSha = '6f8efea66b21fd36ee7c2df6c4d3c64bb02bdfdcda060574aa2a3312050b9a9d'
  const prompt = { agent: 'codex' as const, permission: 'ask' as const, paths: [], text: 'x' }
  const models: monaco.editor.ITextModel[] = []
  const diffResult = {
    kind: 'text' as const,
    originalContent: bomOriginal,
    modifiedContent: bomBody,
    originalIsBinary: false as const,
    modifiedIsBinary: false as const,
    headSha: HEAD_SHA,
    indexOid
  }
  afterEach(() => {
    cleanup()
    models.splice(0).forEach((m) => m.dispose())
    useAppStore.setState(initial, true)
  })
  it.each(['single:staged', 'single:unstaged', 'combined:staged', 'combined:unstaged'] as const)(
    'preserves UTF-8 BOM across real Monaco %s create, reanchor, line 1, and edits',
    async (mode) => {
      const [isCombined, id] = [mode.startsWith('combined:'), 'combined']
      const area = mode.endsWith(':staged') ? ('staged' as const) : ('unstaged' as const)
      const sent: unknown[] = []
      const record = (parse: (v: unknown) => unknown) => async (req: unknown) => {
        sent.push(parse(JSON.parse(JSON.stringify(req))))
        throw new Error('file content has changed')
      }
      const activeFile = makeOpenFile({
        id,
        mode: 'diff',
        filePath: isCombined ? '/code/app' : '/code/app/new.ts',
        relativePath: isCombined ? '' : rel,
        diffSource: isCombined ? 'combined-uncommitted' : area
      })
      useAppStore.setState({
        repos: [LOCAL_REPO],
        worktreesByRepo: { 'repo-local': [LOCAL_WT] },
        activeWorktreeId: LOCAL_WT_ID,
        activeTabType: 'editor',
        activeView: 'terminal',
        openFiles: [activeFile],
        activeFileId: id,
        inlineChatCapabilitiesByHost: { local: { supported: true, supportsIndexProof: true } },
        resolveInlineChatFile: () => new Promise(() => {}),
        ensureInlineChatRepoSubscribed: () => () => {},
        createInlineChat: record((v) => InlineChatCreateParams.parse(v)),
        reanchorInlineChat: record((v) => InlineChatReanchorParams.parse(v))
      })
      const st = { path: rel, indexOid, added: 1, removed: 1, status: 'modified' as const }
      const getStore = () => useAppStore.getState()
      getStore().setGitStatus(LOCAL_WT_ID, {
        head: HEAD_SHA,
        conflictOperation: 'unknown',
        entries: (['staged', 'unstaged'] as const).map((a) => ({ ...st, area: a }))
      })
      const state = getStore()
      const entry = { area, path: rel, status: 'modified' as const }
      const src = isCombined ? captureCombinedSectionSource(state, activeFile, entry) : null
      const row = {
        ...entry,
        ...diffResult,
        key: `${area}:${rel}`,
        dirty: false,
        collapsed: false,
        loading: false,
        largeDiffRenderLimit: null,
        diffResult: stampCombinedDiffResult(diffResult, src, src)
      }
      const opt = {
        fileId: id,
        viewStateId: id,
        visible: true,
        sideBySide: true,
        isLargeDiffLimited: false
      }
      const combinedHook = isCombined
        ? renderHook(
            (modifiedContent: string) => {
              const d = useCombinedDiffSectionSelection(
                { current: null },
                null,
                { ...row, modifiedContent },
                'typescript',
                LOCAL_WT_ID,
                opt
              )!
              useSectionDraftSources(d)
              return d
            },
            { initialProps: bomBody }
          )
        : null
      const singleDrawer = combinedHook
        ? null
        : {
            ...resolveEditorPanelInlineChatDrawerTarget({
              state,
              activeFile,
              gitStatusEntries: state.gitStatusByWorktree[LOCAL_WT_ID],
              isSingleDiff: true,
              isChangesMode: false,
              isDiffSurface: true,
              isMarkdown: false,
              sideBySide: true,
              viewerDiffLimitState: 'unrestricted',
              diffContent: { ...diffResult, loadedHeadSha: HEAD_SHA }
            })!,
            indexOid,
            viewStateId: id
          }
      const drawer = () => combinedHook?.result.current ?? singleDrawer!
      const model = monaco.editor.createModel(bomBody, 'typescript')
      models.push(model)
      let [selection, available] = [new monaco.Selection(2, 1, 2, 4), false]
      const noop = () => ({ dispose: () => {} })
      const host = {
        getModel: () => model,
        getSelection: () => selection,
        getContainerDomNode: () => document.createElement('div'),
        getScrolledVisiblePosition: () => ({ top: 1, left: 1, height: 18 }),
        createContextKey: <T extends monaco.editor.ContextKeyValue>(_k: string, _v: T) => ({
          set: (n: T | undefined) => void (available = Boolean(n))
        }),
        addAction: noop,
        onDidFocusEditorText: noop,
        onDidFocusEditorWidget: noop
      }
      const binding = installMonacoInlineChatActionBinding({
        editor: host,
        dismissOffer: () => {},
        getMeta: () => {
          const cd = combinedHook?.result.current
          const d = cd ?? singleDrawer!
          return {
            relativePath: d.filePath,
            languageId: 'typescript',
            side: 'modified',
            worktreeId: LOCAL_WT_ID,
            viewStateId: d.viewStateId,
            sectionKey: cd?.sectionKey,
            effectiveDiffLayout: 'side-by-side',
            inlineChat: cd
              ? {
                  fileId: cd.fileId,
                  section: cd.section,
                  viewTarget: cd.primaryViewTarget,
                  combinedSectionArea: area,
                  liveText: cd.liveText,
                  baselineText: cd.baselineText,
                  isDirty: cd.sectionDirty,
                  disabled: cd.primaryTargetStale
                }
              : buildDiffViewerInlineChatSelectionMeta({
                  relativePath: rel,
                  modelOwnerKey: id,
                  worktreeId: LOCAL_WT_ID,
                  viewStateId: d.viewStateId,
                  fileRepoHeadSha: HEAD_SHA,
                  effectiveSideBySide: true,
                  baseDisabled: false,
                  originalDisabled: Boolean(singleDrawer!.originalTargetStale),
                  modifiedDisabled: Boolean(singleDrawer!.primaryTargetStale),
                  baselineText: singleDrawer!.primaryTargetStale ? null : bomBody
                }).modifiedInlineChat
          }
        }
      })
      const openAt = (sL: number, sC: number, eL: number, eC: number) => {
        selection = new monaco.Selection(sL, sC, eL, eC)
        binding.syncAvailability({ exact: true })
        let ok = false
        act(() => void (ok = binding.trigger()))
        return [available, ok] as const
      }
      try {
        expect(model.getValue()).toBe('header\nfoo other\n')
        expect(model.getValue(undefined, true)).toBe(bomBody)
        expect(model.getLineContent(1)).toBe('header')
        const ctrl = renderHook(() => {
          useInlineChatProjectionSource({ ...drawer(), enabled: !isCombined })
          return useInlineChatDrawerController(drawer())
        }).result
        act(() => ctrl.current.setOpen(true))
        const reanchor = () =>
          act(async () => ctrl.current.handleReanchorAnchor(FIXTURE_UNANCHORED_ITEMS[0]))
        for (const [sL, sC, eL, eC, raw] of [
          [2, 1, 2, 4, 'foo'],
          [1, 1, 1, 7, 'header']
        ] as const) {
          act(() => getStore().closeInlineChatFloatingWindow())
          expect(openAt(sL, sC, eL, eC)).toEqual([true, true])
          const draft = getStore().inlineChatFloatingWindow
          if (draft?.mode !== 'draft') {
            throw new Error('expected draft')
          }
          expect(canSubmitInlineChatDraft(draft)).toBe(true)
          await act(async () => submitInlineChat(draft, prompt))
          expect((await reanchor()).outcome).toBe('forbidden')
          const m = {
            expectedContentSha256: bomSha,
            viewTarget: { kind: area === 'staged' ? 'index' : 'working-tree', headSha: HEAD_SHA },
            ...(area === 'staged' ? { expectedIndexOid: indexOid } : {}),
            range: { startLine: sL, startCol: sC, endLine: eL, endCol: eC },
            selectedRawText: raw
          }
          expect(sent.slice(-2)).toMatchObject([m, m])
        }
        const prior = getStore().inlineChatFloatingWindow
        model.applyEdits([{ range: new monaco.Range(2, 5, 2, 10), text: 'edited' }])
        const edited = '\uFEFFheader\nfoo edited\n'
        expect(model.getValue(undefined, true)).toBe(edited)
        expect(openAt(2, 1, 2, 4)).toEqual([false, false])
        expect((await reanchor()).outcome).toBe('no-selection')
        if (area === 'unstaged' && prior?.mode === 'draft') {
          if (combinedHook) {
            combinedHook.rerender(edited)
          } else {
            act(() => {
              getStore().setEditorDraft(id, edited)
              getStore().markFileDirty(id, true)
            })
          }
          expect(canSubmitInlineChatDraft(prior)).toBe(false)
          await act(async () => submitInlineChat(prior, prompt))
        }
        expect(sent).toHaveLength(4)
      } finally {
        binding.dispose()
      }
    }
  )
})
