import { afterEach, expect, it, vi } from 'vitest'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../../shared/execution-host/execution-host'
import { workspaceIdentityOf } from '../../../../../../shared/window-ownership/window-claim-types'
import type { Tab } from '../../../../../../shared/workspace-layout/tab-groups/tab-types'
import { useAppStore } from '@/store'
import { createFileSearchResultOwner } from '@/lib/files/search/file-search-result-owner'
import { matchesPendingEditorReveal } from '@/components/editor/panel/editor-edit-file-surface-props'
import {
  buildTabViewModeRefForFile,
  readTabViewModeOverride,
  resetTabViewModeOverrides,
  setTabViewModeOverride
} from '@/components/editor/view-state-handoff/tab-view-mode-overrides'
import { openMatchResult } from './search-match-open'

const initial = useAppStore.getState()

afterEach(() => {
  vi.unstubAllGlobals()
  resetTabViewModeOverrides()
  useAppStore.setState(initial, true)
})

it.each([
  { filePath: '/repo/README.md', relativePath: 'README.md', language: 'markdown' },
  { filePath: '/repo/assets/icon.svg', relativePath: 'assets/icon.svg', language: 'xml' }
])(
  'switches an already-open rich $relativePath tab to source so the match line can be revealed',
  ({ filePath, relativePath, language }) => {
    vi.stubGlobal('requestAnimationFrame', () => 1)
    const store = useAppStore.getState()
    const fileId = store.openFile({
      filePath,
      relativePath,
      worktreeId: 'wt-search-open',
      runtimeEnvironmentId: null,
      language,
      mode: 'edit'
    })
    if (typeof fileId !== 'string') {
      throw new Error('Expected synchronous open')
    }
    store.setMarkdownViewMode(fileId, 'rich')

    openMatchResult({
      resultOwner: createFileSearchResultOwner('wt-search-open', null, {
        rootPath: '/repo',
        executionHostId: 'local'
      }),
      fileResult: { filePath, relativePath, matches: [] },
      match: { line: 40, column: 3, matchLength: 6, lineContent: '  needle here' },
      openFile: store.openFile,
      setMarkdownViewMode: store.setMarkdownViewMode,
      setPendingEditorReveal: store.setPendingEditorReveal,
      revealRafRef: { current: null },
      revealInnerRafRef: { current: null }
    })

    expect(useAppStore.getState().markdownViewMode[fileId]).toBe('source')
  }
)

it('switches a moved rich markdown tab with per-tab override to source without polluting a sibling split tab on the same model', () => {
  const rafQueue: FrameRequestCallback[] = []
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    rafQueue.push(cb)
    return rafQueue.length
  })
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  const store = useAppStore.getState()
  const filePath = '/repo/GUIDE.md'
  const fileId = store.openFile({
    filePath,
    relativePath: 'GUIDE.md',
    worktreeId: 'wt-search-split',
    runtimeEnvironmentId: null,
    language: 'markdown',
    mode: 'edit'
  })
  if (typeof fileId !== 'string') {
    throw new Error('Expected synchronous open')
  }
  const state = useAppStore.getState()
  const file = state.openFiles.find((f) => f.id === fileId)!
  const primaryTab: Tab = {
    id: 'tab-search-primary',
    entityId: fileId,
    groupId: 'g-primary',
    worktreeId: 'wt-search-split',
    executionHostId: LOCAL_EXECUTION_HOST_ID,
    contentType: 'editor',
    label: 'GUIDE.md',
    customLabel: null,
    color: null,
    isPreview: false,
    isPinned: false,
    sortOrder: 0,
    createdAt: 1
  }
  const siblingTab: Tab = { ...primaryTab, id: 'tab-search-sibling', groupId: 'g-sibling' }
  useAppStore.setState({
    unifiedTabsByWorktree: {
      ...state.unifiedTabsByWorktree,
      'wt-search-split': [primaryTab, siblingTab]
    },
    groupsByWorktree: {
      ...state.groupsByWorktree,
      'wt-search-split': [
        {
          id: 'g-primary',
          worktreeId: 'wt-search-split',
          activeTabId: primaryTab.id,
          tabOrder: [primaryTab.id]
        },
        {
          id: 'g-sibling',
          worktreeId: 'wt-search-split',
          activeTabId: siblingTab.id,
          tabOrder: [siblingTab.id]
        }
      ]
    },
    activeGroupIdByWorktree: {
      ...state.activeGroupIdByWorktree,
      'wt-search-split': 'g-primary'
    },
    markdownViewMode: { ...state.markdownViewMode, [fileId]: 'rich' }
  })
  const display = workspaceIdentityOf(LOCAL_EXECUTION_HOST_ID, 'wt-search-split')
  const primaryRef = buildTabViewModeRefForFile(file, primaryTab.id, display)!
  const siblingRef = buildTabViewModeRefForFile(file, siblingTab.id, display)!
  // Simulate moved tab carrying a per-tab rich override.
  setTabViewModeOverride(primaryRef, { markdownViewMode: 'rich' })

  openMatchResult({
    resultOwner: createFileSearchResultOwner('wt-search-split', null, {
      rootPath: '/repo',
      executionHostId: 'local'
    }),
    fileResult: { filePath, relativePath: 'GUIDE.md', matches: [] },
    match: { line: 12, column: 1, matchLength: 4, lineContent: 'word' },
    openFile: useAppStore.getState().openFile,
    setMarkdownViewMode: useAppStore.getState().setMarkdownViewMode,
    setPendingEditorReveal: useAppStore.getState().setPendingEditorReveal,
    revealRafRef: { current: null },
    revealInnerRafRef: { current: null }
  })

  expect(readTabViewModeOverride(primaryRef)?.markdownViewMode).toBe('source')
  // Sibling split tab on the same model stays rich (neither file-level nor sibling override polluted).
  expect(useAppStore.getState().markdownViewMode[fileId]).toBe('rich')
  expect(readTabViewModeOverride(siblingRef)).toBeUndefined()

  // Even if focus moves to the sibling during the two frames, reveal stays pinned to primaryTab.
  useAppStore.setState((current) => ({
    activeGroupIdByWorktree: {
      ...current.activeGroupIdByWorktree,
      'wt-search-split': 'g-sibling'
    }
  }))
  expect(rafQueue).toHaveLength(1)
  rafQueue.shift()?.(16)
  expect(rafQueue).toHaveLength(1)
  rafQueue.shift()?.(32)
  const pendingReveal = useAppStore.getState().pendingEditorReveal
  expect(pendingReveal?.viewStateId).toBe(primaryTab.id)
  expect(matchesPendingEditorReveal(pendingReveal, file, primaryTab.id)).toBe(true)
  expect(matchesPendingEditorReveal(pendingReveal, file, siblingTab.id)).toBe(false)
})
