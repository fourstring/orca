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
import { acquireEditorFileOperation as acquireOp } from '@/lib/editor/file-operations/editor-file-operation-owner'
import { useAppStore } from '@/store/index'
import { makeFolderWorkspace } from '@/store/folder-workspaces/folder-workspace.test-fixture'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { makeOpenFile as makeFixtureFile } from '@/store/slices/editor/types/open-file.test-fixture'
import { findKnownWorktreeById as findWt } from '@/store/slices/worktrees/listing/detected-worktree-meta'
import { makeWorktree as makeFixtureWorktree } from '@/store/slices/worktrees/worktree.test-fixture'
import { FIXTURE_UNANCHORED_ITEMS as UNANCHORED } from '@/components/inline-chat/drawer-data.test-fixture'
import { useSectionDraftSources } from '@/components/inline-chat/InlineChatSectionDrawer'
import { resolveEditorPanelInlineChatDrawerTarget as resolveDrawer } from '@/components/inline-chat/file-drawer-targets'
import { submitInlineChat as submitIC } from '@/components/inline-chat/send'
import { canSubmitInlineChatDraft as canSubmit } from '@/components/inline-chat/submit-selection'
import { useInlineChatDrawerController as useDrawerCtrl } from '@/components/inline-chat/use-drawer-controller'
import { useInlineChatProjectionSource as useProj } from '@/components/inline-chat/use-floating-projection'
import { useCombinedDiffSectionSave as useCombSave } from '../combined-diff/review-controls/use-combined-diff-section-save'
import DiffViewer from '../diff/monaco-view/DiffViewer'
import { buildDiffViewerInlineChatSelectionMeta as buildDiffMeta } from '../diff/monaco-view/diff-viewer-props'
import { DiffSectionItem } from '../diff/sections/DiffSectionItem'
import type { DiffSection } from '../diff/sections/diff-section-types'
import { useCombinedDiffSectionSelection as useCombSel } from '../diff/sections/use-combined-diff-section-selection'
import * as contentTypes from '../loading/editor-panel-content-types'
import { installMonacoInlineChatActionBinding as bindIC } from './inline-chat-monaco-action-binding'
import * as elig from './inline-chat-selection-eligibility'
import { isInlineChatBufferCompatibleWithSource as isBufCompat } from './inline-chat-selection-opener'

const [cW, cm] = [composeWorktreeId, (s: string) => ({ kind: 'commit' as const, commitSha: s })]
const shas = [1, 2, 3, 4, 5].map((n) => `${n}`.repeat(40))
const [HEAD_SHA, BASE_SHA, COMMIT_SHA, PARENT_SHA, FRESH_SHA] = shas
const BASE_REPO = { displayName: 'app', badgeColor: '#000', addedAt: 0 }
const makeRepo = (o: Partial<Repo> & Pick<Repo, 'id' | 'path'>): Repo => ({ ...BASE_REPO, ...o })
const LOCAL_REPO = makeRepo({ id: 'repo-local', path: '/code/app', executionHostId: 'local' })
const wt = (r: string, p: string, hostId: Worktree['hostId'], env?: string, head = HEAD_SHA) => {
  const b = { id: cW(r, p), repoId: r, path: p, hostId, head, branch: 'main', isMainWorktree: true }
  return makeFixtureWorktree(env ? { ...b, runtimeOwnerEnvironmentId: env } : b)
}
const tw = (h: Worktree['hostId'], d: string, e?: string) => wt('repo-twin', '/code/twin', h, e, d)
const [L_WT, LOCAL_WT] = [cW('repo-local', '/code/app'), wt('repo-local', '/code/app', 'local')]
const TWIN_WT = cW('repo-twin', '/code/twin')
const f0 = { id: 'file-1', filePath: '/code/app/src/index.ts', relativePath: 'src/index.ts' }
const mF = (o: Partial<OpenFile> = {}) => makeFixtureFile({ ...f0, worktreeId: L_WT, ...o })
type S = 'original' | 'modified'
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
    'repo-twin': [tw('local', BASE_SHA), tw('runtime:env-1', COMMIT_SHA, 'env-1')],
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
  return { ...cat, ...e1, ...e2, ...rest, getKnownWorktreeById: (id, h) => findWt(cat, id, h) }
}

const [e0, mB] = [{ relativePath: 'src/index.ts', worktreeId: L_WT }, makeBaseState]
const e = (state: EligState, o: Partial<Omit<EligInput, 'state'>> = {}) =>
  elig.resolveInlineChatSelectionEligibility({ state, ...e0, ...o })

describe('inline-chat Spec §1 eligibility, host ownership, and viewTarget invariants', () => {
  it('keeps the edit-tab owner while using the renamed HEAD path and matching working-tree key', () => {
    const [file, ctx] = [mF(), { fileId: f0.id }]
    const ren = { path: file.relativePath, area: 'staged' as const, status: 'renamed' as const }
    const gW = { [L_WT]: [{ ...ren, oldPath: 'src/old.ts' }] }
    const state = mB({ openFiles: [file], gitStatusByWorktree: gW })
    const oExp = { fileId: file.id, filePath: 'src/old.ts', viewTarget: cm(HEAD_SHA) }
    expect(e(state, { side: 'original', context: ctx })).toMatchObject(oExp)
    expect(e(state, { side: 'modified', context: ctx })?.resolutionKey).toContain('src/old.ts')
  })

  it('fails closed on direct SSH, nested SSH, ambiguous twins, unresolved owners, and invalid PR/selector inputs', () => {
    const [state, cv, app, prId] = [mB(), cm(COMMIT_SHA), '/code/app', 'github-pr:org/repo#42']
    const check = (w: string | null, ctx?: EligInput['context'], st = state, side?: S) =>
      e(st, { worktreeId: w, side, context: ctx })

    expect(check(cW('repo-direct-ssh', '/srv/app'))).toBeNull()
    const nId = cW('repo-nested-ssh', '/srv/nested')
    expect(check(nId, { runtimeEnvironmentId: 'env-1' })).toBeNull()
    expect(check(cW('repo-twin', '/code/twin'))).toBeNull()
    expect(check(L_WT, { runtimeEnvironmentId: 'unresolved-owner', worktreePath: app })).toBeNull()
    expect(check(prId)).toBeNull()

    // Null/empty worktreeId must never wildcard onto a sibling open file.
    const sib = mF({ id: 'sibling-edit', isDirty: true })
    const drafts = { 'sibling-edit': 'sibling draft' }
    const sibSt = mB({ openFiles: [sib], activeFileId: sib.id, editorDrafts: drafts })
    expect(check(null, undefined, sibSt, 'modified')).toBeNull()

    // PR diff rejects missing/empty/synthetic/unknown selectors, non-commit targets, and path mismatches.
    const prBad = [
      [app, undefined, cv],
      [app, 'id:', cv],
      [app, 'id:not-owned', cv],
      [app, 'id:github-pr:org/repo#42', cv],
      ['/notes', 'id:folder:notes', cv],
      ['/home/user', `id:${FLOATING_TERMINAL_WORKTREE_ID}`, cv],
      [app, L_WT, { kind: 'working-tree' as const, headSha: HEAD_SHA }],
      ['/wrong/path', L_WT, cv]
    ] as const
    for (const [worktreePath, worktreeSelector, viewTarget] of prBad) {
      expect(check(prId, { worktreePath, worktreeSelector, viewTarget })).toBeNull()
    }
    // Non-PR empty or unknown selectors must also fail closed even with supplied path.
    for (const worktreeSelector of ['', 'id:', 'id:not-owned']) {
      expect(check(L_WT, { worktreeSelector, worktreePath: app })).toBeNull()
    }
    // PR diff WITH verified commit target + real matching host-qualified owner/path is allowed.
    const pr = check(prId, { worktreePath: app, worktreeSelector: L_WT, viewTarget: cv })
    expect(pr?.hostId).toBe('local')
    expect(pr?.worktree).toBe(`id:${L_WT}`)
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
    for (const f of blockedSpecs.map(mF)) {
      const state = mB({ openFiles: [f], activeFileId: f.id })
      expect(e(state, { relativePath: f.relativePath, worktreeId: f.worktreeId })).toBeNull()
    }
    const caps = { 'runtime:env-1': { supported: false, reason: 'sqlite-unavailable' as const } }
    const baseState = mB({ inlineChatCapabilitiesByHost: caps })
    expect(e(baseState, { worktreeId: cW('repo-remote', '/home/orca/app') })).toBeNull()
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
    const crTab = mF({ ...cf, filePath: '/code/app', conflictReview: cr })
    const otherTab = mF({ id: 'other-active-1', relativePath: 'src/other.ts' })
    const cSt = mB({ openFiles: [crTab, otherTab], activeFileId: otherTab.id })
    expect(e(cSt, { relativePath: 'src/conflicted.ts' })).toBeNull()

    const [editTab, eCtx] = [mF({ id: 'edit-1', isDirty: true }), { fileId: 'edit-1' }]
    const cc1 = { commitOid: COMMIT_SHA, parentOid: PARENT_SHA, compareRef: COMMIT_SHA }
    const commitCompare = { ...cc1, baseRef: PARENT_SHA, compareVersion: '1' }
    const cDiff = { mode: 'diff' as const, diffSource: 'commit' as const, commitCompare }
    const commitDiffTab = mF({ id: 'diff-1', ...cDiff })
    const mdBase = { relativePath: 'docs/guide.md', filePath: '/code/app/docs/guide.md' }
    const mdFile = (id: string, x: Partial<OpenFile>) => mF({ id, ...mdBase, ...x })
    const pv = { mode: 'markdown-preview' as const, isDirty: false }
    const previewTab = mdFile('preview-1', { ...pv, markdownPreviewSourceFileId: 'edit-md-1' })
    const [mdE, mdC] = [mdFile('edit-md-1', { isDirty: true }), mdFile('diff-md-1', cDiff)]
    const tabs = [editTab, commitDiffTab, previewTab, mdE, mdC]
    const sE = { openFiles: tabs, activeFileId: commitDiffTab.id }
    const splitState = mB({ ...sE, editorDrafts: { 'edit-1': 'unsaved edit' } })

    const resolvedEdit = e(splitState)
    expect(resolvedEdit?.fileId).toBe('edit-1')
    expect(resolvedEdit?.viewTarget).toEqual({ kind: 'working-tree', headSha: HEAD_SHA })
    expect(resolvedEdit?.liveText).toBe('unsaved edit')

    // Unqualified diff side with BOTH editTab (ChangesModeView) and commitDiffTab is ambiguous -> fail closed.
    expect(e(splitState, { side: 'original' })).toBeNull()

    // Explicit fileId resolves ChangesModeView (HEAD) even while sibling commit diff is active.
    const cOrig = e(splitState, { side: 'original', context: eCtx })
    expect(cOrig?.fileId).toBe('edit-1')
    expect(cOrig?.viewTarget).toEqual(cm(HEAD_SHA))

    // Explicit fileId resolves commit diff even while editTab is active.
    const dArg = { side: 'original' as const, context: { fileId: commitDiffTab.id } }
    const dOrig = e({ ...splitState, activeFileId: editTab.id }, dArg)
    expect(dOrig?.fileId).toBe('diff-1')
    expect(dOrig?.viewTarget).toEqual(cm(PARENT_SHA))

    // Unqualified markdown-preview never inherits an active sibling commit diff.
    const mdState = { ...splitState, activeFileId: mdC.id }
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
    expect(e(splitState, { relativePath: 'src/other.ts', context: eCtx })).toBeNull()
    const badSide = { relativePath: 'docs/guide.md', side: 'original' as const }
    expect(e(splitState, { ...badSide, context: { fileId: previewTab.id } })).toBeNull()

    // Same-path local/remote twins never share drafts across hosts.
    const td = { 'twin-remote': 'remote dirty draft' }
    const rt = { id: 'twin-remote', isDirty: true, filePath: '/code/twin/src/index.ts' }
    const rTab = mF({ ...rt, worktreeId: TWIN_WT, runtimeEnvironmentId: 'env-1' })
    const twinState = mB({ openFiles: [rTab], activeFileId: rTab.id, editorDrafts: td })
    const lt = e(twinState, { worktreeId: TWIN_WT, context: { runtimeEnvironmentId: null } })
    expect(lt?.hostId).toBe('local')
    expect(lt?.fileId).toBeNull()
    expect(lt?.isDirty).toBe(false)
    expect(lt?.liveText).toBeUndefined()

    const rCtx = { fileId: rTab.id, runtimeEnvironmentId: 'env-1' }
    const remoteTwin = e(twinState, { worktreeId: TWIN_WT, context: rCtx })
    expect(remoteTwin?.hostId).toBe('runtime:env-1')
    expect(remoteTwin?.liveText).toBe('remote dirty draft')

    // Explicit liveText: null must not mask store draft or bypass dirty-source handling.
    const nullLive = e(splitState, { context: { ...eCtx, liveText: null } })
    expect(nullLive?.isDirty).toBe(true)
    expect(nullLive?.liveText).toBe('unsaved edit')
  })

  it('derives Spec §4.2 viewTarget for folder, working-tree, index, commit, branch, and rejects missing SHAs', () => {
    const [state, fArg] = [mB(), { relativePath: 'note.md', worktreeId: 'folder:notes' }]
    expect(e(state, fArg)?.viewTarget).toEqual({ kind: 'folder' })
    const wtHead = { kind: 'working-tree', headSha: HEAD_SHA }
    const idxHead = { kind: 'index', headSha: HEAD_SHA }
    const wslArg = { worktreeId: cW('repo-wsl', '/home/dev/app') }
    expect(e(state, wslArg)).toMatchObject({ hostId: 'runtime:wsl%3AUbuntu', viewTarget: wtHead })

    const targetOf = (f: OpenFile, side: 'original' | 'modified', area?: 'staged' | 'unstaged') => {
      const ctx = area ? { context: { combinedSectionArea: area } } : {}
      return e(mB({ openFiles: [f], activeFileId: f.id }), { side, ...ctx })?.viewTarget
    }

    const unstagedDiff = mF({ mode: 'diff', diffSource: 'unstaged' })
    expect(targetOf(unstagedDiff, 'original')).toEqual(idxHead)
    expect(targetOf(unstagedDiff, 'modified')).toEqual(wtHead)

    const stagedDiff = mF({ mode: 'diff', diffSource: 'staged' })
    expect(targetOf(stagedDiff, 'original')).toEqual(cm(HEAD_SHA))
    expect(targetOf(stagedDiff, 'modified')).toEqual(idxHead)

    const rc1 = { commitOid: COMMIT_SHA, parentOid: null, compareRef: COMMIT_SHA }
    const rc = { ...rc1, baseRef: '', compareVersion: '1' }
    const rootCommitDiff = mF({ mode: 'diff', diffSource: 'commit', commitCompare: rc })
    expect(targetOf(rootCommitDiff, 'original')).toBeUndefined()
    expect(targetOf(rootCommitDiff, 'modified')).toEqual(cm(COMMIT_SHA))

    const bc1 = { baseRef: 'main', baseOid: PARENT_SHA, compareRef: 'HEAD' }
    const bc = { ...bc1, headOid: COMMIT_SHA, mergeBase: BASE_SHA, compareVersion: '1' }
    const branchDiff = mF({ mode: 'diff', diffSource: 'branch', branchCompare: bc })
    expect(targetOf(branchDiff, 'original')).toEqual(cm(BASE_SHA))
    expect(targetOf(branchDiff, 'modified')).toEqual(cm(COMMIT_SHA))

    const combinedOf = (ds: OpenFile['diffSource'], f?: OpenFile['combinedAreaFilter']) =>
      mF({ mode: 'diff', diffSource: ds, combinedAreaFilter: f, relativePath: '' })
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
    const tf = { filePath: '/code/twin/src/index.ts', worktreeId: TWIN_WT }
    const tF = (id: string, env: string | null) => mF({ id, ...tf, runtimeEnvironmentId: env })
    const [rTab, lTab] = [tF('twin-remote-edit', 'env-1'), tF('twin-local-edit', null)]
    const bs1 = { baseRef: 'main', baseOid: PARENT_SHA, compareRef: 'HEAD', headOid: BASE_SHA }
    const bs2 = { mergeBase: PARENT_SHA, changedFiles: 0, status: 'ready' as const }
    const tO = { openFiles: [rTab, lTab], activeFileId: rTab.id }
    // Local status poll overwrote the id-only status & branch summary slots with BASE_SHA (222...).
    const [tB, tH] = [{ [TWIN_WT]: { ...bs1, ...bs2 } }, { [TWIN_WT]: BASE_SHA, [L_WT]: FRESH_SHA }]
    const tA = { ...tO, gitStatusHeadByWorktree: tH, gitBranchCompareSummaryByWorktree: tB }
    const [twinState, lCtx] = [mB(tA), { fileId: lTab.id, runtimeEnvironmentId: null }]
    const rCtx = { fileId: rTab.id, runtimeEnvironmentId: 'env-1' }
    // Remote twin (head = 333...) must NEVER borrow local's id-only status (222...).
    const rOrig = { worktreeId: TWIN_WT, side: 'original' as const, context: rCtx }
    const lOrig = { worktreeId: TWIN_WT, side: 'original' as const, context: lCtx }
    expect(e(twinState, rOrig)?.viewTarget).toEqual(cm(COMMIT_SHA))
    expect(e(twinState, lOrig)?.viewTarget).toEqual(cm(BASE_SHA))

    // Single-owner worktree still prefers fresher gitStatusHeadByWorktree (555... over 111...).
    const sTab = mF({ id: 'single-edit', worktreeId: L_WT })
    const sArg = { side: 'original' as const, context: { fileId: sTab.id } }
    expect(e({ ...twinState, openFiles: [sTab] }, sArg)?.viewTarget).toEqual(cm(FRESH_SHA))

    // Remote twin with missing host-qualified HEAD fails closed instead of borrowing id-only 222....
    const twinList = [tw('local', BASE_SHA), tw('runtime:env-1', '', 'env-1')]
    const m1 = { worktreesByRepo: { 'repo-twin': twinList }, openFiles: [rTab] }
    const m2 = { gitStatusHeadByWorktree: { [TWIN_WT]: BASE_SHA } }
    const missSt = mB({ ...m1, ...m2, gitBranchCompareSummaryByWorktree: tB })
    expect(e(missSt, rOrig)).toBeNull()
    expect(e(missSt, { worktreeId: TWIN_WT, context: rCtx })).toBeNull()
  })
})

describe('real Monaco UTF-8 BOM inline-chat proof across single and combined diff views', () => {
  const [initial, rel, indexOid] = [useAppStore.getState(), 'new.ts', 'c'.repeat(40)]
  const [bomOriginal, bomBody] = ['\uFEFFheader\nfoo first\n', '\uFEFFheader\nfoo other\n']
  const bomSha = '6f8efea66b21fd36ee7c2df6c4d3c64bb02bdfdcda060574aa2a3312050b9a9d'
  const prompt = { agent: 'codex' as const, permission: 'ask' as const, paths: [], text: 'x' }
  type Fn = () => void
  type M = monaco.editor.ITextModel
  type DiffEd = monaco.editor.IStandaloneDiffEditor
  const [vf, eA, eO, noop] = [() => {}, () => [], () => ({}), () => ({ dispose: () => {} })]
  const [div, pos] = [() => document.createElement('div'), () => ({ top: 1, left: 1, height: 18 })]
  const [cdc, lay] = [() => ({ clear: vf, set: eA }), 'side-by-side' as const]
  const [RO, Sel, Rng] = [monaco.editor.EditorOption.readOnly, monaco.Selection, monaco.Range]
  const [r10, r7] = [new Rng(2, 5, 2, 10), new Rng(2, 5, 2, 7)]
  const [call, gvb] = [(f: Fn) => f(), (m: M) => m.getValue(undefined, true)]
  const subSet = (s: Set<Fn>) => (cb: Fn) => (s.add(cb), { dispose: () => s.delete(cb) })
  const { captureCombinedSectionSource: capSrc, stampCombinedDiffResult: stamp } = contentTypes
  const origWindowApi = window.api
  const b0 = { kind: 'text' as const, originalContent: bomOriginal, modifiedContent: bomBody }
  const b1 = { originalIsBinary: false as const, modifiedIsBinary: false as const, indexOid }
  const diffResult = { ...b0, ...b1, headSha: HEAD_SHA }
  const [gSt, acts] = [() => useAppStore.getState(), new WeakMap<object, Map<string, Fn>>()]
  const h = { edits: 0, diff: ((): DiffEd | null => null)(), acts, sel: new Sel(2, 1, 2, 4) }
  const resetH = () => void Object.assign(h, { edits: 0, diff: null, sel: new Sel(2, 1, 2, 4) })
  const pGet = <T extends Record<string, unknown>>(t: T, k: string | symbol) =>
    typeof k === 'string' && k in t ? t[k] : String(k).startsWith('on') ? noop : () => null
  const withProxy = <T extends Record<string, unknown>>(t: T): T => new Proxy(t, { get: pGet })
  const makeRealPane = (ro: boolean, countEdits: boolean) => {
    let [model, readOnly, valSub]: [M | null, boolean, { dispose: Fn } | null] = [null, ro, null]
    const [onDisp, onCh, onVal] = [new Set<Fn>(), new Set<Fn>(), new Set<Fn>()]
    const [dom, ps] = [div(), new Map<string, Fn>()]
    const ui1 = { getContainerDomNode: () => dom, getDomNode: () => dom, getSelection: () => h.sel }
    const ui2 = { getContentHeight: () => 40, createDecorationsCollection: cdc, getRawOptions: eO }
    const ui3 = { getScrolledVisiblePosition: pos, createContextKey: () => ({ set: vf }) }
    type EdOp = monaco.editor.IIdentifiedSingleEditOperation
    const [onV, pushS] = [() => onVal.forEach(call), () => (model?.pushStackElement(), true)]
    const bindM = (m: M | null) => ((model = m), (valSub = m?.onDidChangeContent(onV) ?? null))
    const pA = { getModel: () => model, setValue: (v: string) => model?.setValue(v) }
    const pB = { setModel: (m: M | null) => (valSub?.dispose(), bindM(m), onCh.forEach(call)) }
    const pC = { getValue: (...a: Parameters<M['getValue']>) => model?.getValue(...a) ?? '' }
    const pD = { getOption: (i: monaco.editor.EditorOption) => (i === RO ? readOnly : 0) }
    const updO = (o: { readOnly?: boolean }) => void (o.readOnly != null && (readOnly = o.readOnly))
    const pEd = (ed: EdOp[]) => model?.pushEditOperations([], ed, () => null)
    const execE = (_: string, ed: EdOp[]) => ((h.edits += +countEdits), pEd(ed), true)
    const pE = { updateOptions: updO, executeEdits: execE, pushUndoStop: pushS }
    const pF = { onDidChangeModelContent: subSet(onVal), onDidChangeModel: subSet(onCh) }
    const dispP = () => (valSub?.dispose(), onDisp.forEach(call))
    const addAction = (a: { id?: string; run?: Fn }) => {
      return (a.id && a.run && ps.set(a.id, a.run), { dispose: () => a.id && ps.delete(a.id) })
    }
    const pG = { onDidDispose: subSet(onDisp), dispose: dispP, addAction, deltaDecorations: eA }
    const pane = withProxy(Object.assign({}, ui1, ui2, ui3, pA, pB, pC, pD, pE, pF, pG))
    return (h.acts.set(pane, ps), pane)
  }
  const createDiffEditor = (_d: HTMLElement, opts: { readOnly?: boolean } = {}) => {
    const [orig, mod] = [makeRealPane(true, false), makeRealPane(Boolean(opts.readOnly), true)]
    const [onDisp, dom] = [new Set<Fn>(), div()]
    const setModel = (p: Record<S, M>) => (orig.setModel(p.original), mod.setModel(p.modified))
    const d1 = { getOriginalEditor: () => orig, getModifiedEditor: () => mod, setModel }
    const gMod = () => ({ original: orig.getModel(), modified: mod.getModel() })
    const d2 = { getContainerDomNode: () => dom, getLineChanges: eA, getModel: gMod }
    const disp = () => (orig.dispose(), mod.dispose(), onDisp.forEach(call))
    const d3 = { onDidDispose: subSet(onDisp), dispose: disp, updateOptions: mod.updateOptions }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: delegates all model ops to real Monaco ITextModels.
    return ((h.diff = withProxy({ ...d1, ...d2, ...d3 }) as unknown as DiffEd), h.diff)
  }
  const edApi = { ...monaco.editor, setTheme: vf, createDiffEditor }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: supplies real Monaco models + DiffEditor adapter to @monaco-editor/react.
  loader.config({ monaco: { ...monaco, editor: edApi } as unknown as typeof monaco })
  const seedStore = (af: OpenFile, sent: unknown[]) => {
    const rec = (s: { parse: (v: unknown) => unknown }) => async (req: unknown) => {
      sent.push(s.parse(JSON.parse(JSON.stringify(req))))
      throw new Error('file content has changed')
    }
    const fA = { openFiles: [af], activeFileId: af.id, activeView: 'terminal' as const }
    const cH = { local: { supported: true, supportsIndexProof: true } }
    const r1 = { resolveInlineChatFile: () => new Promise(vf), inlineChatCapabilitiesByHost: cH }
    const r2 = { ensureInlineChatRepoSubscribed: () => vf, activeTabType: 'editor' as const }
    const { InlineChatCreateParams: CP, InlineChatReanchorParams: RP } = rpcParams
    const r3 = { createInlineChat: rec(CP), reanchorInlineChat: rec(RP), activeWorktreeId: L_WT }
    const ws = { repos: [LOCAL_REPO], worktreesByRepo: { 'repo-local': [LOCAL_WT] } }
    useAppStore.setState(Object.assign({}, fA, r1, r2, r3, ws))
    const st = { path: rel, indexOid, added: 1, removed: 1, status: 'modified' as const }
    const entries = (['staged', 'unstaged'] as const).map((a) => ({ ...st, area: a }))
    gSt().setGitStatus(L_WT, { head: HEAD_SHA, conflictOperation: 'unknown', entries })
  }
  const makeHost = (m: M, getSelection: () => monaco.Selection, onAv: (v: boolean) => void) => {
    const h1 = { getModel: () => m, getSelection, addAction: noop, onDidFocusEditorText: noop }
    const h2 = { onDidFocusEditorWidget: noop, getContainerDomNode: div }
    const k = () => ({ set: (n: unknown) => void onAv(Boolean(n)) })
    return { ...h1, ...h2, getScrolledVisiblePosition: pos, createContextKey: k }
  }
  const buildSingleDrawer = (af: OpenFile, ov: Partial<typeof diffResult> = {}) => {
    const [s, diffContent] = [gSt(), { ...diffResult, ...ov, loadedHeadSha: HEAD_SHA }]
    const a = { isSingleDiff: true, isChangesMode: false, isDiffSurface: true, isMarkdown: false }
    const b = { sideBySide: true, viewerDiffLimitState: 'unrestricted' as const, state: s }
    const c = { activeFile: af, gitStatusEntries: s.gitStatusByWorktree[L_WT], diffContent }
    return { ...resolveDrawer({ ...a, ...b, ...c })!, indexOid, viewStateId: af.id }
  }
  const useCombSection = (sec: DiffSection, id: string) => {
    const o1 = { fileId: id, viewStateId: id, visible: true, sideBySide: true }
    const o = { ...o1, isLargeDiffLimited: false }
    const d = useCombSel({ current: null }, null, sec, 'typescript', L_WT, o)!
    return (useSectionDraftSources(d), d)
  }
  type CombDrawer = NonNullable<ReturnType<typeof useCombSel>>
  const combinedMeta = (cd: CombDrawer, area: 'staged' | 'unstaged') => {
    const i1 = { fileId: cd.fileId, section: cd.section, viewTarget: cd.primaryViewTarget }
    const i2 = { combinedSectionArea: area, liveText: cd.liveText, baselineText: cd.baselineText }
    const ic = { ...i1, ...i2, isDirty: cd.sectionDirty, disabled: cd.primaryTargetStale }
    const m1 = { relativePath: cd.filePath, languageId: 'typescript', side: 'modified' as const }
    const m2 = { worktreeId: L_WT, viewStateId: cd.viewStateId, sectionKey: cd.sectionKey }
    return { ...m1, ...m2, effectiveDiffLayout: lay, inlineChat: ic }
  }
  const setWinApi = (value: typeof window.api) =>
    Object.defineProperty(window, 'api', { configurable: true, writable: true, value })
  const runAll = (...fns: Fn[]) => fns.forEach((f) => f())
  const expM = (sha?: string, c?: string) =>
    c !== undefined ? { dirtyBuffer: { kind: 'full', content: c } } : { expectedContentSha256: sha }
  afterEach(() => {
    runAll(cleanup, resetH, () => monaco.editor.getModels().forEach((m) => m.dispose()))
    void (setWinApi(origWindowApi), useAppStore.setState(initial, true))
  })
  it.each(['single:staged', 'single:unstaged', 'combined:staged', 'combined:unstaged'] as const)(
    'preserves UTF-8 BOM across real Monaco %s create, reanchor, line 1, and edits',
    async (mode) => {
      const [isC, id, sent] = [mode.startsWith('combined:'), 'combined', Array<unknown>()]
      const area = mode.endsWith(':staged') ? ('staged' as const) : ('unstaged' as const)
      const af = { id, mode: 'diff' as const, filePath: isC ? '/code/app' : '/code/app/new.ts' }
      const ds = isC ? ('combined-uncommitted' as const) : area
      const activeFile = mF({ ...af, relativePath: isC ? '' : rel, diffSource: ds })
      const entry = (seedStore(activeFile, sent), { area, path: rel, status: 'modified' as const })
      const src = isC ? capSrc(gSt(), activeFile, entry) : null
      const f = { key: `${area}:${rel}`, dirty: false, collapsed: false, loading: false }
      const stamped = stamp(diffResult, src, src)
      const row = { ...entry, ...diffResult, ...f, largeDiffRenderLimit: null, diffResult: stamped }
      const useMkC = (mc: string) => useCombSection({ ...row, modifiedContent: mc }, id)
      const cH = isC ? renderHook(useMkC, { initialProps: bomBody }) : null
      const sD = cH ? null : buildSingleDrawer(activeFile)
      const drawer = () => cH?.result.current ?? sD!
      const md = monaco.editor.createModel(bomBody, 'typescript')
      let [sel, available] = [new Sel(2, 1, 2, 4), false]
      const [gSel, onAv] = [() => sel, (v: boolean) => void (available = v)]
      const sMeta = (d: NonNullable<typeof sD>) => {
        const [oD, mD] = [Boolean(d.originalTargetStale), Boolean(d.primaryTargetStale)]
        const d1 = { relativePath: rel, modelOwnerKey: id, worktreeId: L_WT, viewStateId: id }
        const d2 = { fileRepoHeadSha: HEAD_SHA, baseDisabled: false, effectiveSideBySide: true }
        const d3 = { originalDisabled: oD, modifiedDisabled: mD, baselineText: mD ? null : bomBody }
        const ic = buildDiffMeta({ ...d1, ...d2, ...d3 }).modifiedInlineChat
        const sm = { relativePath: d.filePath, languageId: 'typescript', worktreeId: L_WT }
        const s2 = { side: 'modified' as const, viewStateId: id, effectiveDiffLayout: lay }
        return { ...sm, ...s2, inlineChat: ic }
      }
      const getMeta = () => (cH ? combinedMeta(cH.result.current, area) : sMeta(sD!))
      const bnd = bindIC({ editor: makeHost(md, gSel, onAv), dismissOffer: vf, getMeta })
      const openAt = (sL: number, sC: number, eL: number, eC: number) => {
        let ok = ((sel = new Sel(sL, sC, eL, eC)), bnd.syncAvailability({ exact: true }), false)
        return (act(() => void (ok = bnd.trigger())), [available, ok] as const)
      }
      expect(md.getValue()).toBe('header\nfoo other\n')
      expect(gvb(md)).toBe(bomBody)
      expect(md.getLineContent(1)).toBe('header')
      const useD = () => (useProj({ ...drawer(), enabled: !isC }), useDrawerCtrl(drawer()))
      const ctrl = renderHook(useD).result
      const ra = () => act(async () => ctrl.current.handleReanchorAnchor(UNANCHORED[0]))
      act(() => ctrl.current.setOpen(true))
      const [sp1, sp2] = [[2, 1, 2, 4, 'foo'] as const, [1, 1, 1, 7, 'header'] as const]
      for (const [sL, sC, eL, eC, raw] of [sp1, sp2]) {
        act(() => gSt().closeInlineChatFloatingWindow())
        expect(openAt(sL, sC, eL, eC)).toEqual([true, true])
        const draft = gSt().inlineChatFloatingWindow
        if (draft?.mode !== 'draft') {
          throw new Error('expected draft')
        }
        expect(canSubmit(draft)).toBe(true)
        await act(async () => submitIC(draft, prompt))
        expect((await ra()).outcome).toBe('forbidden')
        const vt = { kind: area === 'staged' ? 'index' : 'working-tree', headSha: HEAD_SHA }
        const range = { startLine: sL, startCol: sC, endLine: eL, endCol: eC }
        const ex = area === 'staged' ? { expectedIndexOid: indexOid } : {}
        const m1 = { expectedContentSha256: bomSha, viewTarget: vt, ...ex }
        const m = { ...m1, range, selectedRawText: raw }
        expect(sent.slice(-2)).toMatchObject([m, m])
      }
      const [prior, edited] = [gSt().inlineChatFloatingWindow, '\uFEFFheader\nfoo edited\n']
      expect((md.applyEdits([{ range: r10, text: 'edited' }]), gvb(md))).toBe(edited)
      expect(openAt(2, 1, 2, 4)).toEqual([false, false])
      expect((await ra()).outcome).toBe('no-selection')
      if (area === 'unstaged' && prior?.mode === 'draft') {
        const mark = () => (gSt().setEditorDraft(id, edited), gSt().markFileDirty(id, true))
        void (cH ? cH.rerender(edited) : act(mark))
        expect(canSubmit(prior)).toBe(false)
        await act(async () => submitIC(prior, prompt))
      }
      expect((bnd.dispose(), sent)).toHaveLength(4)
    }
  )

  it('prevents BOM echo loops in real DiffViewer/DiffSectionItem, keeps combined save/post-save clean, and survives kept remounts', async () => {
    const [emitted, written, sent]: [string[], string[], unknown[]] = [[], [], []]
    const [typ, bomV2, plain] = ['header\nfoo typed\n', '\uFEFFheader\nfoo v2\n', bomBody.slice(1)]
    const [bomOld2, bomOther2] = ['\uFEFFheader\nfoo old2\n', '\uFEFFheader\nfoo other2\n']
    const v2Sha = '40579b22badada49d8b64f909ad28dc1fb15ecd902cb04a086c468793fa4eccf'
    // F1A + R8-F3: Real DiffViewer + real @monaco-editor/react <DiffEditor> + real ITextModel.
    const sf = { id: 'single-f1', mode: 'diff' as const, filePath: '/code/app/new.ts' }
    const singleFile = mF({ ...sf, relativePath: rel, diffSource: 'unstaged' })
    const v1 = { modelKey: 'f1-viewer', modelOwnerKey: 'single-f1', language: 'typescript' }
    const v2 = { filePath: '/code/app/new.ts', relativePath: rel, sideBySide: true, editable: true }
    const v3 = { worktreeId: L_WT, workspaceRootPath: '/code/app', fileRepoHeadSha: HEAD_SHA }
    const vB = (seedStore(singleFile, sent), { ...v1, ...v2, ...v3, inlineChatViewStateId: sf.id })
    let pushCtrl: ((m: string, b?: string, d?: boolean, k?: string) => void) | null = null
    const runOpen = async (
      pane: monaco.editor.IStandaloneCodeEditor,
      sha?: string,
      raw = 'foo',
      dirty?: string
    ) => {
      const openAction = h.acts.get(pane)?.get('orca.inlineChat.open')
      expect((act(() => gSt().closeInlineChatFloatingWindow()), openAction)).toBeTypeOf('function')
      const d = (act(() => openAction!()), gSt().inlineChatFloatingWindow)
      expect(d?.mode === 'draft' && canSubmit(d)).toBe(true)
      await act(async () => (d?.mode === 'draft' ? submitIC(d, prompt) : undefined))
      expect(sent.at(-1)).toMatchObject({ selectedRawText: raw, ...expM(sha, dirty) })
    }
    type CtrlP = { init?: string; b?: string; d?: boolean; mk?: string; oE?: string[] }
    type CtrlProps = CtrlP & { orig?: string; ro?: boolean; noD?: boolean }
    function ControlledDiffViewer(cp: CtrlProps) {
      const { init = bomBody, b = init, d, mk = 'f1-viewer', oE = emitted, orig, ro, noD } = cp
      const [st, set] = useState({ m: init, b, d, k: '' })
      useProj(buildSingleDrawer(singleFile, { modifiedContent: st.b }))
      const setP = (m: string, nb?: string, nd?: boolean, k?: string) =>
        set((p) => ({ m, b: nb ?? p.b, d: nd ?? p.d, k: k ?? p.k }))
      useLayoutEffect(() => void (pushCtrl = setP), [])
      const onC = (m: string) => (oE.push(m), noD || set((p) => ({ ...p, m, d: d != null || p.d })))
      const p1 = { ...vB, modelKey: mk, editable: !ro, originalContent: orig ?? bomOriginal }
      const p2 = { modifiedContent: st.m, inlineChatBaselineText: st.b, onContentChange: onC }
      const p3 = { modifiedContentIsDraft: st.d, modifiedModelKey: st.k || undefined }
      return React.createElement(DiffViewer, { ...p1, ...p2, ...p3 })
    }
    type PaneEd = monaco.editor.IStandaloneCodeEditor
    const withCtrl = async (props: CtrlProps, fn: (ed: PaneEd, mod: M, orig: M) => unknown) => {
      const view = render(React.createElement(ControlledDiffViewer, props))
      await waitFor(() => expect(h.diff?.getModifiedEditor().getModel()).toBeTruthy())
      const [oM, ed] = [h.diff!.getOriginalEditor().getModel()!, h.diff!.getModifiedEditor()]
      const res = (await fn(ed, ed.getModel()!, oM), [oM, ed.getModel()!] as const)
      return (runAll(view.unmount, resetH), res)
    }
    const uEd = (m: M, range: monaco.Range, text: string) =>
      act(() => (m.pushStackElement(), m.pushEditOperations([], [{ range, text }], () => null)))
    await withCtrl({}, async (vModEd, vMod) => {
      act(() => vMod.applyEdits([{ range: new Rng(2, 5, 2, 10), text: 'typed' }]))
      const vA = [emitted, h.edits, vMod.getLineContent(1), vMod.getValue()]
      const vExp = [[typ], 0, 'header', typ, `\uFEFF${typ}`]
      expect([...vA, gvb(vMod)]).toEqual(vExp)
      // R8-F3: controlled BOM reload + Discard Changes must not double BOM or echo onContentChange.
      act(() => pushCtrl!(bomV2, bomV2))
      const r8A = [emitted, vMod.getLineContent(1), vMod.getValue(), gvb(vMod)]
      expect(r8A).toEqual([[typ], 'header', 'header\nfoo v2\n', bomV2])
      await waitFor(() => expect(h.acts.get(vModEd)?.has('orca.inlineChat.open')).toBe(true))
      await runOpen(vModEd, v2Sha, 'foo')
      await ((h.sel = new Sel(1, 1, 1, 7)), runOpen(vModEd, v2Sha, 'header'))
      act(() => ((h.sel = new Sel(2, 1, 2, 4)), pushCtrl!(bomBody, bomBody)))
      const discExp = [[typ], 'header', plain]
      expect([emitted, vMod.getLineContent(1), vMod.getValue()]).toEqual(discExp)
      // Subsequent user edit + Undo back to clean after controlled reload still emits normally.
      void (uEd(vMod, r10, 'again'), act(() => (vMod.pushStackElement(), vMod.undo())))
      expect(emitted.slice(-2)).toEqual(['header\nfoo again\n', plain])
    })
    // R8-F3 non-BOM -> BOM reload and dirty double-BOM edit on mounted editable DiffViewer.
    const [nbEmit, dblEmit, e2c, e2df, e2dk, e2e, e2f]: string[][] = [[], [], [], [], [], [], []]
    const [e2i, e2k, e2kd, e2kr]: string[][] = [[], [], [], []]
    const [dblDisk, dblDraft] = ['\uFEFF\uFEFFheader\nfoo other\n', '\uFEFFheader\nfoo typed\n']
    await withCtrl({ init: plain, mk: 'f3-nb', oE: nbEmit }, async (ed, mod) => {
      act(() => pushCtrl!(bomV2, bomV2))
      const nbAct = [nbEmit, mod.getLineContent(1), mod.getValue()]
      expect(nbAct).toEqual([[], 'header', 'header\nfoo v2\n'])
      await waitFor(() => expect(h.acts.get(ed)?.has('orca.inlineChat.open')).toBe(true))
      await runOpen(ed, v2Sha, 'foo')
    })
    await withCtrl({ init: dblDisk, mk: 'f3-dbl', oE: dblEmit }, async (_ed, dblM) => {
      act(() => dblM.applyEdits([{ range: new Rng(2, 5, 2, 10), text: 'typed' }]))
      const d1 = [dblEmit, h.edits, dblM.getLineContent(1), dblM.getValue()]
      const dExp = [[dblDraft], 0, '\uFEFFheader', dblDraft, `\uFEFF${dblDraft}`]
      expect([...d1, gvb(dblM)]).toEqual(dExp)
    })
    // R9-F2: split-pane (2C), Edit -> Changes first & kept remount (2DFirst/2DKept), and Scenario Z Discard (2E).
    const [sid, sk] = [singleFile.id, 'monaco-diff-modified' as const]
    const setDraftSt = (d?: string) => {
      const f = (s = gSt()) => (d == null ? s.clearEditorDraft(sid) : s.setEditorDraft(sid, d))
      act(() => void (f(), gSt().markFileDirty(sid, d !== undefined)))
    }
    const openR9 = async (ed: PaneEd, sha?: string, dirty?: string) => {
      await waitFor(() => expect(h.acts.get(ed)?.has('orca.inlineChat.open')).toBe(true))
      await runOpen(ed, sha, 'foo', dirty)
    }
    const wt = { kind: 'working-tree' as const, headSha: HEAD_SHA }
    const cB = { isDiffOriginalSide: false, viewTarget: wt, isDirty: true, surfaceKind: sk }
    const compat = (m: M, liveText: string, baselineText: string) =>
      isBufCompat(m.getValue(), { ...cB, liveText, baselineText })
    const c2 = (mk: string, oE: string[], init = dblDisk) => ({ init, d: false, mk, oE })
    await withCtrl(c2('r9-2c', e2c), async (ed, mod) => {
      void (setDraftSt(dblDraft), act(() => pushCtrl!(dblDraft, undefined, true)))
      const a2c = [e2c, mod.getLineContent(1), mod.getValue(), compat(mod, dblDraft, dblDisk)]
      expect(a2c).toEqual([[], '\uFEFFheader', dblDraft, true])
      await openR9(ed, undefined, dblDraft)
    })
    const chk2d = (mk: string, oE: string[]) =>
      withCtrl({ init: dblDraft, b: dblDisk, d: true, mk, oE }, async (ed, mod) => {
        const a2d = [oE, mod.getLineContent(1), mod.getValue()]
        expect(a2d).toEqual([[], '\uFEFFheader', dblDraft])
        await openR9(ed, undefined, dblDraft)
      })
    await chk2d('r9-2df', e2df)
    await (setDraftSt(undefined), withCtrl(c2('r9-2dk', e2dk), vf))
    await (setDraftSt(dblDraft), chk2d('r9-2dk', e2dk).finally(() => setDraftSt(undefined)))
    await withCtrl({ init: plain, d: false, mk: 'r9-2e', oE: e2e }, async (ed, mod) => {
      void (uEd(mod, new Rng(1, 1, 1, 1), '\uFEFF'), setDraftSt(bomBody))
      expect([e2e, mod.getLineContent(1)]).toEqual([[bomBody], '\uFEFFheader'])
      void (setDraftSt(undefined), act(() => pushCtrl!(bomBody, bomBody, false)))
      const e2eExp = [[bomBody], 'header', plain]
      expect([e2e, mod.getLineContent(1), mod.getValue()]).toEqual(e2eExp)
      await openR9(ed, bomSha)
    })
    // R10-F1: modifiedModelKey rotation while mounted & editable (2F save typing & 2I clean Undo).
    const [dblT, dblV2] = ['\uFEFFheader\nfoo typed!\n', '\uFEFF\uFEFFheader\nfoo v2\n']
    await withCtrl(c2('r10-2f', e2f), async (ed, mod) => {
      void (uEd(mod, r10, 'typed!'), setDraftSt(dblT))
      const m = (act(() => pushCtrl!(dblT, dblDraft, true, 'r10-2f-rot')), ed.getModel()!)
      const a2f = [m !== mod, e2f, m.getLineContent(1), m.getValue(), compat(m, dblT, dblDraft)]
      expect(a2f).toEqual([true, [dblT], '\uFEFFheader', dblT, true])
      await openR9(ed, undefined, dblT).finally(() => setDraftSt(undefined))
    })
    await withCtrl(c2('r10-2i', e2i), async (ed, mod) => {
      const m = (act(() => pushCtrl!(dblV2, dblV2, false, 'r10-2i-rot')), ed.getModel()!)
      const a2i = [m !== mod, e2i, m.getLineContent(1), m.getValue(), gvb(m)]
      expect(a2i).toEqual([true, [], '\uFEFFheader', bomV2, dblV2])
      act(() => m.undo())
      expect([e2i, m.getLineContent(1), m.getValue()]).toEqual([[], '\uFEFFheader', bomV2])
    })
    // R11-F1 (2K-A/B/C/D): kept-model clean double-BOM remount, Undo, read-only orig/mod, CRLF.
    type K2 = readonly [CtrlProps, M | null, string[], string, string, ((m: M) => void)?]
    const chk2k = ([p, prev, expE, val, raw, after]: K2) =>
      withCtrl(p, (_, m) => {
        const a2k = [!prev || m === prev, h.edits, p.oE, m.getLineContent(1), m.getValue(), gvb(m)]
        expect(a2k).toEqual([true, 0, expE, val.split(/\r?\n/)[0], val, raw])
        expect((act(() => m.undo()), [p.oE, m.getValue(), gvb(m)])).toEqual([expE, val, raw])
        after?.(m)
      })
    const [p2k, cr2] = [c2('r11-2k', e2k, dblV2), '\uFEFF\uFEFFa\r\nb2\r\n']
    const p2d = c2('r11-2kd', e2kd, plain)
    const [, kM1] = await withCtrl(c2('r11-2k', e2k), vf)
    await chk2k([p2k, kM1, [], bomV2, dblV2, (m) => uEd(m, new Rng(2, 5, 2, 7), 'typed')])
    const post2k = (m: M) => (uEd(m, new Rng(2, 5, 2, 7), 'next'), act(() => (m.undo(), m.undo())))
    await chk2k([p2k, kM1, [dblDraft], bomV2, dblV2, post2k])
    expect(e2k).toEqual([dblDraft, '\uFEFFheader\nfoo next\n', bomV2])
    const [, kD1] = await withCtrl(p2d, vf)
    await chk2k([{ ...p2d, init: dblV2 }, kD1, [], bomV2, dblV2])
    await withCtrl(p2d, (_, m) => uEd(m, new Rng(1, 1, 1, 1), '\uFEFF'))
    await chk2k([{ ...p2d, init: dblDisk }, kD1, [bomBody], bomBody, dblDisk])
    const rC = { init: bomBody, orig: bomOriginal, ro: true, mk: 'r11-2kc' }
    const [kO1, kR1] = await withCtrl(rC, vf)
    await withCtrl({ ...rC, init: dblV2, orig: dblDisk }, (_, m, oM) => {
      const rA = [oM === kO1, m === kR1, oM.getLineContent(1), gvb(oM), m.getLineContent(1)]
      expect([...rA, gvb(m)]).toEqual([true, true, '\uFEFFheader', dblDisk, '\uFEFFheader', dblV2])
    })
    await withCtrl(c2('r11-2kr', e2kr, '\uFEFF\uFEFFa\r\nb1\r\n'), vf)
    await chk2k([c2('r11-2kr', e2kr, cr2), null, [], cr2.slice(1), cr2])
    // R12-F1: 2K-RO (read-only tab kept-model typing) & 2K-EOL (kept LF <-> CRLF clean Undo) for BOMs.
    const toCr = (s: string) => s.replace(/\n/g, '\r\n')
    const [ro1, ro2] = [['r12-ro1', bomBody, typ] as const, ['r12-ro2', dblDisk, dblDraft] as const]
    for (const [mk, init, exp] of [ro1, ro2]) {
      const p = { init, d: false, mk, noD: true, oE: Array<string>() }
      const [, prev] = await withCtrl(p, (_, m) => uEd(m, r10, 'typed'))
      const rE = [true, 0, exp, [exp]]
      await withCtrl(p, (_, m) => expect([m === prev, h.edits, m.getValue(), p.oE]).toEqual(rE))
    }
    const eol2k = [
      ['r12-s1', bomBody, toCr(bomV2), 'header\nfoo v2\n', 'header\nfoo v2\n'],
      ['r12-s2', toCr(bomBody), bomV2, 'header\r\nfoo v2\r\n', 'header\r\nfoo v2\r\n'],
      ['r12-d1', dblDisk, toCr(dblV2), '\uFEFFheader\nfoo v2\n', dblV2],
      ['r12-d2', toCr(dblDisk), dblV2, '\uFEFFheader\r\nfoo v2\r\n', toCr(dblV2)]
    ] as const
    for (const [mk, a, b, val, raw] of eol2k) {
      const [, prev] = await withCtrl(c2(mk, [], a), vf)
      await chk2k([c2(mk, [], b), prev, [], val, raw])
    }
    // R13-F1: rotated diff models adopt incoming EOL & BOM (editable, read-only, dirty CRLF 2F).
    const [v2Lf, v2Cr, crDr] = [bomV2.slice(1), toCr(bomV2.slice(1)), 'header\r\nfoo draft\r\n']
    const r13V = [
      ['r13-lc', plain, v2Cr, '\r\n', v2Cr, v2Cr, 2],
      ['r13-cl', toCr(plain), v2Lf, '\n', v2Lf, v2Lf, 2],
      ['r13-dl', dblDisk, toCr(dblV2), '\r\n', toCr(bomV2), toCr(dblV2), 0],
      ['r13-pb', bomBody, plain, '\n', plain, plain, 0],
      ['r13-rl', bomBody, toCr(bomV2), '\r\n', v2Cr, toCr(bomV2), 1],
      ['r13-rp', bomBody, plain, '\n', plain, plain, 1],
      ['r13-2f', plain, crDr, '\r\n', crDr, crDr, 3]
    ] as const
    for (const [mk, init, nx, eol, val, raw, mode] of r13V) {
      const [oE, isD] = [Array<string>(), mode === 3]
      await withCtrl({ ...c2(mk, oE, init), ro: mode === 1 }, (ed, mod) => {
        const m = (act(() => pushCtrl!(nx, nx, isD, `${mk}r`)), ed.getModel()!)
        const r = (act(() => m.undo()), [m !== mod, m.getEOL(), m.getValue(), gvb(m), oE])
        expect(r).toEqual([true, eol, val, raw, []])
        if (mode > 1) {
          const uOk = () => (uEd(m, r7, 'v3'), act(() => m.undo()), oE.at(-1) === val)
          expect(isD ? compat(m, crDr, toCr(plain)) : uOk()).toBe(true)
        }
      })
    }

    // F3: Remounting real DiffViewer on kept models wipes _buffer._bom via withoutBom; both diff sides still prove BOM baselines.
    const f3O = { originalContent: bomOld2, modifiedContent: bomOther2 }
    const r2 = { ...vB, ...f3O, inlineChatBaselineText: bomOther2 }
    const f3H = renderHook(() => useProj(buildSingleDrawer(singleFile, f3O)))
    const vRemount = render(React.createElement(DiffViewer, r2))
    const gM = () => h.diff?.getModifiedEditor().getModel()
    await waitFor(() => expect(gM()).toBeTruthy())
    const [kOrigEd, kModEd] = [h.diff!.getOriginalEditor(), h.diff!.getModifiedEditor()]
    await waitFor(() => expect(h.acts.get(kModEd)?.has('orca.inlineChat.open')).toBe(true))
    const [kO, kM] = [gvb(kOrigEd.getModel()!), gvb(kModEd.getModel()!)]
    expect([kO, kM]).toEqual(['header\nfoo old2\n', 'header\nfoo other2\n'])
    await runOpen(kOrigEd, '1104cdac894864f96c67b81b78f78a9376f7560b61cbf32ad5f21c334c59f195')
    await runOpen(kModEd, '4f63a014cfbaedf9f4b638c3b7a07179f2bd955f4306a74563e9eb60018f4f97')
    runAll(vRemount.unmount, f3H.unmount, resetH)

    // F1B & F2: Real DiffSectionItem + DiffSectionBody + <DiffEditor> + useCombinedDiffSectionSave + post-save Inline Chat.
    const cf = { id: 'comb-f2', mode: 'diff' as const, filePath: '/code/app', relativePath: '' }
    const combFile = mF({ ...cf, diffSource: 'combined-uncommitted' })
    const wf = async (r: { content: string }) => (written.push(r.content), { ok: true as const })
    setWinApi({ ...origWindowApi, fs: { ...origWindowApi?.fs, writeFile: wf } })
    const entry = { area: 'unstaged' as const, path: rel, status: 'modified' as const }
    const src = (seedStore(combFile, sent), capSrc(gSt(), combFile, entry))
    const op = acquireOp(gSt, combFile, { filePath: '/code/app/new.ts', worktreePath: '/code/app' })
    const sF = { key: `unstaged:${rel}`, dirty: false, collapsed: false, loading: false }
    const sR = { ...entry, ...diffResult, ...sF, largeDiffRenderLimit: null, operation: op }
    const initSec: DiffSection = { ...sR, diffResult: stamp(diffResult, src, src) }
    let [latestSec, runSave]: [DiffSection, (() => Promise<boolean>) | null] = [initSec, null]
    let setCombSec: React.Dispatch<React.SetStateAction<DiffSection[]>> | null = null
    function CombinedHarness(): React.JSX.Element {
      const [sections, setSections] = useState<DiffSection[]>([initSec])
      const sectionsRef = useRef(sections)
      const [, setH] = useState<Record<number, number>>({})
      useLayoutEffect(() => {
        ;[sectionsRef.current, latestSec, setCombSec] = [sections, sections[0], setSections]
      }, [sections])
      const sArgs = { file: combFile, sectionsRef, setSectionHeights: setH, setSections }
      const save = useCombSave(sArgs)
      runSave = () => save.handleSectionSaveRef.current(0)
      const p0 = { section: sections[0], index: 0, isBranchMode: false, sideBySide: true }
      const p1 = { isDark: true, sectionHeight: 200, worktreeId: L_WT, openSectionTitle: 'Open' }
      const p2 = { combinedDiffFileId: combFile.id, viewStateId: combFile.id, toggleSideBySide: vf }
      const p3 = { loadSection: vf, retrySection: vf, toggleSection: vf, openSection: vf }
      const p4 = { workspaceRootPath: '/code/app', setSectionHeights: setH, setSections, ...save }
      return React.createElement(DiffSectionItem, { ...p0, ...p1, ...p2, ...p3, ...p4 })
    }
    const cView = render(React.createElement(CombinedHarness))
    const cMod = (await waitFor(() => expect(gM()).toBeTruthy()), gM()!)
    await (uEd(cMod, r10, 'typed'), waitFor(() => expect(latestSec.dirty).toBe(true)))
    const eA = [h.edits, latestSec.modifiedContent, cMod.getLineContent(1)]
    const eExp = [0, typ, 'header', `\uFEFF${typ}`]
    expect([...eA, gvb(cMod)]).toEqual(eExp)
    const saved = await act(async () => runSave!())
    await waitFor(() => expect(latestSec.dirty).toBe(false))
    const sD = latestSec.diffResult?.kind === 'text' ? latestSec.diffResult.modifiedContent : null
    const sSnap = [saved, written, latestSec.modifiedContent, sD, gvb(cMod)]
    expect(sSnap).toEqual([true, [typ], typ, typ, `\uFEFF${typ}`])
    // Post-save clean Inline Chat succeeds while mounted model still retains stale _buffer._bom in memory.
    const openComb = async (m: M, sha?: string, d?: string, s?: monaco.Selection, raw = 'foo') => {
      const hook = renderHook(() => useCombSection(latestSec, combFile.id))
      let [avail, ok] = [false, false]
      const [gSel, onAv] = [() => s ?? new Sel(2, 1, 2, 4), (v: boolean) => void (avail = v)]
      const getMeta = () => combinedMeta(hook.result.current, 'unstaged')
      const bind = bindIC({ editor: makeHost(m, gSel, onAv), dismissOffer: vf, getMeta })
      act(() => (gSt().closeInlineChatFloatingWindow(), bind.syncAvailability({ exact: true })))
      const dr = (act(() => void (ok = bind.trigger())), gSt().inlineChatFloatingWindow)
      expect([avail, ok, dr?.mode === 'draft' && canSubmit(dr)]).toEqual([true, true, true])
      await act(async () => (dr?.mode === 'draft' ? submitIC(dr, prompt) : undefined))
      expect(sent.at(-1)).toMatchObject({ selectedRawText: raw, ...expM(sha, d) })
      runAll(bind.dispose, hook.unmount)
    }
    await openComb(cMod, 'f047b63315a15ee9ecdb4e6464ea9104d043b890474aed7996545cd1301c9f81')
    // R10-F2: Combined Diff clean single-BOM reval (2J), clean double-BOM Undo, & dirty remount (2H).
    const revalSec = (m: string, gen: number) => {
      const dr = stamp({ ...diffResult, modifiedContent: m }, src, src)
      const p = { modifiedContent: m, dirty: false, contentGeneration: gen, diffResult: dr }
      act(() => setCombSec!((prev) => [{ ...prev[0], ...p }]))
    }
    const mJ = (revalSec(bomV2, 1), await waitFor(() => expect(gM()).not.toBe(cMod)), gM()!)
    const e2j = ['header', 'header\nfoo v2\n', bomV2, false, 0]
    expect([mJ.getLineContent(1), mJ.getValue(), gvb(mJ), latestSec.dirty, h.edits]).toEqual(e2j)
    await openComb(mJ, v2Sha)
    const mD = (revalSec(dblV2, 2), await waitFor(() => expect(gM()).not.toBe(mJ)), gM()!)
    act(() => mD.undo())
    const a2du = [mD.getLineContent(1), mD.getValue(), gvb(mD)]
    expect([...a2du, latestSec.dirty]).toEqual(['\uFEFFheader', bomV2, dblV2, false])
    await (uEd(mD, r7, 'typed'), waitFor(() => expect(latestSec.dirty).toBe(true)))
    const remountSec = async (m: M) => {
      const setC = (collapsed: boolean) => act(() => setCombSec!((p) => [{ ...p[0], collapsed }]))
      await (setC(true), waitFor(() => expect(m.isDisposed()).toBe(true)))
      await (setC(false), waitFor(() => expect(gM() !== m && !gM()?.isDisposed()).toBe(true)))
      return gM()!
    }
    const mH = await remountSec(mD)
    const a2h = [mH !== mD, mH.getLineContent(1), mH.getValue(), latestSec.dirty]
    expect(a2h).toEqual([true, '\uFEFFheader', dblDraft, true])
    await openComb(mH, undefined, dblDraft)
    await openComb(mH, undefined, dblDraft, new Sel(1, 2, 1, 5), 'hea')
    // R13-F1: DiffSectionItem contentGeneration rotation LF <-> CRLF (non-BOM & double-BOM) + Undo + Save.
    const r13S = [
      [v2Cr, 3, '\r\n', v2Cr, v2Cr, 'header\r\nfoo v3\r\n', 0],
      [toCr(dblV2), 4, '\r\n', toCr(bomV2), toCr(dblV2), '\uFEFFheader\r\nfoo v3\r\n', 1],
      [v2Lf, 5, '\n', v2Lf, v2Lf, 'header\nfoo v3\n', 0]
    ] as const
    let pM = mH
    for (const [nx, gen, eol, val, raw, sv, rm] of r13S) {
      const m = (revalSec(nx, gen), await waitFor(() => expect(gM()).not.toBe(pM)), gM()!)
      const s = (act(() => m.undo()), [m.getEOL(), m.getValue(), gvb(m), latestSec.dirty])
      expect(s).toEqual([eol, val, raw, false])
      await (uEd(m, r7, 'v3'), waitFor(() => expect(latestSec.dirty).toBe(true)))
      if (!rm) {
        await (act(() => m.undo()), waitFor(() => expect(latestSec.dirty).toBe(false)))
        uEd(m, r7, 'v3')
      }
      expect([await act(async () => runSave!()), written.at(-1)]).toEqual([true, sv])
      pM = rm ? await remountSec(m) : m
    }
    cView.unmount()
  })
})
