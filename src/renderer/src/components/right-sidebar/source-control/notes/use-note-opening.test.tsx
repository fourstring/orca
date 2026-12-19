// @vitest-environment happy-dom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAppStore } from '@/store'
import { makeTabGroup, makeUnifiedTab } from '@/store/slices/tabs/tab-group.test-fixture'
import type { DiffComment } from '../../../../../../shared/file-review/diff-comment-types'
import { useSourceControlNoteOpening } from './use-note-opening'

function makeCodeComment(overrides?: Partial<DiffComment>): DiffComment {
  return {
    id: 'comment-1',
    worktreeId: 'wt-1',
    filePath: 'src/app.ts',
    side: 'modified',
    lineNumber: 42,
    body: 'Check edge case',
    createdAt: 1,
    ...overrides
  }
}

describe('useSourceControlNoteOpening stale async reveal guard (#16)', () => {
  const initial = useAppStore.getState()
  let rafQueue: { id: number; cb: FrameRequestCallback }[] = []
  let nextRafId = 1

  const flushNextFrame = (): void => {
    const batch = rafQueue
    rafQueue = []
    for (const item of batch) {
      item.cb(16)
    }
  }

  beforeEach(() => {
    rafQueue = []
    nextRafId = 1
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = nextRafId++
      rafQueue.push({ id, cb })
      return id
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      rafQueue = rafQueue.filter((item) => item.id !== id)
    })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    useAppStore.setState(initial, true)
  })

  it('passes requireSelectionForResult and never overwrites a newer reveal when async openFile resolves stale or selection changes mid-frame', async () => {
    let resolveOpenFile!: (fileId: string | undefined) => void
    const openFile = vi.fn(
      () =>
        new Promise<string | undefined>((resolve) => {
          resolveOpenFile = resolve
        })
    )
    const setPendingEditorReveal = vi.fn((reveal) => {
      useAppStore.setState({ pendingEditorReveal: reveal })
    })
    const setScrollToDiffCommentId = vi.fn((id) => {
      useAppStore.setState({ scrollToDiffCommentId: id })
    })

    const tabA = makeUnifiedTab({
      id: 'tab-a',
      entityId: 'file-a',
      worktreeId: 'wt-1',
      groupId: 'grp-1',
      contentType: 'editor',
      executionHostId: 'local'
    })
    const tabB = makeUnifiedTab({
      id: 'tab-b',
      entityId: 'file-b',
      worktreeId: 'wt-1',
      groupId: 'grp-1',
      contentType: 'editor',
      executionHostId: 'local'
    })
    useAppStore.setState({
      ...initial,
      activeView: 'terminal',
      activeWorktreeId: 'wt-1',
      activeWorkspaceKey: 'worktree:wt-1',
      activeWorkspaceExecutionHostId: 'local',
      groupsByWorktree: {
        'wt-1': [makeTabGroup({ id: 'grp-1', worktreeId: 'wt-1', activeTabId: 'tab-a' })]
      },
      activeGroupIdByWorktree: { 'wt-1': 'grp-1' },
      unifiedTabsByWorktree: { 'wt-1': [tabA, tabB] },
      pendingEditorReveal: null,
      scrollToDiffCommentId: null,
      openFile,
      setPendingEditorReveal,
      setScrollToDiffCommentId,
      setEditorViewMode: vi.fn(),
      setMarkdownViewMode: vi.fn()
    })

    const { result } = renderHook(() =>
      useSourceControlNoteOpening({
        activeWorktreeId: 'wt-1',
        worktreePath: '/repo',
        entries: [],
        branchEntries: [],
        branchSummary: null,
        handleOpenDiff: vi.fn(),
        openCommittedDiff: vi.fn(),
        sourceControlRef: { current: document.createElement('div') }
      })
    )

    // 1. Trigger async code-note open -> must request requireSelectionForResult: true.
    act(() => {
      result.current.handleOpenComment(makeCodeComment())
    })
    expect(openFile).toHaveBeenCalledWith(
      expect.objectContaining({ filePath: '/repo/src/app.ts', worktreeId: 'wt-1', mode: 'edit' }),
      expect.objectContaining({ requireSelectionForResult: true })
    )

    // While openFile is pending, a newer reveal lands for file-b and active tab moves to tab-b.
    const newerReveal = {
      fileId: 'file-b',
      filePath: '/repo/src/other.ts',
      line: 99,
      column: 4,
      matchLength: 0
    }
    useAppStore.setState({
      pendingEditorReveal: newerReveal,
      groupsByWorktree: {
        'wt-1': [makeTabGroup({ id: 'grp-1', worktreeId: 'wt-1', activeTabId: 'tab-b' })]
      }
    })
    setPendingEditorReveal.mockClear()

    // Stale openFile resolves with file-a (or undefined) -> must NOT clear or overwrite newerReveal!
    await act(async () => {
      resolveOpenFile('file-a')
      await Promise.resolve()
    })
    flushNextFrame()
    flushNextFrame()
    expect(useAppStore.getState().pendingEditorReveal).toBe(newerReveal)
    expect(setPendingEditorReveal).not.toHaveBeenCalled()

    // 2. When openFile resolves for active tab-a, switching away before frame 2 aborts deferred reveal.
    useAppStore.setState({
      pendingEditorReveal: null,
      scrollToDiffCommentId: null,
      groupsByWorktree: {
        'wt-1': [makeTabGroup({ id: 'grp-1', worktreeId: 'wt-1', activeTabId: 'tab-a' })]
      }
    })
    openFile.mockClear()
    setPendingEditorReveal.mockClear()
    act(() => {
      result.current.handleOpenComment(makeCodeComment({ id: 'comment-2', lineNumber: 15 }))
    })
    await act(async () => {
      resolveOpenFile('file-a')
      await Promise.resolve()
    })
    flushNextFrame()
    // User switches to tab-b before the second deferred frame runs.
    useAppStore.setState({
      groupsByWorktree: {
        'wt-1': [makeTabGroup({ id: 'grp-1', worktreeId: 'wt-1', activeTabId: 'tab-b' })]
      }
    })
    flushNextFrame()
    expect(useAppStore.getState().pendingEditorReveal).toBeNull()
    expect(useAppStore.getState().scrollToDiffCommentId).toBeNull()

    // 3. When selection stays stable on tab-a through both frames, reveal is stamped with viewStateId + canApply.
    useAppStore.setState({
      groupsByWorktree: {
        'wt-1': [makeTabGroup({ id: 'grp-1', worktreeId: 'wt-1', activeTabId: 'tab-a' })]
      }
    })
    act(() => {
      result.current.handleOpenComment(makeCodeComment({ id: 'comment-3', lineNumber: 27 }))
    })
    await act(async () => {
      resolveOpenFile('file-a')
      await Promise.resolve()
    })
    flushNextFrame()
    flushNextFrame()
    expect(useAppStore.getState().pendingEditorReveal).toEqual(
      expect.objectContaining({
        fileId: 'file-a',
        filePath: '/repo/src/app.ts',
        viewStateId: 'tab-a',
        line: 27
      })
    )
    expect(useAppStore.getState().pendingEditorReveal?.canApply?.()).toBe(true)
    expect(useAppStore.getState().scrollToDiffCommentId).toBe('comment-3')
  })
})
