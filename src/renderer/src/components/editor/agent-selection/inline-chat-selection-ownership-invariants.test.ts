// @vitest-environment happy-dom
import React, { useLayoutEffect, useRef, useState } from 'react'
import * as monaco from 'monaco-editor/esm/vs/editor/editor.api.js'
import { loader } from '@monaco-editor/react'
import { afterEach, describe, expect, it } from 'vitest'
import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react'
import type { Repo } from '../../../../../shared/repository/repo-types'
import * as rpcParams from '../../../../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import { FLOATING_TERMINAL_WORKTREE_ID } from '../../../../../shared/workspace/identity/floating-workspace-id'
import { composeWorktreeId } from '../../../../../shared/worktree/id'
import type { Worktree } from '../../../../../shared/worktree/types'
import { acquireEditorFileOperation } from '@/lib/editor/file-operations/editor-file-operation-owner'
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
import { useCombinedDiffSectionSave } from '../combined-diff/review-controls/use-combined-diff-section-save'
import DiffViewer from '../diff/monaco-view/DiffViewer'
import { buildDiffViewerInlineChatSelectionMeta } from '../diff/monaco-view/diff-viewer-props'
import { DiffSectionItem } from '../diff/sections/DiffSectionItem'
import type { DiffSection } from '../diff/sections/diff-section-types'
import { useCombinedDiffSectionSelection } from '../diff/sections/use-combined-diff-section-selection'
import * as contentTypes from '../loading/editor-panel-content-types'
import { installMonacoInlineChatActionBinding } from './inline-chat-monaco-action-binding'
import * as elig from './inline-chat-selection-eligibility'
import { isInlineChatBufferCompatibleWithSource } from './inline-chat-selection-opener'

const [HEAD_SHA, BASE_SHA, COMMIT_SHA, PARENT_SHA, FRESH_SHA] = [1, 2, 3, 4, 5].map((n) =>
  `${n}`.repeat(40)
)
const LOCAL_WT_ID = composeWorktreeId('repo-local', '/code/app')
const cm = (commitSha: string) => ({ kind: 'commit' as const, commitSha })
const BASE_REPO = { displayName: 'app', badgeColor: '#000', addedAt: 0 }
const makeRepo = (o: Partial<Repo> & Pick<Repo, 'id' | 'path'>): Repo => ({ ...BASE_REPO, ...o })
const LOCAL_REPO = makeRepo({ id: 'repo-local', path: '/code/app', executionHostId: 'local' })
const wt = (r: string, p: string, hostId: Worktree['hostId'], env?: string, head = HEAD_SHA) => {
  const base = { id: composeWorktreeId(r, p), repoId: r, path: p, hostId, head, branch: 'main' }
  const ex = env ? { runtimeOwnerEnvironmentId: env } : {}
  return makeFixtureWorktree({ ...base, isMainWorktree: true, ...ex })
}
const LOCAL_WT = wt('repo-local', '/code/app', 'local')
const fBase = { id: 'file-1', filePath: '/code/app/src/index.ts', relativePath: 'src/index.ts' }
const makeOpenFile = (o: Partial<OpenFile> = {}): OpenFile =>
  makeFixtureFile({ ...fBase, worktreeId: LOCAL_WT_ID, ...o })
type EligState = elig.InlineChatEligibilityStoreState
type EligInput = Parameters<typeof elig.resolveInlineChatSelectionEligibility>[0]
const REPO_ROWS: readonly [string, string, Repo['executionHostId']][] = [
  ['repo-nested-ssh', '/srv/nested', 'runtime:env-1'],
  ['repo-twin', '/code/twin', 'local'],
  ['repo-twin', '/code/twin', 'runtime:env-1'],
  ['repo-wsl', '/home/dev/app', 'runtime:wsl%3AUbuntu'],
  ['repo-remote', '/home/orca/app', 'runtime:env-1']
]

type BaseOv = Partial<EligState> & { readonly worktreesByRepo?: Record<string, Worktree[]> }
function makeBaseState(overrides: BaseOv = {}): EligState {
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
  const pg = { id: 'group-local', name: 'Local', repoIds: ['repo-local', 'folder-repo'] }
  const fw = { id: 'notes', name: 'Notes', folderPath: '/notes', projectGroupId: 'group-local' }
  const ssh = { id: 'repo-direct-ssh', path: '/srv/app', connectionId: 'prod-box' }
  const repos = [
    LOCAL_REPO,
    makeRepo({ id: 'folder-repo', path: '/notes', kind: 'folder', executionHostId: 'local' }),
    makeRepo({ ...ssh, executionHostId: 'ssh:prod-box' }),
    ...REPO_ROWS.map(([id, path, executionHostId]) => makeRepo({ id, path, executionHostId }))
  ]
  const c1 = { repos, projectGroups: [{ ...pg, createdAt: 0, executionHostId: 'local' as const }] }
  const c2 = { folderWorkspaces: [makeFolderWorkspace({ ...fw, executionHostId: 'local' })] }
  const c3 = { worktreesByRepo, detectedWorktreesByRepo: {}, floatingWorkspacePath: '/home/user' }
  const cat = { ...c1, ...c2, ...c3 }
  const e1 = { openFiles: [], activeFileId: null, inlineChatCapabilitiesByHost: {} }
  const e2 = { inlineChatFileResolutions: {}, editorDrafts: {}, gitStatusHeadByWorktree: {} }
  const rest = { gitBranchCompareSummaryByWorktree: {}, ...overrides, worktreesByRepo }
  // Use the actual host-qualified production worktree resolver, never a host-ignorant test double.
  const getKnownWorktreeById: EligState['getKnownWorktreeById'] = (id, h) =>
    findKnownWorktreeById(cat, id, h)
  return { ...cat, ...e1, ...e2, ...rest, getKnownWorktreeById }
}

const e0 = { relativePath: 'src/index.ts', worktreeId: LOCAL_WT_ID }
const e = (state: EligState, o: Partial<Omit<EligInput, 'state'>> = {}) =>
  elig.resolveInlineChatSelectionEligibility({ state, ...e0, ...o })

describe('inline-chat Spec §1 eligibility, host ownership, and viewTarget invariants', () => {
  it('keeps the edit-tab owner while using the renamed HEAD path and matching working-tree key', () => {
    const file = makeOpenFile()
    const ren = { path: file.relativePath, area: 'staged' as const, status: 'renamed' as const }
    const gW = { [LOCAL_WT_ID]: [{ ...ren, oldPath: 'src/old.ts' }] }
    const state = makeBaseState({ openFiles: [file], gitStatusByWorktree: gW })
    const oA = { side: 'original' as const, context: { fileId: file.id } }
    const mA = { side: 'modified' as const, context: { fileId: file.id } }
    const oExp = { fileId: file.id, filePath: 'src/old.ts', viewTarget: cm(HEAD_SHA) }
    expect(e(state, oA)).toMatchObject(oExp)
    expect(e(state, mA)?.resolutionKey).toContain('src/old.ts')
  })

  it('fails closed on direct SSH, nested SSH, ambiguous twins, unresolved owners, and invalid PR/selector inputs', () => {
    const state = makeBaseState()
    type Ctx = EligInput['context']
    type Side = 'original' | 'modified'
    const check = (w: string | null, ctx?: Ctx, st = state, side?: Side) =>
      e(st, { worktreeId: w, side, context: ctx })

    expect(check(composeWorktreeId('repo-direct-ssh', '/srv/app'))).toBeNull()
    const nId = composeWorktreeId('repo-nested-ssh', '/srv/nested')
    expect(check(nId, { runtimeEnvironmentId: 'env-1' })).toBeNull()
    expect(check(composeWorktreeId('repo-twin', '/code/twin'))).toBeNull()
    const uCtx = { runtimeEnvironmentId: 'unresolved-owner', worktreePath: '/code/app' }
    expect(check(LOCAL_WT_ID, uCtx)).toBeNull()
    expect(check('github-pr:org/repo#42')).toBeNull()

    // Null/empty worktreeId must never wildcard onto a sibling open file.
    const sib = makeOpenFile({ id: 'sibling-edit', isDirty: true })
    const drafts = { 'sibling-edit': 'sibling draft' }
    const sibSt = makeBaseState({ openFiles: [sib], activeFileId: sib.id, editorDrafts: drafts })
    expect(check(null, undefined, sibSt, 'modified')).toBeNull()

    // PR diff rejects missing/empty/synthetic/unknown selectors, non-commit targets, and path mismatches.
    const [cv, app, prId] = [cm(COMMIT_SHA), '/code/app', 'github-pr:org/repo#42']
    const prBad = [
      [app, undefined, cv],
      [app, 'id:', cv],
      [app, 'id:not-owned', cv],
      [app, 'id:github-pr:org/repo#42', cv],
      ['/notes', 'id:folder:notes', cv],
      ['/home/user', `id:${FLOATING_TERMINAL_WORKTREE_ID}`, cv],
      [app, LOCAL_WT_ID, { kind: 'working-tree' as const, headSha: HEAD_SHA }],
      ['/wrong/path', LOCAL_WT_ID, cv]
    ] as const
    for (const [worktreePath, worktreeSelector, viewTarget] of prBad) {
      expect(check(prId, { worktreePath, worktreeSelector, viewTarget })).toBeNull()
    }
    // Non-PR empty or unknown selectors must also fail closed even with supplied path.
    for (const worktreeSelector of ['', 'id:', 'id:not-owned']) {
      expect(check(LOCAL_WT_ID, { worktreeSelector, worktreePath: app })).toBeNull()
    }
    // PR diff WITH verified commit target + real matching host-qualified owner/path is allowed.
    const pr = check(prId, { worktreePath: app, worktreeSelector: LOCAL_WT_ID, viewTarget: cv })
    expect(pr?.hostId).toBe('local')
    expect(pr?.worktree).toBe(`id:${LOCAL_WT_ID}`)
    expect(pr?.viewTarget).toEqual(cv)
  })

  it('blocks every Spec §1 disabled view, unsupported host capability, and unsafe relative path', () => {
    const cf = { kind: 'conflict-editable' as const, conflictKind: 'both_modified' as const }
    const modes: OpenFile['mode'][] = ['conflict-review', 'check-details', 'git-graph']
    const b1: Partial<OpenFile>[] = [{ isUntitled: true }, { externalSshTargetId: 'ssh-1' }]
    const b2 = [{ terminalArtifactGrantId: 'grant-1' }, { csvPreviewOnly: true }]
    const b3: Partial<OpenFile>[] = [{ lspExternalDefinitionToken: 'lsp-1' }, { liveTail: true }]
    const cS = { conflictStatus: 'unresolved' as const, conflictStatusSource: 'git' as const }
    const [bM, cB] = [modes.map((mode) => ({ mode })), { conflict: { ...cf, ...cS } }]
    const blockedSpecs: Partial<OpenFile>[] = [...bM, ...b1, ...b2, ...b3, cB]
    for (const f of blockedSpecs.map(makeOpenFile)) {
      const state = makeBaseState({ openFiles: [f], activeFileId: f.id })
      expect(e(state, { relativePath: f.relativePath, worktreeId: f.worktreeId })).toBeNull()
    }
    const caps = { 'runtime:env-1': { supported: false, reason: 'sqlite-unavailable' as const } }
    const baseState = makeBaseState({ inlineChatCapabilitiesByHost: caps })
    const remWt = composeWorktreeId('repo-remote', '/home/orca/app')
    expect(e(baseState, { worktreeId: remWt })).toBeNull()
    const bad = ['', '/etc/passwd', '../secret.ts', 'src\\index.ts', 'C:\\code\\a.ts', 'image.png']
    for (const badPath of [...bad, 'manual.pdf']) {
      expect(e(baseState, { relativePath: badPath })).toBeNull()
    }
    expect(e(baseState, { context: { disabled: true } })).toBeNull()
    // Valid SVG markup and colon/dash filenames are allowed.
    expect(e(baseState, { relativePath: 'icons/logo.svg' })?.filePath).toBe('icons/logo.svg')
    expect(e(baseState, { relativePath: '-x/:foo.ts' })?.filePath).toBe('-x/:foo.ts')
  })

  it('excludes conflict-review even when inactive, eliminates active/sibling guesses, and isolates twin hosts', () => {
    const crE = [{ path: 'src/conflicted.ts', conflictKind: 'both_modified' as const }]
    const cr = { source: 'live-summary' as const, snapshotTimestamp: 1, entries: crE }
    const cf = { id: 'conflict-overview-1', mode: 'conflict-review' as const, relativePath: '' }
    const crTab = makeOpenFile({ ...cf, filePath: '/code/app', conflictReview: cr })
    const otherTab = makeOpenFile({ id: 'other-active-1', relativePath: 'src/other.ts' })
    const conflictState = makeBaseState({ openFiles: [crTab, otherTab], activeFileId: otherTab.id })
    expect(e(conflictState, { relativePath: 'src/conflicted.ts' })).toBeNull()

    const editTab = makeOpenFile({ id: 'edit-1', isDirty: true })
    const cc1 = { commitOid: COMMIT_SHA, parentOid: PARENT_SHA, compareRef: COMMIT_SHA }
    const commitCompare = { ...cc1, baseRef: PARENT_SHA, compareVersion: '1' }
    const cDiff = { mode: 'diff' as const, diffSource: 'commit' as const, commitCompare }
    const commitDiffTab = makeOpenFile({ id: 'diff-1', ...cDiff })
    const mdBase = { relativePath: 'docs/guide.md', filePath: '/code/app/docs/guide.md' }
    const mdFile = (id: string, x: Partial<OpenFile>) => makeOpenFile({ id, ...mdBase, ...x })
    const pv = { mode: 'markdown-preview' as const, isDirty: false }
    const previewTab = mdFile('preview-1', { ...pv, markdownPreviewSourceFileId: 'edit-md-1' })
    const mdEditTab = mdFile('edit-md-1', { isDirty: true })
    const mdCommitDiffTab = mdFile('diff-md-1', cDiff)
    const tabs = [editTab, commitDiffTab, previewTab, mdEditTab, mdCommitDiffTab]
    const sE = { openFiles: tabs, activeFileId: commitDiffTab.id }
    const splitState = makeBaseState({ ...sE, editorDrafts: { 'edit-1': 'unsaved edit' } })

    const resolvedEdit = e(splitState)
    expect(resolvedEdit?.fileId).toBe('edit-1')
    expect(resolvedEdit?.viewTarget).toEqual({ kind: 'working-tree', headSha: HEAD_SHA })
    expect(resolvedEdit?.liveText).toBe('unsaved edit')

    // Unqualified diff side with BOTH editTab (ChangesModeView) and commitDiffTab is ambiguous -> fail closed.
    expect(e(splitState, { side: 'original' })).toBeNull()

    // Explicit fileId resolves ChangesModeView (HEAD) even while sibling commit diff is active.
    const cOrig = e(splitState, { side: 'original', context: { fileId: editTab.id } })
    expect(cOrig?.fileId).toBe('edit-1')
    expect(cOrig?.viewTarget).toEqual(cm(HEAD_SHA))

    // Explicit fileId resolves commit diff even while editTab is active.
    const dArg = { side: 'original' as const, context: { fileId: commitDiffTab.id } }
    const dOrig = e({ ...splitState, activeFileId: editTab.id }, dArg)
    expect(dOrig?.fileId).toBe('diff-1')
    expect(dOrig?.viewTarget).toEqual(cm(PARENT_SHA))

    // Unqualified markdown-preview never inherits an active sibling commit diff.
    const mdState = { ...splitState, activeFileId: mdCommitDiffTab.id }
    const mdArg = { relativePath: 'docs/guide.md', defaultSurfaceKind: 'markdown-preview' as const }
    expect(e(mdState, mdArg)).toBeNull()

    // Qualified markdown-preview resolves to working-tree and reflects dirty source even when preview.isDirty is false.
    const qPrev = e(mdState, { ...mdArg, context: { fileId: previewTab.id } })
    expect(qPrev?.fileId).toBe('preview-1')
    expect(qPrev?.viewTarget).toEqual({ kind: 'working-tree', headSha: HEAD_SHA })
    expect(qPrev?.isDirty).toBe(true)
    expect(qPrev?.dirtySourceFileId).toBe('edit-md-1')
    expect(qPrev?.liveText).toBeUndefined()

    // Stale/closed fileId or mismatched surface/path must fail closed.
    expect(e(splitState, { context: { fileId: 'closed-tab-id' } })).toBeNull()
    const badPath = { relativePath: 'src/other.ts', context: { fileId: editTab.id } }
    expect(e(splitState, badPath)).toBeNull()
    const badSide = { relativePath: 'docs/guide.md', side: 'original' as const }
    expect(e(splitState, { ...badSide, context: { fileId: previewTab.id } })).toBeNull()

    // Same-path local/remote twins never share drafts across hosts.
    const twinWtId = composeWorktreeId('repo-twin', '/code/twin')
    const rt = { id: 'twin-remote', isDirty: true, filePath: '/code/twin/src/index.ts' }
    const rt2 = { worktreeId: twinWtId, runtimeEnvironmentId: 'env-1' }
    const remoteTwinTab = makeOpenFile({ ...rt, ...rt2 })
    const tE = { openFiles: [remoteTwinTab], activeFileId: remoteTwinTab.id }
    const td = { 'twin-remote': 'remote dirty draft' }
    const twinState = makeBaseState({ ...tE, editorDrafts: td })
    const lCtx = { worktreeId: twinWtId, context: { runtimeEnvironmentId: null } }
    const localTwin = e(twinState, lCtx)
    expect(localTwin?.hostId).toBe('local')
    expect(localTwin?.fileId).toBeNull()
    expect(localTwin?.isDirty).toBe(false)
    expect(localTwin?.liveText).toBeUndefined()

    const rCtx = { fileId: remoteTwinTab.id, runtimeEnvironmentId: 'env-1' }
    const remoteTwin = e(twinState, { worktreeId: twinWtId, context: rCtx })
    expect(remoteTwin?.hostId).toBe('runtime:env-1')
    expect(remoteTwin?.liveText).toBe('remote dirty draft')

    // Explicit liveText: null must not mask store draft or bypass dirty-source handling.
    const nullLive = e(splitState, { context: { fileId: editTab.id, liveText: null } })
    expect(nullLive?.isDirty).toBe(true)
    expect(nullLive?.liveText).toBe('unsaved edit')
  })

  it('derives Spec §4.2 viewTarget for folder, working-tree, index, commit, branch, and rejects missing SHAs', () => {
    const state = makeBaseState()
    const fArg = { relativePath: 'note.md', worktreeId: 'folder:notes' }
    expect(e(state, fArg)?.viewTarget).toEqual({ kind: 'folder' })
    const wtHead = { kind: 'working-tree', headSha: HEAD_SHA }
    const idxHead = { kind: 'index', headSha: HEAD_SHA }
    const wslArg = { worktreeId: composeWorktreeId('repo-wsl', '/home/dev/app') }
    expect(e(state, wslArg)).toMatchObject({ hostId: 'runtime:wsl%3AUbuntu', viewTarget: wtHead })

    const targetOf = (f: OpenFile, side: 'original' | 'modified', area?: 'staged' | 'unstaged') => {
      const ctx = area ? { context: { combinedSectionArea: area } } : {}
      return e(makeBaseState({ openFiles: [f], activeFileId: f.id }), { side, ...ctx })?.viewTarget
    }

    const unstagedDiff = makeOpenFile({ mode: 'diff', diffSource: 'unstaged' })
    expect(targetOf(unstagedDiff, 'original')).toEqual(idxHead)
    expect(targetOf(unstagedDiff, 'modified')).toEqual(wtHead)

    const stagedDiff = makeOpenFile({ mode: 'diff', diffSource: 'staged' })
    expect(targetOf(stagedDiff, 'original')).toEqual(cm(HEAD_SHA))
    expect(targetOf(stagedDiff, 'modified')).toEqual(idxHead)

    const rc1 = { commitOid: COMMIT_SHA, parentOid: null, compareRef: COMMIT_SHA }
    const rc = { ...rc1, baseRef: '', compareVersion: '1' }
    const rootCommitDiff = makeOpenFile({ mode: 'diff', diffSource: 'commit', commitCompare: rc })
    expect(targetOf(rootCommitDiff, 'original')).toBeUndefined()
    expect(targetOf(rootCommitDiff, 'modified')).toEqual(cm(COMMIT_SHA))

    const bc1 = { baseRef: 'main', baseOid: PARENT_SHA, compareRef: 'HEAD' }
    const bc = { ...bc1, headOid: COMMIT_SHA, mergeBase: BASE_SHA, compareVersion: '1' }
    const branchDiff = makeOpenFile({ mode: 'diff', diffSource: 'branch', branchCompare: bc })
    expect(targetOf(branchDiff, 'original')).toEqual(cm(BASE_SHA))
    expect(targetOf(branchDiff, 'modified')).toEqual(cm(COMMIT_SHA))

    const combinedOf = (ds: OpenFile['diffSource'], f?: OpenFile['combinedAreaFilter']) =>
      makeOpenFile({ mode: 'diff', diffSource: ds, combinedAreaFilter: f, relativePath: '' })
    const stagedCombined = combinedOf('combined-uncommitted', 'staged')
    expect(targetOf(stagedCombined, 'original', 'staged')).toEqual(cm(HEAD_SHA))
    expect(targetOf(stagedCombined, 'modified', 'staged')).toEqual(idxHead)
    // Unstaged section inside a staged-filtered snapshot must refuse both sides (and omitted area).
    expect(targetOf(stagedCombined, 'original', 'unstaged')).toBeUndefined()
    expect(targetOf(stagedCombined, 'modified', 'unstaged')).toBeUndefined()
    expect(targetOf(stagedCombined, 'modified')).toBeUndefined()

    const unstagedCombined = combinedOf('combined-uncommitted', 'unstaged')
    expect(targetOf(unstagedCombined, 'original', 'unstaged')).toEqual(idxHead)
    expect(targetOf(unstagedCombined, 'modified', 'unstaged')).toEqual(wtHead)
    // Reverse transition: staged section inside an unstaged-filtered snapshot refuses both sides.
    expect(targetOf(unstagedCombined, 'original', 'staged')).toBeUndefined()
    expect(targetOf(unstagedCombined, 'modified', 'staged')).toBeUndefined()
    expect(targetOf(combinedOf('combined-uncommitted'), 'modified', 'unstaged')).toBeUndefined()
    expect(targetOf(combinedOf('combined-all'), 'modified', 'unstaged')).toBeUndefined()
  })

  it('uses only host-qualified HEAD for cross-host twins (real findKnownWorktreeById) and preserves fresh single-owner status', () => {
    const twinId = composeWorktreeId('repo-twin', '/code/twin')
    const tf = { filePath: '/code/twin/src/index.ts', worktreeId: twinId }
    const twinFile = (id: string, env: string | null) =>
      makeOpenFile({ id, ...tf, runtimeEnvironmentId: env })
    const remoteTwinEdit = twinFile('twin-remote-edit', 'env-1')
    const localTwinEdit = twinFile('twin-local-edit', null)
    const bs1 = { baseRef: 'main', baseOid: PARENT_SHA, compareRef: 'HEAD', headOid: BASE_SHA }
    const bs2 = { mergeBase: PARENT_SHA, changedFiles: 0, status: 'ready' as const }
    const tO = { openFiles: [remoteTwinEdit, localTwinEdit], activeFileId: remoteTwinEdit.id }
    // Local status poll overwrote the id-only status & branch summary slots with BASE_SHA (222...).
    const tH = { [twinId]: BASE_SHA, [LOCAL_WT_ID]: FRESH_SHA }
    const tB = { [twinId]: { ...bs1, ...bs2 } }
    const tA = { ...tO, gitStatusHeadByWorktree: tH, gitBranchCompareSummaryByWorktree: tB }
    const twinState = makeBaseState(tA)
    const remoteCtx = { fileId: remoteTwinEdit.id, runtimeEnvironmentId: 'env-1' }
    const localCtx = { fileId: localTwinEdit.id, runtimeEnvironmentId: null }
    // Remote twin (head = 333...) must NEVER borrow local's id-only status (222...).
    const rOrig = { worktreeId: twinId, side: 'original' as const, context: remoteCtx }
    const lOrig = { worktreeId: twinId, side: 'original' as const, context: localCtx }
    expect(e(twinState, rOrig)?.viewTarget).toEqual(cm(COMMIT_SHA))
    expect(e(twinState, lOrig)?.viewTarget).toEqual(cm(BASE_SHA))

    // Single-owner worktree still prefers fresher gitStatusHeadByWorktree (555... over 111...).
    const singleOwnerEdit = makeOpenFile({ id: 'single-edit', worktreeId: LOCAL_WT_ID })
    const sArg = { side: 'original' as const, context: { fileId: singleOwnerEdit.id } }
    const sRes = e({ ...twinState, openFiles: [singleOwnerEdit] }, sArg)?.viewTarget
    expect(sRes).toEqual(cm(FRESH_SHA))

    // Remote twin with missing host-qualified HEAD fails closed instead of borrowing id-only 222....
    const twinWt = (h: Worktree['hostId'], head: string, env?: string) =>
      wt('repo-twin', '/code/twin', h, env, head)
    const twinList = [twinWt('local', BASE_SHA), twinWt('runtime:env-1', '', 'env-1')]
    const m1 = { worktreesByRepo: { 'repo-twin': twinList }, openFiles: [remoteTwinEdit] }
    const m2 = { gitStatusHeadByWorktree: { [twinId]: BASE_SHA } }
    const m3 = { gitBranchCompareSummaryByWorktree: twinState.gitBranchCompareSummaryByWorktree }
    const missSt = makeBaseState({ ...m1, ...m2, ...m3 })
    expect(e(missSt, rOrig)).toBeNull()
    expect(e(missSt, { worktreeId: twinId, context: remoteCtx })).toBeNull()
  })
})

describe('real Monaco UTF-8 BOM inline-chat proof across single and combined diff views', () => {
  const initial = useAppStore.getState()
  const [rel, indexOid] = ['new.ts', 'c'.repeat(40)]
  const [bomOriginal, bomBody] = ['\uFEFFheader\nfoo first\n', '\uFEFFheader\nfoo other\n']
  const bomSha = '6f8efea66b21fd36ee7c2df6c4d3c64bb02bdfdcda060574aa2a3312050b9a9d'
  const prompt = { agent: 'codex' as const, permission: 'ask' as const, paths: [], text: 'x' }
  type Fn = () => void
  type ROOpt = { readOnly?: boolean }
  const noop = () => ({ dispose: () => {} })
  const subSet = (s: Set<Fn>) => (cb: Fn) => (s.add(cb), { dispose: () => s.delete(cb) })
  const b0 = { kind: 'text' as const, originalContent: bomOriginal, modifiedContent: bomBody }
  const b1 = { originalIsBinary: false as const, modifiedIsBinary: false as const, indexOid }
  const diffResult = { ...b0, ...b1, headSha: HEAD_SHA }
  type DiffEd = monaco.editor.IStandaloneDiffEditor
  const acts = new WeakMap<object, Map<string, () => void>>()
  const noDiff = (): DiffEd | null => null
  const h = { edits: 0, diff: noDiff(), acts, sel: new monaco.Selection(2, 1, 2, 4) }
  const withProxy = <T extends Record<string, unknown>>(impl: T): T =>
    new Proxy(impl, {
      get: (t, k) =>
        typeof k === 'string' && k in t ? t[k] : String(k).startsWith('on') ? noop : () => null
    })
  type M = monaco.editor.ITextModel
  const makeRealPane = (initReadOnly: boolean, countEdits: boolean) => {
    let [model, readOnly]: [M | null, boolean] = [null, initReadOnly]
    const [onDisp, onCh] = [new Set<() => void>(), new Set<() => void>()]
    const [dom, acts] = [document.createElement('div'), new Map<string, () => void>()]
    const [gDom, gSel] = [() => dom, () => h.sel]
    const uiA = { getContainerDomNode: gDom, getDomNode: gDom, getRawOptions: () => ({}) }
    const uiB = { getSelection: gSel, getSelections: () => [gSel()], getContentHeight: () => 40 }
    const uiC = { getScrollTop: () => 0, getLayoutInfo: () => ({ width: 400, height: 200 }) }
    const uiD = { getScrolledVisiblePosition: () => ({ top: 1, left: 1, height: 18 }) }
    const uiE = { getVisibleRanges: () => [{ startLineNumber: 1, endLineNumber: 10 }] }
    const uiF = { createContextKey: () => ({ set: () => {} }), deltaDecorations: () => [] }
    const uiG = { createDecorationsCollection: () => ({ clear: () => {}, set: () => [] }) }
    const ui = Object.assign({}, uiA, uiB, uiC, uiD, uiE, uiF, uiG)
    const RO = monaco.editor.EditorOption.readOnly
    type Eol = monaco.editor.EndOfLinePreference
    type EdOp = monaco.editor.IIdentifiedSingleEditOperation
    const pA = { getModel: () => model, setValue: (v: string) => model?.setValue(v) }
    const pB = { setModel: (m: M | null) => ((model = m), onCh.forEach((f) => f())) }
    const pC = { getValue: (e?: Eol, b?: boolean) => model?.getValue(e, b) ?? '' }
    const pD = { getOption: (i: monaco.editor.EditorOption) => (i === RO ? readOnly : 0) }
    const updO = (o: ROOpt) => typeof o.readOnly === 'boolean' && void (readOnly = o.readOnly)
    const execE = (_: string, ed: EdOp[]) => ((h.edits += +countEdits), model?.applyEdits(ed), true)
    const pushS = () => (model?.pushStackElement(), true)
    const pE = { updateOptions: updO, executeEdits: execE, pushUndoStop: pushS }
    const pF = { onDidChangeModelContent: (cb: Fn) => model?.onDidChangeContent(cb) ?? noop() }
    const dispP = () => onDisp.forEach((f) => f())
    const pG = { onDidChangeModel: subSet(onCh), onDidDispose: subSet(onDisp), dispose: dispP }
    type Act = { id?: string; run?: Fn }
    const delA = (id?: string) => () => id && acts.delete(id)
    const addAction = (a: Act) => (a.id && a.run && acts.set(a.id, a.run), { dispose: delA(a.id) })
    const pane = withProxy({ ...ui, ...pA, ...pB, ...pC, ...pD, ...pE, ...pF, ...pG, addAction })
    return (h.acts.set(pane, acts), pane)
  }
  const createRealDiffEditor = (opts: ROOpt = {}) => {
    const [orig, mod] = [makeRealPane(true, false), makeRealPane(Boolean(opts.readOnly), true)]
    const [onDisp, dom] = [new Set<Fn>(), document.createElement('div')]
    type Pair = { original: M; modified: M }
    const setModel = (p: Pair) => (orig.setModel(p.original), mod.setModel(p.modified))
    const d1 = { getOriginalEditor: () => orig, getModifiedEditor: () => mod }
    const d2 = { getContainerDomNode: () => dom, getLineChanges: () => [], setModel }
    const gMod = () => ({ original: orig.getModel(), modified: mod.getModel() })
    const disp = () => (orig.dispose(), mod.dispose(), onDisp.forEach((f) => f()))
    const d3 = { getModel: gMod, onDidDispose: subSet(onDisp), dispose: disp }
    const updD = (o: ROOpt) => mod.updateOptions(o)
    const diff = withProxy({ ...d1, ...d2, ...d3, updateOptions: updD })
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: delegates all model ops to real Monaco ITextModels.
    const typed = diff as unknown as DiffEd
    return ((h.diff = typed), typed)
  }
  const cDiff = (_d: HTMLElement, o?: ROOpt) => createRealDiffEditor(o)
  const edApi = { ...monaco.editor, setTheme: () => {}, createDiffEditor: cDiff }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: supplies real Monaco models + DiffEditor adapter to @monaco-editor/react.
  loader.config({ monaco: { ...monaco, editor: edApi } as unknown as typeof monaco })
  const seedStore = (activeFile: OpenFile, sent: unknown[]) => {
    const rec = (parse: (v: unknown) => unknown) => async (req: unknown) => {
      sent.push(parse(JSON.parse(JSON.stringify(req))))
      throw new Error('file content has changed')
    }
    const nav = { activeWorktreeId: LOCAL_WT_ID, activeTabType: 'editor' as const }
    const r1 = { resolveInlineChatFile: () => new Promise(() => {}) }
    const r2 = { ensureInlineChatRepoSubscribed: () => () => {}, activeView: 'terminal' as const }
    const pC = (v: unknown) => rpcParams.InlineChatCreateParams.parse(v)
    const pR = (v: unknown) => rpcParams.InlineChatReanchorParams.parse(v)
    const r3 = { createInlineChat: rec(pC), reanchorInlineChat: rec(pR) }
    const ws = { repos: [LOCAL_REPO], worktreesByRepo: { 'repo-local': [LOCAL_WT] } }
    const cH = { local: { supported: true, supportsIndexProof: true } }
    const fA = { openFiles: [activeFile], activeFileId: activeFile.id }
    const fB = { inlineChatCapabilitiesByHost: cH }
    useAppStore.setState(Object.assign({}, nav, r1, r2, r3, ws, fA, fB))
    const st = { path: rel, indexOid, added: 1, removed: 1, status: 'modified' as const }
    const entries = (['staged', 'unstaged'] as const).map((a) => ({ ...st, area: a }))
    const gs = { head: HEAD_SHA, conflictOperation: 'unknown' as const, entries }
    useAppStore.getState().setGitStatus(LOCAL_WT_ID, gs)
  }
  const makeHost = (m: M, getSelection: () => monaco.Selection, onAvail: (v: boolean) => void) => {
    const h1 = { getModel: () => m, getSelection, addAction: noop, onDidFocusEditorText: noop }
    const gD = () => document.createElement('div')
    const h2 = { onDidFocusEditorWidget: noop, getContainerDomNode: gD }
    const h3 = { getScrolledVisiblePosition: () => ({ top: 1, left: 1, height: 18 }) }
    const setAv = (n: unknown) => void onAvail(Boolean(n))
    return { ...h1, ...h2, ...h3, createContextKey: () => ({ set: setAv }) }
  }
  const buildSingleDrawer = (af: OpenFile, dc: typeof diffResult & { loadedHeadSha: string }) => {
    const state = useAppStore.getState()
    const sf1 = { isSingleDiff: true, isChangesMode: false, isDiffSurface: true, isMarkdown: false }
    const sf2 = { sideBySide: true, viewerDiffLimitState: 'unrestricted' as const, state }
    const gse = state.gitStatusByWorktree[LOCAL_WT_ID]
    const sf3 = { activeFile: af, gitStatusEntries: gse, diffContent: dc }
    const t = resolveEditorPanelInlineChatDrawerTarget({ ...sf1, ...sf2, ...sf3 })!
    return { ...t, indexOid, viewStateId: af.id }
  }
  const useCombSection = (sec: DiffSection, id: string) => {
    const o1 = { fileId: id, viewStateId: id, visible: true, sideBySide: true }
    const o = { ...o1, isLargeDiffLimited: false }
    const ref = { current: null }
    const d = useCombinedDiffSectionSelection(ref, null, sec, 'typescript', LOCAL_WT_ID, o)!
    return (useSectionDraftSources(d), d)
  }
  type CombDrawer = NonNullable<ReturnType<typeof useCombinedDiffSectionSelection>>
  const combinedMeta = (cd: CombDrawer, area: 'staged' | 'unstaged') => {
    const ic1 = { fileId: cd.fileId, section: cd.section, viewTarget: cd.primaryViewTarget }
    const ic2 = { combinedSectionArea: area, liveText: cd.liveText, baselineText: cd.baselineText }
    const ic = { ...ic1, ...ic2, isDirty: cd.sectionDirty, disabled: cd.primaryTargetStale }
    const m1 = { relativePath: cd.filePath, languageId: 'typescript', side: 'modified' as const }
    const m2 = { worktreeId: LOCAL_WT_ID, viewStateId: cd.viewStateId, sectionKey: cd.sectionKey }
    return { ...m1, ...m2, effectiveDiffLayout: 'side-by-side' as const, inlineChat: ic }
  }
  const origWindowApi = window.api
  const setWinApi = (value: typeof window.api) =>
    Object.defineProperty(window, 'api', { configurable: true, writable: true, value })
  afterEach(() => {
    cleanup()
    monaco.editor.getModels().forEach((m) => m.dispose())
    Object.assign(h, { edits: 0, diff: null, sel: new monaco.Selection(2, 1, 2, 4) })
    setWinApi(origWindowApi)
    useAppStore.setState(initial, true)
  })
  it.each(['single:staged', 'single:unstaged', 'combined:staged', 'combined:unstaged'] as const)(
    'preserves UTF-8 BOM across real Monaco %s create, reanchor, line 1, and edits',
    async (mode) => {
      const [isCombined, id] = [mode.startsWith('combined:'), 'combined']
      const area = mode.endsWith(':staged') ? ('staged' as const) : ('unstaged' as const)
      const sent: unknown[] = []
      const fp = isCombined ? '/code/app' : '/code/app/new.ts'
      const af = { id, mode: 'diff' as const, filePath: fp, relativePath: isCombined ? '' : rel }
      const ds = isCombined ? ('combined-uncommitted' as const) : area
      const activeFile = makeOpenFile({ ...af, diffSource: ds })
      seedStore(activeFile, sent)
      const getStore = () => useAppStore.getState()
      const state = getStore()
      const entry = { area, path: rel, status: 'modified' as const }
      const cap = contentTypes.captureCombinedSectionSource
      const src = isCombined ? cap(state, activeFile, entry) : null
      const f = { key: `${area}:${rel}`, dirty: false, collapsed: false, loading: false }
      const stamped = contentTypes.stampCombinedDiffResult(diffResult, src, src)
      const row = { ...entry, ...diffResult, ...f, largeDiffRenderLimit: null, diffResult: stamped }
      const cInit = { initialProps: bomBody }
      const useMkC = (mc: string) => useCombSection({ ...row, modifiedContent: mc }, id)
      const combinedHook = isCombined ? renderHook(useMkC, cInit) : null
      const dcS = { ...diffResult, loadedHeadSha: HEAD_SHA }
      const singleDrawer = combinedHook ? null : buildSingleDrawer(activeFile, dcS)
      const drawer = () => combinedHook?.result.current ?? singleDrawer!
      const model = monaco.editor.createModel(bomBody, 'typescript')
      let [selection, available] = [new monaco.Selection(2, 1, 2, 4), false]
      const onAv = (v: boolean) => void (available = v)
      const host = makeHost(model, () => selection, onAv)
      const getMeta = () => {
        const cd = combinedHook?.result.current
        if (cd) {
          return combinedMeta(cd, area)
        }
        const d = singleDrawer!
        const d1 = { relativePath: rel, modelOwnerKey: id, worktreeId: LOCAL_WT_ID }
        const d2 = { viewStateId: d.viewStateId, fileRepoHeadSha: HEAD_SHA }
        const d3 = { effectiveSideBySide: true, baseDisabled: false }
        const [oDis, mDis] = [Boolean(d.originalTargetStale), Boolean(d.primaryTargetStale)]
        const d4 = { originalDisabled: oDis, modifiedDisabled: mDis }
        const d5 = { baselineText: mDis ? null : bomBody }
        const ic = buildDiffViewerInlineChatSelectionMeta({ ...d1, ...d2, ...d3, ...d4, ...d5 })
        const sm1 = { relativePath: d.filePath, languageId: 'typescript', worktreeId: LOCAL_WT_ID }
        const sm2 = { side: 'modified' as const, viewStateId: d.viewStateId }
        const lay = 'side-by-side' as const
        const sm3 = { effectiveDiffLayout: lay, inlineChat: ic.modifiedInlineChat }
        return { ...sm1, ...sm2, ...sm3 }
      }
      const bArgs = { editor: host, dismissOffer: () => {}, getMeta }
      const binding = installMonacoInlineChatActionBinding(bArgs)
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
        const useCtrl = () => {
          useInlineChatProjectionSource({ ...drawer(), enabled: !isCombined })
          return useInlineChatDrawerController(drawer())
        }
        const ctrl = renderHook(useCtrl).result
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
          const vt = { kind: area === 'staged' ? 'index' : 'working-tree', headSha: HEAD_SHA }
          const range = { startLine: sL, startCol: sC, endLine: eL, endCol: eC }
          const ex = area === 'staged' ? { expectedIndexOid: indexOid } : {}
          const m1 = { expectedContentSha256: bomSha, viewTarget: vt, ...ex }
          const m = { ...m1, range, selectedRawText: raw }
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
            act(() => (getStore().setEditorDraft(id, edited), getStore().markFileDirty(id, true)))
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

  it('prevents BOM echo loops in real DiffViewer/DiffSectionItem, keeps combined save/post-save clean, and survives kept remounts', async () => {
    const [emitted, written, sent]: [string[], string[], unknown[]] = [[], [], []]
    const typedBody = 'header\nfoo typed\n'
    const typedSha = 'f047b63315a15ee9ecdb4e6464ea9104d043b890474aed7996545cd1301c9f81'
    const [bomOld2, bomOther2] = ['\uFEFFheader\nfoo old2\n', '\uFEFFheader\nfoo other2\n']
    const old2Sha = '1104cdac894864f96c67b81b78f78a9376f7560b61cbf32ad5f21c334c59f195'
    const other2Sha = '4f63a014cfbaedf9f4b638c3b7a07179f2bd955f4306a74563e9eb60018f4f97'
    const bomV2 = '\uFEFFheader\nfoo v2\n'
    const v2Sha = '40579b22badada49d8b64f909ad28dc1fb15ecd902cb04a086c468793fa4eccf'
    // F1A + R8-F3: Real DiffViewer + real @monaco-editor/react <DiffEditor> + real ITextModel.
    const sf = { id: 'single-f1', mode: 'diff' as const, filePath: '/code/app/new.ts' }
    const singleFile = makeOpenFile({ ...sf, relativePath: rel, diffSource: 'unstaged' })
    seedStore(singleFile, sent)
    const v1 = { modelKey: 'f1-viewer', modelOwnerKey: 'single-f1', language: 'typescript' }
    const v2 = { filePath: '/code/app/new.ts', relativePath: rel, sideBySide: true, editable: true }
    const vBase = { ...v1, ...v2, worktreeId: LOCAL_WT_ID, workspaceRootPath: '/code/app' }
    let pushCtrl: ((m: string, b?: string, d?: boolean) => void) | null = null
    const runOpen = async (pane: object, sha?: string, raw = 'foo', dirtyContent?: string) => {
      act(() => useAppStore.getState().closeInlineChatFloatingWindow())
      const openAction = h.acts.get(pane)?.get('orca.inlineChat.open')
      expect(openAction).toBeTypeOf('function')
      act(() => openAction!())
      const d = useAppStore.getState().inlineChatFloatingWindow
      expect(d?.mode === 'draft' && canSubmitInlineChatDraft(d)).toBe(true)
      if (d?.mode === 'draft') {
        await act(async () => submitInlineChat(d, prompt))
      }
      const dBuf = { kind: 'full', content: dirtyContent }
      const eM = dirtyContent !== undefined ? { dirtyBuffer: dBuf } : { expectedContentSha256: sha }
      expect(sent.at(-1)).toMatchObject({ selectedRawText: raw, ...eM })
    }
    type CP1 = { init?: string; initBase?: string; initDraft?: boolean }
    type CtrlProps = CP1 & { mk?: string; onEmit?: string[] }
    function ControlledDiffViewer(cp: CtrlProps) {
      const { init = bomBody, initBase = init, initDraft, mk = 'f1-viewer', onEmit = emitted } = cp
      const [mod, setM] = useState(init)
      const [base, setB] = useState(initBase)
      const [isDraft, setDr] = useState<boolean | undefined>(initDraft)
      const dc = { ...diffResult, modifiedContent: base, loadedHeadSha: HEAD_SHA }
      useInlineChatProjectionSource(buildSingleDrawer(singleFile, dc))
      const sIf = <T>(v: T | undefined, fn: (x: T) => void) => v !== undefined && fn(v)
      const setP = (m: string, b?: string, d?: boolean) => (setM(m), sIf(b, setB), sIf(d, setDr))
      useLayoutEffect(() => void (pushCtrl = setP), [])
      const p1 = { ...vBase, modelKey: mk, originalContent: bomOriginal, modifiedContent: mod }
      const dr = isDraft !== undefined ? { modifiedContentIsDraft: isDraft } : {}
      const p2 = { inlineChatBaselineText: base, inlineChatViewStateId: singleFile.id, ...dr }
      const onC = (n: string) => (onEmit.push(n), setM(n), sIf(initDraft, () => setDr(true)))
      const p3 = { fileRepoHeadSha: HEAD_SHA, onContentChange: onC }
      return React.createElement(DiffViewer, { ...p1, ...p2, ...p3 })
    }
    type PaneEd = monaco.editor.IStandaloneCodeEditor
    const withCtrl = async (props: CtrlProps, fn: (ed: PaneEd, mod: M) => Promise<void>) => {
      const view = render(React.createElement(ControlledDiffViewer, props))
      try {
        await waitFor(() => expect(h.diff?.getModifiedEditor().getModel()).toBeTruthy())
        const ed = h.diff!.getModifiedEditor()
        await fn(ed, ed.getModel()!)
      } finally {
        view.unmount()
        Object.assign(h, { edits: 0, diff: null })
      }
    }
    await withCtrl({}, async (vModEd, vMod) => {
      act(() => vMod.applyEdits([{ range: new monaco.Range(2, 5, 2, 10), text: 'typed' }]))
      const vA = [emitted, h.edits, vMod.getLineContent(1), vMod.getValue()]
      const vExp = [[typedBody], 0, 'header', typedBody, `\uFEFF${typedBody}`]
      expect([...vA, vMod.getValue(undefined, true)]).toEqual(vExp)
      // R8-F3: controlled BOM reload + Discard Changes must not double BOM or echo onContentChange.
      act(() => pushCtrl!(bomV2, bomV2))
      const r8A = [emitted, vMod.getLineContent(1), vMod.getValue(), vMod.getValue(undefined, true)]
      expect(r8A).toEqual([[typedBody], 'header', 'header\nfoo v2\n', bomV2])
      await waitFor(() => expect(h.acts.get(vModEd)?.has('orca.inlineChat.open')).toBe(true))
      await runOpen(vModEd, v2Sha, 'foo')
      h.sel = new monaco.Selection(1, 1, 1, 7)
      await runOpen(vModEd, v2Sha, 'header')
      h.sel = new monaco.Selection(2, 1, 2, 4)
      act(() => pushCtrl!(bomBody, bomBody))
      const discExp = [[typedBody], 'header', 'header\nfoo other\n']
      expect([emitted, vMod.getLineContent(1), vMod.getValue()]).toEqual(discExp)
      // Subsequent user edit + Undo back to clean after controlled reload still emits normally.
      const rEdit = [{ range: new monaco.Range(2, 5, 2, 10), text: 'again' }]
      act(() => (vMod.pushStackElement(), vMod.pushEditOperations([], rEdit, () => null)))
      act(() => (vMod.pushStackElement(), vMod.undo()))
      expect(emitted.slice(-2)).toEqual(['header\nfoo again\n', 'header\nfoo other\n'])
    })
    // R8-F3 non-BOM -> BOM reload and dirty double-BOM edit on mounted editable DiffViewer.
    const [nbEmit, dblEmit]: [string[], string[]] = [[], []]
    const nbCfg = { init: 'header\nfoo other\n', mk: 'f3-nb', onEmit: nbEmit }
    await withCtrl(nbCfg, async (ed, mod) => {
      act(() => pushCtrl!(bomV2, bomV2))
      const nbAct = [nbEmit, mod.getLineContent(1), mod.getValue()]
      expect(nbAct).toEqual([[], 'header', 'header\nfoo v2\n'])
      await waitFor(() => expect(h.acts.get(ed)?.has('orca.inlineChat.open')).toBe(true))
      await runOpen(ed, v2Sha, 'foo')
    })
    const dblCfg = { init: '\uFEFF\uFEFFheader\nfoo other\n', mk: 'f3-dbl', onEmit: dblEmit }
    await withCtrl(dblCfg, async (_ed, dblM) => {
      act(() => dblM.applyEdits([{ range: new monaco.Range(2, 5, 2, 10), text: 'typed' }]))
      const dT = '\uFEFFheader\nfoo typed\n'
      const d1 = [dblEmit, h.edits, dblM.getLineContent(1), dblM.getValue()]
      const dExp = [[dT], 0, '\uFEFFheader', dT, `\uFEFF${dT}`]
      expect([...d1, dblM.getValue(undefined, true)]).toEqual(dExp)
    })
    // R9-F2: split-pane (2C), Edit -> Changes first & kept remount (2DFirst/2DKept), and Scenario Z Discard (2E).
    const [dblDisk, dblDraft] = ['\uFEFF\uFEFFheader\nfoo other\n', '\uFEFFheader\nfoo typed\n']
    const [e2c, e2df, e2dk, e2e]: string[][] = [[], [], [], []]
    const sid = singleFile.id
    const setDraftSt = (d?: string) => {
      const s = useAppStore.getState()
      const setD = () => (d === undefined ? s.clearEditorDraft(sid) : s.setEditorDraft(sid, d))
      act(() => void (setD(), s.markFileDirty(sid, d !== undefined)))
    }
    const openR9 = async (ed: PaneEd, sha?: string, dirty?: string) => {
      await waitFor(() => expect(h.acts.get(ed)?.has('orca.inlineChat.open')).toBe(true))
      await runOpen(ed, sha, 'foo', dirty)
    }
    const cfg2c = { init: dblDisk, initDraft: false, mk: 'r9-2c', onEmit: e2c }
    await withCtrl(cfg2c, async (ed, mod) => {
      setDraftSt(dblDraft)
      act(() => pushCtrl!(dblDraft, undefined, true))
      const wt = { kind: 'working-tree' as const, headSha: HEAD_SHA }
      const e1 = { isDiffOriginalSide: false, viewTarget: wt, isDirty: true, liveText: dblDraft }
      const e2 = { baselineText: dblDisk, surfaceKind: 'monaco-diff-modified' as const }
      const c2c = isInlineChatBufferCompatibleWithSource(mod.getValue(), { ...e1, ...e2 })
      const a2c = [e2c, mod.getLineContent(1), mod.getValue(), c2c]
      expect(a2c).toEqual([[], '\uFEFFheader', dblDraft, true])
      await openR9(ed, undefined, dblDraft)
    })
    const chk2d = async (mk: string, onEmit: string[]) => {
      const cfg = { init: dblDraft, initBase: dblDisk, initDraft: true, mk, onEmit }
      await withCtrl(cfg, async (ed, mod) => {
        const a2d = [onEmit, mod.getLineContent(1), mod.getValue()]
        expect(a2d).toEqual([[], '\uFEFFheader', dblDraft])
        await openR9(ed, undefined, dblDraft)
      })
    }
    await chk2d('r9-2df', e2df)
    setDraftSt(undefined)
    await withCtrl({ init: dblDisk, initDraft: false, mk: 'r9-2dk', onEmit: e2dk }, async () => {})
    setDraftSt(dblDraft)
    await chk2d('r9-2dk', e2dk)
    setDraftSt(undefined)
    const cfg2e = { init: 'header\nfoo other\n', initDraft: false, mk: 'r9-2e', onEmit: e2e }
    await withCtrl(cfg2e, async (ed, mod) => {
      act(() => mod.applyEdits([{ range: new monaco.Range(1, 1, 1, 1), text: '\uFEFF' }]))
      setDraftSt(bomBody)
      expect([e2e, mod.getLineContent(1)]).toEqual([[bomBody], '\uFEFFheader'])
      setDraftSt(undefined)
      act(() => pushCtrl!(bomBody, bomBody, false))
      const e2eExp = [[bomBody], 'header', 'header\nfoo other\n']
      expect([e2e, mod.getLineContent(1), mod.getValue()]).toEqual(e2eExp)
      await openR9(ed, bomSha)
    })

    // F3: Remounting real DiffViewer on kept models wipes _buffer._bom via withoutBom; both diff sides still prove BOM baselines.
    const f3C = { originalContent: bomOld2, modifiedContent: bomOther2, loadedHeadSha: HEAD_SHA }
    const f3D = buildSingleDrawer(singleFile, { ...diffResult, ...f3C })
    const f3Hook = renderHook(() => useInlineChatProjectionSource(f3D))
    const r1 = { ...vBase, originalContent: bomOld2, modifiedContent: bomOther2 }
    const r2 = { inlineChatBaselineText: bomOther2, inlineChatViewStateId: singleFile.id }
    const rEl = React.createElement(DiffViewer, { ...r1, ...r2, fileRepoHeadSha: HEAD_SHA })
    const vRemount = render(rEl)
    await waitFor(() => expect(h.diff?.getModifiedEditor().getModel()).toBeTruthy())
    const [kOrigEd, kModEd] = [h.diff!.getOriginalEditor(), h.diff!.getModifiedEditor()]
    await waitFor(() => expect(h.acts.get(kModEd)?.has('orca.inlineChat.open')).toBe(true))
    const kO = kOrigEd.getModel()!.getValue(undefined, true)
    const kM = kModEd.getModel()!.getValue(undefined, true)
    expect([kO, kM]).toEqual(['header\nfoo old2\n', 'header\nfoo other2\n'])
    await runOpen(kOrigEd, old2Sha)
    await runOpen(kModEd, other2Sha)
    const runAll = (...fns: Fn[]) => fns.forEach((f) => f())
    runAll(vRemount.unmount, f3Hook.unmount, () => Object.assign(h, { edits: 0, diff: null }))

    // F1B & F2: Real DiffSectionItem + DiffSectionBody + <DiffEditor> + useCombinedDiffSectionSave + post-save Inline Chat.
    const cf = { id: 'comb-f2', mode: 'diff' as const, filePath: '/code/app', relativePath: '' }
    const combFile = makeOpenFile({ ...cf, diffSource: 'combined-uncommitted' })
    seedStore(combFile, sent)
    const wf = async (r: { content: string }) => (written.push(r.content), { ok: true as const })
    setWinApi({ ...origWindowApi, fs: { ...origWindowApi?.fs, writeFile: wf } })
    const entry = { area: 'unstaged' as const, path: rel, status: 'modified' as const }
    const src = contentTypes.captureCombinedSectionSource(useAppStore.getState(), combFile, entry)
    const opRes = { filePath: '/code/app/new.ts', worktreePath: '/code/app' }
    const op = acquireEditorFileOperation(useAppStore.getState, combFile, opRes)
    const sF = { key: `unstaged:${rel}`, dirty: false, collapsed: false, loading: false }
    const stamped = contentTypes.stampCombinedDiffResult(diffResult, src, src)
    const sRest = { largeDiffRenderLimit: null, operation: op, diffResult: stamped }
    const initSec: DiffSection = { ...entry, ...diffResult, ...sF, ...sRest }
    let [latestSec, runSave]: [DiffSection, (() => Promise<boolean>) | null] = [initSec, null]
    const vf = () => {}
    function CombinedHarness(): React.JSX.Element {
      const [sections, setSections] = useState<DiffSection[]>([initSec])
      const sectionsRef = useRef(sections)
      const syncRef = () => void ((sectionsRef.current = sections), (latestSec = sections[0]))
      useLayoutEffect(syncRef, [sections])
      const [, setHeights] = useState<Record<number, number>>({})
      const sArgs = { file: combFile, sectionsRef, setSectionHeights: setHeights, setSections }
      const save = useCombinedDiffSectionSave(sArgs)
      runSave = () => save.handleSectionSaveRef.current(0)
      const p0 = { section: sections[0], index: 0, isBranchMode: false, sideBySide: true }
      const p1 = { isDark: true, sectionHeight: 200, worktreeId: LOCAL_WT_ID }
      const p2 = { combinedDiffFileId: combFile.id, viewStateId: combFile.id, toggleSideBySide: vf }
      const p3 = { workspaceRootPath: '/code/app', loadSection: vf, retrySection: vf }
      const p4 = { toggleSection: vf, openSection: vf, openSectionTitle: 'Open' }
      const p5 = { setSectionHeights: setHeights, setSections, ...save }
      return React.createElement(DiffSectionItem, { ...p0, ...p1, ...p2, ...p3, ...p4, ...p5 })
    }
    const cView = render(React.createElement(CombinedHarness))
    await waitFor(() => expect(h.diff?.getModifiedEditor().getModel()).toBeTruthy())
    const cMod = h.diff!.getModifiedEditor().getModel()!
    act(() => cMod.applyEdits([{ range: new monaco.Range(2, 5, 2, 10), text: 'typed' }]))
    await waitFor(() => expect(latestSec.dirty).toBe(true))
    const eA = [h.edits, latestSec.modifiedContent, cMod.getLineContent(1)]
    const eExp = [0, typedBody, 'header', `\uFEFF${typedBody}`]
    expect([...eA, cMod.getValue(undefined, true)]).toEqual(eExp)
    let saved = false
    await act(async () => void (saved = await runSave!()))
    await waitFor(() => expect(latestSec.dirty).toBe(false))
    const sD = latestSec.diffResult?.kind === 'text' ? latestSec.diffResult.modifiedContent : null
    const sSnap = [saved, written, latestSec.modifiedContent, sD, cMod.getValue(undefined, true)]
    expect(sSnap).toEqual([true, [typedBody], typedBody, typedBody, `\uFEFF${typedBody}`])
    // Post-save clean Inline Chat succeeds while mounted model still retains stale _buffer._bom in memory.
    const postHook = renderHook(() => useCombSection(latestSec, combFile.id))
    let [postAvail, postOk] = [false, false]
    const pAv = (v: boolean) => void (postAvail = v)
    const pHost = makeHost(cMod, () => new monaco.Selection(2, 1, 2, 4), pAv)
    const pMeta = () => combinedMeta(postHook.result.current, 'unstaged')
    const pArgs = { editor: pHost, dismissOffer: vf, getMeta: pMeta }
    const pBind = installMonacoInlineChatActionBinding(pArgs)
    act(() => useAppStore.getState().closeInlineChatFloatingWindow())
    pBind.syncAvailability({ exact: true })
    act(() => void (postOk = pBind.trigger()))
    const postDraft = useAppStore.getState().inlineChatFloatingWindow
    const postReady = postDraft?.mode === 'draft' && canSubmitInlineChatDraft(postDraft)
    expect([postAvail, postOk, postReady]).toEqual([true, true, true])
    if (postDraft?.mode === 'draft') {
      await act(async () => submitInlineChat(postDraft, prompt))
    }
    expect(sent.at(-1)).toMatchObject({ expectedContentSha256: typedSha, selectedRawText: 'foo' })
    runAll(pBind.dispose, postHook.unmount, cView.unmount)
  })
})
