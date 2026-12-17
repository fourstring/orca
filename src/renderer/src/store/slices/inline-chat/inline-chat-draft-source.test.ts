// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import { useAppStore } from '@/store/index'
import { replaceRuntimeEnvironmentRevisions } from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import * as git from '@/runtime/source-control/git/runtime-git-diff-client'
import { usePRDiffInlineChat } from '@/components/editor/diff/sections/diff-section-item-props'
import { useCombinedDiffSectionSelection } from '@/components/editor/diff/sections/use-combined-diff-section-selection'
import {
  captureCombinedSectionSource,
  stampCombinedDiffResult,
  readCombinedSectionSource,
  type DiffContent
} from '@/components/editor/loading/editor-panel-content-types'
import { useEditorPanelDiffContentLoader } from '@/components/editor/loading/useEditorPanelDiffContentLoader'
import { useEditorPanelActiveTabContentLoad } from '@/components/editor/loading/useEditorPanelActiveTabContentLoad'
import { useState } from 'react'
import { resolveCombinedUncommittedSnapshotEntries } from '@/components/editor/combined-diff/resolve-changes/combined-diff-entries'
import { useSectionDraftSources } from '@/components/inline-chat/InlineChatSectionDrawer'
import { useInlineChatFloatingProjection } from '@/components/inline-chat/use-inline-chat-floating-projection'
import { useInlineChatDrawerController } from '@/components/inline-chat/use-inline-chat-drawer-controller'
import { canSubmitInlineChatDraft } from '@/components/inline-chat/inline-chat-submit-selection'
import type { TaskSourceContext } from '../../../../../shared/work-items/task-source-context'
import type { GitStagingArea } from '../../../../../shared/git/status/git-status-types'
import type { WorktreeOperationRouteState } from '@/lib/workspace/ownership/worktree-operation-route'
import { resolveInlineChatMutationHost } from './inline-chat-slice-commit'
import { resolveInlineChatHostIdForFileOwner } from './inline-chat-store-keys'
import { shallow } from 'zustand/shallow'
import { composeWorktreeId } from '../../../../../shared/worktree/id'
import type { OpenFile } from '../editor/types/open-file'
import { createTestStore, seedStore } from '../../testing/app-store-test-fixture'
import { makeTabGroup, makeUnifiedTab } from '../tabs/tab-group.test-fixture'
import { makeWorktree } from '../worktrees/worktree.test-fixture'
import {
  selectScopedEditorDraftsForOpenFile,
  type ScopedEditorDraftsStoreState
} from './inline-chat-draft-source'
import type { InlineChatComposerState, OpenInlineChatDraftInput } from './inline-chat-store-types'

describe('combined diff revision, owner and live source invariants', () => {
  const initial = useAppStore.getState()
  const repoId = 'repo'
  const repoPath = '/repo'
  const worktreeId = composeWorktreeId(repoId, repoPath)
  const headSha = 'a'.repeat(40)
  const baseSha = 'b'.repeat(40)
  const local = makeWorktree({
    id: worktreeId,
    repoId,
    path: repoPath,
    hostId: 'local',
    head: headSha
  })
  const repo = { id: repoId, path: repoPath, displayName: 'repo', addedAt: 0, badgeColor: '#000' }
  const remote = { ...local, hostId: 'runtime:pair' as const, runtimeOwnerEnvironmentId: 'pair' }
  const detected = {
    ...remote,
    ownership: 'external' as const,
    selectedCheckout: false,
    visible: true
  }
  const listing = {
    [repoId]: { repoId, source: 'git' as const, authoritative: true, worktrees: [detected] }
  }
  const file = makeScopedOpenFile({
    id: 'all',
    relativePath: '',
    filePath: repoPath,
    worktreeId,
    mode: 'diff',
    diffSource: 'combined-uncommitted'
  })
  const body = {
    kind: 'text' as const,
    originalContent: 'old',
    modifiedContent: 'new',
    originalIsBinary: false as const,
    modifiedIsBinary: false as const
  }
  const indexOid = 'c'.repeat(40)
  const publish = (oid: string, added = 1) =>
    useAppStore.getState().setGitStatus(worktreeId, {
      head: headSha,
      conflictOperation: 'unknown',
      entries: [
        { path: 'app.ts', area: 'staged', status: 'modified', indexOid: oid, added: 1, removed: 1 },
        { path: 'app.ts', area: 'unstaged', status: 'modified', indexOid: oid, added, removed: 1 }
      ]
    })
  const scope = {
    fileId: file.id,
    viewStateId: file.id,
    visible: true,
    sideBySide: true,
    isLargeDiffLimited: false
  }
  const source = (area: GitStagingArea, path = 'app.ts') => {
    const state = useAppStore.getState()
    const entry = { path, area, status: 'modified' as const }
    const proof = captureCombinedSectionSource(state, state.openFiles[0], entry)
    const result = { ...body, headSha: state.gitStatusHeadByWorktree[worktreeId], indexOid }
    return {
      ...body,
      ...entry,
      key: `${area}:${path}`,
      loading: false,
      collapsed: false,
      dirty: false,
      largeDiffRenderLimit: null,
      diffResult: stampCombinedDiffResult(result, proof, proof)
    }
  }
  const useRow = (row: ReturnType<typeof source>) =>
    useCombinedDiffSectionSelection({ current: null }, null, row, 'typescript', worktreeId, scope)!
  beforeEach(() => {
    useAppStore.setState({
      repos: [repo],
      openFiles: [file],
      activeFileId: file.id,
      activeTabType: 'editor',
      activeView: 'terminal',
      activeWorktreeId: worktreeId,
      worktreesByRepo: { [repoId]: [local] },
      inlineChatCapabilitiesByHost: { local: { supported: true } },
      resolveInlineChatFile: () => new Promise(() => {}),
      ensureInlineChatRepoSubscribed: () => () => {}
    })
    publish(indexOid)
  })
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    replaceRuntimeEnvironmentRevisions([])
    useAppStore.setState(initial, true)
  })

  it('rejects ambiguous PR twins before any Git request and fences paired results by registration', async () => {
    const calls: string[] = []
    vi.spyOn(git, 'getRuntimeGitCommitCompare').mockImplementation(
      async ({ target }, commitOid) => {
        calls.push(target.kind)
        return {
          entries: [],
          summary: {
            status: 'ready',
            commitOid,
            parentOid: null,
            compareRef: 'head',
            baseRef: 'base',
            changedFiles: 1
          }
        }
      }
    )
    const pr = { repoId, repoPath, headSha, baseSha }
    const context = (hostId: TaskSourceContext['hostId']): TaskSourceContext => ({
      kind: 'task-source',
      provider: 'github',
      hostId,
      repoId,
      projectId: 'p'
    })
    replaceRuntimeEnvironmentRevisions([{ id: 'pair', createdAt: 1 }])
    useAppStore.setState({
      repos: [repo, { ...repo, executionHostId: 'runtime:pair' }],
      worktreesByRepo: { [repoId]: [local, remote] }
    })
    const hook = renderHook((sourceContext?: TaskSourceContext) =>
      usePRDiffInlineChat({ ...pr, sourceContext }, () => {})
    )
    expect(hook.result.current).toBeNull()
    expect(calls).toEqual([])
    await act(async () => hook.rerender(context('local')))
    expect(hook.result.current?.runtimeEnvironmentId).toBeNull()
    await act(async () => hook.rerender(context('runtime:pair')))
    expect(hook.result.current?.runtimeEnvironmentId).toBe('pair')
    expect(calls).toEqual(['local', 'local', 'environment', 'environment'])
    act(() => replaceRuntimeEnvironmentRevisions([]))
    expect(hook.result.current).toBeNull()
    act(() =>
      useAppStore.setState({
        worktreesByRepo: { [repoId]: [local] },
        detectedWorktreesByRepo: listing
      })
    )
    hook.rerender(undefined)
    expect(hook.result.current).toBeNull()
    expect(calls).toHaveLength(4)
  })

  it('pins retained staged originals and refuses new mutable identity after HEAD drift or a racing load', () => {
    const row = source('staged')
    const before = captureCombinedSectionSource(useAppStore.getState(), file, row)
    const late = stampCombinedDiffResult({ ...body, headSha: baseSha, indexOid }, before, before)
    const delayed = { ...row, diffResult: late }
    expect(readCombinedSectionSource(delayed, before)?.original).toEqual({
      kind: 'commit',
      commitSha: baseSha
    })
    const unproved = stampCombinedDiffResult(body, before, before)
    expect(readCombinedSectionSource({ ...row, diffResult: unproved }, before)?.original).toBeNull()
    const hook = renderHook(() => useRow(row))
    expect(hook.result.current.primaryTargetStale).toBe(false)
    act(() => useAppStore.setState({ gitStatusHeadByWorktree: { [worktreeId]: baseSha } }))
    expect(resolveCombinedUncommittedSnapshotEntries([row], [], [row])).toHaveLength(1)
    expect(hook.result.current).toMatchObject({
      originalViewTarget: { kind: 'commit', commitSha: headSha },
      primaryTargetStale: true,
      primaryViewTarget: { kind: 'index', headSha }
    })
    const after = captureCombinedSectionSource(useAppStore.getState(), file, row)
    expect(readCombinedSectionSource(delayed, after)).toMatchObject({
      loadedHeadSha: baseSha,
      stale: false
    })
    const raced = stampCombinedDiffResult(body, before, after)
    expect(readCombinedSectionSource({ ...row, diffResult: raced }, after)).toBeNull()
    expect(
      readCombinedSectionSource({ ...row, dirty: true, modifiedContent: 'draft' }, after)?.stale
    ).toBe(true)
    expect(readCombinedSectionSource(source('staged'), after)?.stale).toBe(false)
  })

  it.each(['unstaged', 'untracked'] as const)(
    'projects clean → edited → undo, retaining exact untracked area under %s',
    (combinedAreaFilter) => {
      useAppStore.setState({ openFiles: [{ ...file, combinedAreaFilter }] })
      const row = source('untracked')
      const neighbor = source('untracked', 'other.ts')
      const mount = renderHook(
        (current) => {
          const drawer = useRow(current)
          useSectionDraftSources(drawer)
          useSectionDraftSources(useRow(neighbor))
          return drawer
        },
        { initialProps: row }
      )
      const drawer = mount.result.current
      expect(drawer.primaryViewTarget).toEqual({ kind: 'working-tree', headSha })
      act(() =>
        useAppStore.getState().openInlineChatDraft(
          {
            ...drawer,
            surfaceKind: 'monaco-diff-modified',
            fileId: file.id,
            viewTarget: drawer.primaryViewTarget,
            selectedRawText: 'new',
            range: { startLine: 1, endLine: 1, startCol: 1, endCol: 4 }
          },
          file.id
        )
      )
      const draft = useAppStore.getState().inlineChatFloatingWindow
      if (draft?.mode !== 'draft') {
        throw new Error('missing draft')
      }
      const projection = renderHook(() => useInlineChatFloatingProjection(draft))
      expect(draft.section?.area).toBe('untracked')
      expect(canSubmitInlineChatDraft(draft)).toBe(true)
      mount.rerender({ ...row, dirty: true, modifiedContent: 'edited' })
      expect(canSubmitInlineChatDraft(draft)).toBe(false)
      expect(projection.result.current).toMatchObject({ dirty: true, needsSelection: true })
      mount.rerender(row)
      expect(canSubmitInlineChatDraft(draft)).toBe(true)
      expect(projection.result.current).toMatchObject({ dirty: false, needsSelection: false })
      mount.rerender(source('untracked'))
      expect(canSubmitInlineChatDraft(draft)).toBe(false)
    }
  )

  it.each(['staged', 'unstaged'] as const)(
    'limits only the actual %s index owner, including hidden and parked drafts',
    (area) => {
      const own = source(area)
      const other = source(area === 'staged' ? 'unstaged' : 'staged')
      const hook = renderHook(() => {
        const target = useRow(own)
        useSectionDraftSources(target)
        return [target, useRow(other)]
      })
      const [drawer, neighbor] = hook.result.current
      const limit = (target: typeof drawer) =>
        renderHook(() => useInlineChatDrawerController({ ...target, isLargeDiffLimited: true }))
      const original = area === 'unstaged'
      const input: OpenInlineChatDraftInput = {
        hostId: 'local',
        worktreeId,
        worktree: drawer.worktree,
        fileId: file.id,
        filePath: own.path,
        section: drawer.section,
        viewTarget: { kind: 'index', headSha },
        isDiffOriginalSide: original,
        surfaceKind: original ? 'monaco-diff-original' : 'monaco-diff-modified',
        range: { startLine: 1, startCol: 1, endLine: 1, endCol: 4 },
        selectedRawText: original ? 'old' : 'new',
        composer: { text: 'keep', paths: [], agent: 'codex', permission: 'ask' }
      }
      const store = useAppStore.getState()
      act(() => store.openInlineChatDraft(input, file.id))
      const draft = useAppStore.getState().inlineChatFloatingWindow
      expect(draft?.mode).toBe('draft')
      if (draft?.mode !== 'draft') {
        throw new Error('missing index draft')
      }
      expect(canSubmitInlineChatDraft(draft)).toBe(true)
      const limited = limit(neighbor)
      if (!original) {
        act(() => publish(indexOid, 121000))
        expect(hook.result.current[0].primaryTargetStale).toBe(false)
        expect(canSubmitInlineChatDraft(draft)).toBe(true)
      }
      expect(useAppStore.getState().inlineChatFloatingWindow).toBe(draft)
      act(() => store.hideInlineChatFloatingWindowForFile(file.id))
      expect(useAppStore.getState().inlineChatHiddenByFileId[file.id]).toMatchObject({
        composer: { text: 'keep' }
      })
      act(() => store.restoreInlineChatFloatingWindowForFile(file.id))
      act(() => publish(indexOid))
      act(() => {
        publish('e'.repeat(40))
        expect(canSubmitInlineChatDraft(draft)).toBe(false)
      })
      expect(canSubmitInlineChatDraft(draft)).toBe(false)
      if (original) {
        expect(hook.result.current[0].originalViewTarget).toBeUndefined()
      } else {
        expect(hook.result.current[0].primaryTargetStale).toBe(true)
      }
      act(() => publish(indexOid))
      limited.unmount()
      act(() =>
        store.openInlineChatFloatingWindow({
          hostId: 'local',
          worktreeId,
          worktree: neighbor.worktree,
          fileId: file.id,
          filePath: own.path,
          section: neighbor.section,
          viewTarget: neighbor.primaryViewTarget,
          surfaceKind: 'monaco-diff-modified',
          sessionId: 's',
          threadId: 't',
          anchorId: 'a'
        })
      )
      const neighborLimit = limit(neighbor)
      expect(useAppStore.getState().inlineChatFloatingWindow).toMatchObject({
        historyOnly: true,
        parkedDraft: { composer: { text: 'keep' } }
      })
      neighborLimit.unmount()
      const ownLimit = limit({ ...drawer, primaryViewTarget: { kind: 'index', headSha: baseSha } })
      expect(useAppStore.getState().inlineChatFloatingWindow).toMatchObject({
        parkedDraft: undefined
      })
      ownLimit.unmount()
      act(() => store.closeInlineChatFloatingWindow())
      act(() => store.openInlineChatDraft(input, file.id))
      limit(drawer)
      expect(useAppStore.getState().inlineChatFloatingWindow).toBeNull()
    }
  )

  it('reconciles pending and cached Changes reads when only the detected twin changes', async () => {
    const edit = makeScopedOpenFile({
      id: 'edit',
      relativePath: 'new.ts',
      worktreeId,
      runtimeEnvironmentId: null
    })
    const rename = { path: 'new.ts', area: 'staged', status: 'renamed', oldPath: 'old.ts' } as const
    const status = [rename]
    const twin = (show: boolean) =>
      useAppStore.setState({ detectedWorktreesByRepo: show ? listing : {} })
    useAppStore.setState({
      openFiles: [edit],
      activeFileId: edit.id,
      activeWorkspaceExecutionHostId: 'local',
      gitStatusByWorktree: { [worktreeId]: status }
    })
    twin(true)
    const obsolete = Promise.withResolvers<typeof body>()
    const calls: (string | undefined)[] = []
    vi.spyOn(git, 'getRuntimeGitDiff').mockImplementation(async (_, args) => {
      calls.push(args.oldPath)
      return calls.length === 1 ? obsolete.promise : body
    })
    const refs = {
      diffReadGenerationCounterRef: { current: 0 },
      diffReadGenerationRef: { current: {} },
      outstandingDiffReadsRef: { current: {} }
    }
    const hook = renderHook(() => {
      const [diffContents, setDiffContents] = useState<Record<string, DiffContent>>({})
      const loadDiffContent = useEditorPanelDiffContentLoader({ ...refs, setDiffContents })
      useEditorPanelActiveTabContentLoad({
        ...refs,
        loadDiffContent,
        diffContents,
        activeFile: edit,
        selectedConflictReviewFile: null,
        isVisible: true,
        isChangesMode: true,
        gitStatusEntries: status,
        fileContents: {},
        fileReadGenerationRef: { current: {} },
        outstandingFileReadsRef: { current: {} },
        loadFileContent: async () => {}
      })
      return diffContents.edit
    })
    await act(async () => twin(false))
    expect(calls).toEqual([undefined, 'old.ts'])
    expect(hook.result.current).toMatchObject({ loadedOldPath: 'old.ts' })
    expect(hook.result.current?.loadedHeadSha).toBeNull()
    await act(async () => obsolete.resolve(body))
    await act(async () => twin(true))
    expect(hook.result.current?.loadedOldPath).toBeNull()
    await act(async () => twin(false))
    expect(calls).toEqual([undefined, 'old.ts', undefined, 'old.ts'])
  })

  it('replaces a cold read once when rename authority arrives and ignores an older generation', async () => {
    const edit = {
      ...file,
      mode: 'edit' as const,
      diffSource: undefined,
      relativePath: 'new.ts',
      filePath: '/repo/new.ts'
    }
    useAppStore.setState({ openFiles: [edit] })
    const pending = Promise.withResolvers<typeof body>()
    const stale = Promise.withResolvers<typeof body>()
    const calls: (string | undefined)[] = []
    vi.spyOn(git, 'getRuntimeGitDiff').mockImplementation(async (_context, args) => {
      calls.push(args.oldPath)
      if (calls.length === 1) {
        return pending.promise
      }
      if (calls.length === 3) {
        return stale.promise
      }
      return { ...body, originalContent: args.oldPath ?? '' }
    })
    const rename = (oldPath: string) =>
      useAppStore.setState({
        gitStatusByWorktree: {
          [worktreeId]: [{ path: 'new.ts', area: 'staged', status: 'renamed', oldPath }]
        }
      })
    let contents: Record<string, DiffContent> = {}
    const { result } = renderHook(() =>
      useEditorPanelDiffContentLoader({
        diffReadGenerationCounterRef: { current: 0 },
        diffReadGenerationRef: { current: {} },
        outstandingDiffReadsRef: { current: {} },
        setDiffContents: (next) => {
          contents = typeof next === 'function' ? next(contents) : next
        }
      })
    )
    const first = result.current(edit)
    rename('old.ts')
    pending.resolve(body)
    await first
    expect(calls).toEqual([undefined, 'old.ts'])
    expect(contents[edit.id]).toMatchObject({ originalContent: 'old.ts', loadedOldPath: 'old.ts' })
    const obsolete = result.current(edit, { force: true })
    rename('older.ts')
    await result.current(edit, { force: true })
    stale.resolve(body)
    await obsolete
    expect(calls).toHaveLength(4)
    expect(contents[edit.id]).toMatchObject({
      originalContent: 'older.ts',
      loadedOldPath: 'older.ts'
    })
  })
})

describe('inline-chat host routing security boundary', () => {
  it('refuses direct-SSH and nested-SSH worktrees instead of collapsing to local or paired daemon', () => {
    const directSshWorktreeId = composeWorktreeId('repo-direct-ssh', '/srv/app')
    const nestedSshWorktreeId = composeWorktreeId('repo-nested-ssh', '/srv/nested')
    const nestedRepoSshWorktreeId = composeWorktreeId('repo-nested-repo', '/srv/nested-repo')
    const state: WorktreeOperationRouteState = {
      repos: [
        {
          id: 'repo-direct-ssh',
          path: '/srv/app',
          connectionId: 'prod-box',
          executionHostId: 'ssh:prod-box'
        },
        {
          id: 'repo-nested-ssh',
          path: '/srv/nested',
          executionHostId: 'runtime:env-1'
        },
        {
          id: 'repo-nested-repo',
          path: '/srv/nested-repo',
          connectionId: 'inner-box',
          executionHostId: 'runtime:env-1'
        }
      ],
      worktreesByRepo: {
        'repo-direct-ssh': [
          { id: directSshWorktreeId, repoId: 'repo-direct-ssh', hostId: 'ssh:prod-box' }
        ],
        'repo-nested-ssh': [
          {
            id: nestedSshWorktreeId,
            repoId: 'repo-nested-ssh',
            hostId: 'ssh:inner-box',
            runtimeOwnerEnvironmentId: 'env-1'
          }
        ],
        'repo-nested-repo': [
          {
            id: nestedRepoSshWorktreeId,
            repoId: 'repo-nested-repo',
            hostId: 'local',
            runtimeOwnerEnvironmentId: 'env-1'
          }
        ]
      }
    }

    expect(resolveInlineChatHostIdForFileOwner(state, directSshWorktreeId)).toBeNull()
    expect(resolveInlineChatHostIdForFileOwner(state, directSshWorktreeId, null)).toBeNull()
    expect(resolveInlineChatHostIdForFileOwner(state, nestedSshWorktreeId)).toBeNull()
    expect(resolveInlineChatHostIdForFileOwner(state, nestedSshWorktreeId, 'env-1')).toBeNull()
    expect(resolveInlineChatHostIdForFileOwner(state, nestedRepoSshWorktreeId)).toBeNull()
    expect(resolveInlineChatHostIdForFileOwner(state, nestedRepoSshWorktreeId, 'env-1')).toBeNull()
  })

  it('refuses unresolved-owner sentinels and ambiguous twin worktrees', () => {
    const twinWorktreeId = composeWorktreeId('repo-twin', '/code/twin')
    const state: WorktreeOperationRouteState = {
      repos: [
        { id: 'repo-twin', path: '/code/twin', executionHostId: 'local' },
        { id: 'repo-twin', path: '/code/twin', executionHostId: 'runtime:env-1' }
      ],
      worktreesByRepo: {
        'repo-twin': [
          { id: twinWorktreeId, repoId: 'repo-twin', hostId: 'local' },
          {
            id: twinWorktreeId,
            repoId: 'repo-twin',
            hostId: 'local',
            runtimeOwnerEnvironmentId: 'env-1'
          }
        ]
      }
    }

    expect(resolveInlineChatHostIdForFileOwner(state, twinWorktreeId)).toBeNull()
    expect(
      resolveInlineChatHostIdForFileOwner(state, twinWorktreeId, 'unresolved-owner')
    ).toBeNull()
    expect(resolveInlineChatHostIdForFileOwner(state, twinWorktreeId, '   ')).toBeNull()
  })

  it('routes local, managed WSL daemon, and paired remote orcad worktrees to canonical host IDs', () => {
    const localWorktreeId = composeWorktreeId('repo-local', 'C:\\code\\app')
    const wslWorktreeId = composeWorktreeId('repo-wsl', '/home/dev/app')
    const remoteWorktreeId = composeWorktreeId('repo-remote', '/home/orca/app')
    const state: WorktreeOperationRouteState = {
      repos: [
        { id: 'repo-local', path: 'C:\\code\\app', executionHostId: 'local' },
        { id: 'repo-wsl', path: '/home/dev/app', executionHostId: 'runtime:wsl%3AUbuntu' },
        { id: 'repo-remote', path: '/home/orca/app', executionHostId: 'runtime:env-1' }
      ],
      worktreesByRepo: {
        'repo-local': [{ id: localWorktreeId, repoId: 'repo-local', hostId: 'local' }],
        'repo-wsl': [
          {
            id: wslWorktreeId,
            repoId: 'repo-wsl',
            hostId: 'local',
            runtimeOwnerEnvironmentId: 'wsl:Ubuntu'
          }
        ],
        'repo-remote': [
          {
            id: remoteWorktreeId,
            repoId: 'repo-remote',
            hostId: 'local',
            runtimeOwnerEnvironmentId: 'env-1'
          }
        ]
      }
    }

    expect(resolveInlineChatHostIdForFileOwner(state, localWorktreeId)).toBe('local')
    expect(resolveInlineChatHostIdForFileOwner(state, localWorktreeId, null)).toBe('local')
    expect(resolveInlineChatHostIdForFileOwner(state, wslWorktreeId)).toBe('runtime:wsl%3AUbuntu')
    expect(resolveInlineChatHostIdForFileOwner(state, wslWorktreeId, 'wsl:Ubuntu')).toBe(
      'runtime:wsl%3AUbuntu'
    )
    expect(resolveInlineChatHostIdForFileOwner(state, remoteWorktreeId)).toBe('runtime:env-1')
    expect(resolveInlineChatHostIdForFileOwner(state, remoteWorktreeId, 'env-1')).toBe(
      'runtime:env-1'
    )
  })

  it('requires explicit routable host or null in mutation host resolution', () => {
    expect(resolveInlineChatMutationHost(null)).toBe('local')
    expect(resolveInlineChatMutationHost('local')).toBe('local')
    expect(resolveInlineChatMutationHost('runtime:wsl:Ubuntu')).toBe('runtime:wsl%3AUbuntu')
    expect(resolveInlineChatMutationHost('runtime:env-1')).toBe('runtime:env-1')
    expect(() => resolveInlineChatMutationHost('ssh:prod-box')).toThrow(/unavailable/i)
    expect(() => resolveInlineChatMutationHost('runtime:unresolved-owner')).toThrow(/unavailable/i)
  })
})

it('keeps a visible or hidden retry bound to its own selection across two views of one file', () => {
  const store = createTestStore()
  const { getState, setState } = store
  const worktreeId = composeWorktreeId('repo1', '/repo1')
  const worktree = makeWorktree({
    id: worktreeId,
    repoId: 'repo1',
    path: '/repo1',
    hostId: 'local'
  })
  const tabs = ['one', 'two'].map((id) =>
    makeUnifiedTab({
      id,
      worktreeId,
      groupId: `group-${id}`,
      entityId: 'file',
      contentType: 'editor'
    })
  )
  seedStore(store, {
    activeView: 'terminal',
    activeWorktreeId: worktreeId,
    worktreesByRepo: { repo1: [worktree] },
    activeGroupIdByWorktree: { [worktreeId]: 'group-one' },
    unifiedTabsByWorktree: { [worktreeId]: tabs },
    groupsByWorktree: {
      [worktreeId]: tabs.map(({ id, groupId }) =>
        makeTabGroup({ id: groupId, worktreeId, activeTabId: id, tabOrder: [id] })
      )
    }
  })
  const selection: OpenInlineChatDraftInput = {
    hostId: 'local',
    worktree: worktreeId,
    worktreeId,
    fileId: 'file',
    filePath: 'doc.md',
    surfaceKind: 'monaco-file',
    viewTarget: { kind: 'working-tree', headSha: null },
    selectedRawText: 'cached',
    range: { startLine: 1, startCol: 1, endLine: 1, endCol: 7 }
  }
  const composer: InlineChatComposerState = {
    text: 'why [Image #1]',
    paths: ['a.png', 'notes.md'],
    agent: 'codex',
    permission: 'ask',
    attempt: { clientOperationId: 'create', clientMessageId: 'message', pending: false }
  }
  const second = {
    ...selection,
    draftId: 'second',
    selectedRawText: 'document',
    range: { startLine: 1, startCol: 8, endLine: 1, endCol: 16 }
  }
  getState().openInlineChatDraft({ ...selection, draftId: 'first', composer }, 'one')
  const first = getState().inlineChatFloatingWindow
  expect(first?.rememberedOwner?.editorTabId).toBe('one')
  getState().openInlineChatDraft(second, 'two')
  expect(getState().inlineChatFloatingWindow).toBe(first)
  setState({ activeGroupIdByWorktree: { [worktreeId]: 'group-two' } })
  getState().openInlineChatDraft(second, 'two')
  expect(getState().inlineChatFloatingWindow).toBe(first)
  getState().hideInlineChatFloatingWindowForFile('file')
  const hidden = getState().inlineChatHiddenByFileId.file
  getState().openInlineChatDraft(second, 'two')
  expect(getState().inlineChatHiddenByFileId.file).toBe(hidden)
  expect(getState().inlineChatFloatingWindow).toBeNull()
  setState({ activeGroupIdByWorktree: { [worktreeId]: 'group-one' } })
  getState().restoreInlineChatFloatingWindowForFile('file')
  expect(getState().inlineChatFloatingWindow).toMatchObject({
    draftId: 'first',
    composerId: first?.composerId,
    composer,
    selectedRawText: 'cached',
    range: selection.range,
    rememberedOwner: { editorTabId: 'one' }
  })
})

function makeScopedOpenFile(
  overrides: Partial<OpenFile> & Pick<OpenFile, 'id' | 'relativePath'>
): OpenFile {
  return {
    filePath: `/repo/${overrides.relativePath}`,
    worktreeId: 'repo-1::/repo',
    language: 'markdown',
    isDirty: false,
    mode: 'edit',
    ...overrides
  }
}

function makeScopedDraftState(
  partial: Partial<ScopedEditorDraftsStoreState> = {}
): ScopedEditorDraftsStoreState {
  return {
    repos: [{ id: 'repo-1', path: '/repo', executionHostId: 'local' }],
    worktreesByRepo: {},
    openFiles: [],
    editorDrafts: {},
    ...partial
  }
}

it('selectScopedEditorDraftsForOpenFile preserves shallow identity on unrelated edits and tracks verified Markdown sources and split siblings', () => {
  const activeFile = makeScopedOpenFile({
    id: 'file-a',
    relativePath: 'src/a.ts',
    language: 'typescript'
  })
  const fileB = makeScopedOpenFile({
    id: 'file-b',
    relativePath: 'src/b.ts',
    language: 'typescript'
  })
  const before = selectScopedEditorDraftsForOpenFile(
    makeScopedDraftState({
      openFiles: [activeFile, fileB],
      editorDrafts: { 'file-a': 'const a = 1', 'file-b': 'const b = 1' }
    }),
    activeFile
  )
  const after = selectScopedEditorDraftsForOpenFile(
    makeScopedDraftState({
      openFiles: [activeFile, fileB],
      editorDrafts: { 'file-a': 'const a = 1', 'file-b': 'const b = 2' }
    }),
    activeFile
  )
  expect(before).toEqual({ 'file-a': 'const a = 1' })
  expect(shallow(before, after)).toBe(true)

  const emptyBefore = selectScopedEditorDraftsForOpenFile(
    makeScopedDraftState({ openFiles: [activeFile, fileB], editorDrafts: { 'file-b': 'v1' } }),
    activeFile
  )
  const emptyAfter = selectScopedEditorDraftsForOpenFile(
    makeScopedDraftState({ openFiles: [activeFile, fileB], editorDrafts: { 'file-b': 'v2' } }),
    activeFile
  )
  expect(emptyBefore).toBe(emptyAfter)

  const previewLinked = makeScopedOpenFile({
    id: 'preview-linked',
    relativePath: 'docs/guide.md',
    mode: 'markdown-preview',
    markdownPreviewSourceFileId: 'edit-linked'
  })
  const editLinked = makeScopedOpenFile({ id: 'edit-linked', relativePath: 'docs/guide.md' })
  const editLinkedSibling = makeScopedOpenFile({
    id: 'edit-linked-split',
    relativePath: 'docs/guide.md'
  })
  const linkedState = makeScopedDraftState({
    openFiles: [previewLinked, editLinked, editLinkedSibling, fileB],
    editorBufferIdOf: { 'edit-linked': 'buf-1', 'edit-linked-split': 'buf-1' },
    editorBufferViews: { 'buf-1': ['edit-linked', 'edit-linked-split'] },
    editorDrafts: { 'edit-linked': '# v1', 'edit-linked-split': '# v1-split', 'file-b': 'ignored' }
  })
  const linkedBefore = selectScopedEditorDraftsForOpenFile(linkedState, previewLinked)
  expect(linkedBefore).toEqual({ 'edit-linked': '# v1', 'edit-linked-split': '# v1-split' })
  const linkedAfter = selectScopedEditorDraftsForOpenFile(
    {
      ...linkedState,
      editorDrafts: { ...linkedState.editorDrafts, 'edit-linked-split': '# v2-split' }
    },
    previewLinked
  )
  expect(shallow(linkedBefore, linkedAfter)).toBe(false)

  const previewPathMatched = makeScopedOpenFile({
    id: 'preview-path',
    relativePath: 'README.md',
    mode: 'markdown-preview',
    runtimeEnvironmentId: 'local'
  })
  const sameHostEdit = makeScopedOpenFile({
    id: 'readme-edit-local',
    relativePath: 'README.md',
    runtimeEnvironmentId: 'local'
  })
  const wrongHostEdit = makeScopedOpenFile({
    id: 'readme-edit-remote',
    relativePath: 'README.md',
    runtimeEnvironmentId: 'ssh:remote'
  })
  expect(
    selectScopedEditorDraftsForOpenFile(
      makeScopedDraftState({
        openFiles: [previewPathMatched, sameHostEdit, wrongHostEdit],
        editorDrafts: { 'readme-edit-local': '# local', 'readme-edit-remote': '# remote' }
      }),
      previewPathMatched
    )
  ).toEqual({ 'readme-edit-local': '# local' })
})
