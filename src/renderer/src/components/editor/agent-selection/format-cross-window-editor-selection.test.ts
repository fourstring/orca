// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import { composeWorktreeId } from '../../../../../shared/worktree/id'
import { InlineChatCreateParams } from '../../../../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import { useAppStore } from '@/store/index'
import { makeOpenFile } from '@/store/slices/editor/types/open-file.test-fixture'
import { makeWorktree } from '@/store/slices/worktrees/worktree.test-fixture'
import { useSectionDraftSources } from '@/components/inline-chat/InlineChatSectionDrawer'
import { canSubmitInlineChatDraft } from '@/components/inline-chat/inline-chat-submit-selection'
import { submitInlineChat } from '@/components/inline-chat/inline-chat-send'
import { useInlineChatFloatingProjection } from '@/components/inline-chat/use-inline-chat-floating-projection'
import { resolveEditorPanelInlineChatDrawerTarget } from '@/components/inline-chat/inline-chat-file-drawer-targets'
import { useCombinedDiffSectionSelection } from '../diff/sections/use-combined-diff-section-selection'
import {
  captureCombinedSectionSource,
  stampCombinedDiffResult,
  type DiffContent
} from '../loading/editor-panel-content-types'
import { useEditorPanelDiffContentLoader } from '../loading/useEditorPanelDiffContentLoader'
import { openInlineChatFromSelection } from './inline-chat-selection-opener'
import {
  formatCrossWindowEditorSelection,
  MAX_CROSS_WINDOW_SELECTION_BYTES
} from './format-cross-window-editor-selection'

describe('diff selection identity across the editor and floating chat window', () => {
  const initial = useAppStore.getState()
  const repoId = 'repo'
  const path = '/repo'
  const worktreeId = composeWorktreeId(repoId, path)
  const headSha = 'a'.repeat(40)
  const child = 'b'.repeat(40)
  const indexOid = 'c'.repeat(40)
  const relativePath = 'new.ts'
  const oldPath = 'old.ts'
  const file = makeOpenFile({
    id: 'combined',
    worktreeId,
    mode: 'diff',
    filePath: path,
    relativePath: '',
    diffSource: 'combined-uncommitted'
  })
  const text = {
    kind: 'text',
    originalContent: 'foo first\n',
    modifiedContent: 'bar\n',
    originalIsBinary: false,
    modifiedIsBinary: false,
    indexOid
  } as const
  const range = { startLine: 1, startCol: 1, endLine: 1, endCol: 4 }
  const publish = (head: string, oid = indexOid, renamed = true) => {
    const entry = {
      path: relativePath,
      indexOid: oid,
      added: 1,
      removed: 1,
      oldPath: renamed ? oldPath : undefined
    }
    useAppStore.getState().setGitStatus(worktreeId, {
      head,
      conflictOperation: 'unknown',
      entries: [
        { ...entry, area: 'staged', status: renamed ? 'renamed' : 'modified' },
        { ...entry, area: 'unstaged', status: 'modified' }
      ]
    })
  }
  beforeEach(() => {
    useAppStore.setState({
      repos: [{ id: repoId, path, displayName: 'repo', addedAt: 0, badgeColor: '#000' }],
      worktreesByRepo: {
        [repoId]: [makeWorktree({ id: worktreeId, repoId, path, hostId: 'local', head: headSha })]
      },
      activeWorktreeId: worktreeId,
      activeTabType: 'editor',
      activeView: 'terminal',
      openFiles: [file],
      activeFileId: file.id,
      inlineChatCapabilitiesByHost: { local: { supported: true, supportsIndexProof: true } },
      resolveInlineChatFile: () => new Promise(() => {}),
      ensureInlineChatRepoSubscribed: () => () => {}
    })
    publish(headSha)
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    useAppStore.setState(initial, true)
  })
  const mount = (area: 'staged' | 'unstaged', dirty = false) => {
    const staged = area === 'staged'
    const entry = {
      area,
      path: relativePath,
      oldPath,
      status: staged ? ('renamed' as const) : ('modified' as const)
    }
    const source = captureCombinedSectionSource(useAppStore.getState(), file, entry)
    const result = staged ? { ...text, headSha, modifiedContent: text.originalContent } : text
    const row = {
      ...entry,
      ...result,
      key: `${area}:${relativePath}`,
      dirty,
      collapsed: false,
      loading: false,
      largeDiffRenderLimit: null,
      modifiedContent: dirty ? 'old\n' : result.modifiedContent,
      diffResult: stampCombinedDiffResult(result, source, source)
    }
    return renderHook(() => {
      const drawer = useCombinedDiffSectionSelection(
        { current: null },
        null,
        row,
        'typescript',
        worktreeId,
        {
          fileId: file.id,
          viewStateId: file.id,
          visible: true,
          sideBySide: true,
          isLargeDiffLimited: false
        }
      )!
      useSectionDraftSources(drawer)
      return drawer
    }).result
  }
  const open = (
    drawer: ReturnType<typeof mount>['current'],
    original: boolean,
    selectedRawText: string
  ) =>
    openInlineChatFromSelection({
      viewStateId: file.id,
      selection: {
        relativePath: original ? drawer.originalFilePath! : drawer.filePath,
        side: original ? 'original' : 'modified',
        worktreeId,
        range,
        selectedRawText,
        selectedVisibleText: null,
        visibleTextOccurrence: null,
        mdBlockStartLine: null,
        mdBlockEndLine: null,
        anchorRect: { top: 1, left: 1, width: 1, height: 1 },
        languageId: 'typescript'
      },
      context: {
        fileId: file.id,
        section: drawer.section,
        viewTarget: original ? drawer.originalViewTarget : drawer.primaryViewTarget,
        liveText: original ? undefined : drawer.liveText,
        baselineText: original ? undefined : drawer.baselineText,
        isDirty: !original && drawer.sectionDirty
      }
    })
  const currentDraft = () => {
    const draft = useAppStore.getState().inlineChatFloatingWindow
    if (draft?.mode !== 'draft') {
      throw new Error('expected a draft')
    }
    return draft
  }

  it.each(['staged', 'unstaged'] as const)(
    'keeps the %s index path and OID through a rejected create',
    async (area) => {
      const original = area === 'unstaged'
      const drawer = mount(area)
      if (original) {
        expect(drawer.current.originalFilePath).toBe('new.ts')
        expect(drawer.current.originalWorkingTreeOldPath).toBe('old.ts')
        act(() => publish(headSha, indexOid, false))
        expect(drawer.current.originalFilePath).toBe('new.ts')
        expect(drawer.current.originalWorkingTreeOldPath).toBeUndefined()
        expect(open({ ...drawer.current, originalFilePath: oldPath }, true, 'foo')).toBe(false)
      }
      expect(open(drawer.current, original, 'foo')).toBe(true)
      const draft = currentDraft()
      expect(draft).toMatchObject({ filePath: 'new.ts', expectedIndexOid: indexOid })
      expect(canSubmitInlineChatDraft(draft)).toBe(true)
      const sent: unknown[] = []
      useAppStore.setState({
        createInlineChat: async (request) => {
          sent.push(InlineChatCreateParams.parse(JSON.parse(JSON.stringify(request))))
          throw new Error('The index has changed')
        }
      })
      await submitInlineChat(draft, { agent: 'codex', permission: 'ask', paths: [], text: 'keep' })
      expect(sent).toMatchObject([
        {
          filePath: 'new.ts',
          expectedIndexOid: indexOid,
          isDiffOriginalSide: original,
          selectedRawText: 'foo'
        }
      ])
      expect(currentDraft().composer).toMatchObject({ text: 'keep', attempt: { pending: false } })
      act(() => {
        publish(headSha, 'd'.repeat(40))
        expect(canSubmitInlineChatDraft(currentDraft())).toBe(false)
      })
      expect(canSubmitInlineChatDraft(currentDraft())).toBe(false)
    }
  )

  it('retires a dirty A selection when HEAD moves and reopens the unchanged model under B', () => {
    const drawer = mount('unstaged', true)
    const previous = drawer.current
    expect(open(previous, false, 'old')).toBe(true)
    const draft = currentDraft()
    const projection = renderHook(() => useInlineChatFloatingProjection(draft))
    expect(canSubmitInlineChatDraft(draft)).toBe(true)
    expect(projection.result.current.needsSelection).toBe(false)
    act(() => {
      publish(child)
      expect(canSubmitInlineChatDraft(draft)).toBe(false)
    })
    expect(projection.result.current.needsSelection).toBe(true)
    expect(drawer.current).toMatchObject({
      primaryViewTarget: { kind: 'working-tree', headSha: child },
      originalViewTarget: { kind: 'index', headSha: child },
      liveText: 'old\n'
    })
    act(() => useAppStore.getState().closeInlineChatFloatingWindow())
    expect(open(previous, false, 'old')).toBe(false)
    expect(open(drawer.current, false, 'old')).toBe(true)
    expect(currentDraft()).toMatchObject({
      viewTarget: { kind: 'working-tree', headSha: child },
      dirtyBuffer: { kind: 'full', content: 'old\n' }
    })
    expect(canSubmitInlineChatDraft(currentDraft())).toBe(true)
  })

  it.each(['staged', 'changes'] as const)(
    'admits the same cold %s result when status catches up to its proven HEAD',
    async (mode) => {
      const changes = mode === 'changes'
      const activeFile = makeOpenFile({
        id: 'single',
        worktreeId,
        filePath: '/repo/new.ts',
        relativePath,
        mode: changes ? 'edit' : 'diff',
        diffSource: changes ? undefined : 'staged',
        branchOldPath: changes ? undefined : oldPath
      })
      useAppStore.setState({ openFiles: [activeFile], activeFileId: activeFile.id })
      let contents: Record<string, DiffContent> = {}
      const loader = renderHook(() =>
        useEditorPanelDiffContentLoader({
          diffReadGenerationCounterRef: { current: 0 },
          diffReadGenerationRef: { current: {} },
          outstandingDiffReadsRef: { current: {} },
          setDiffContents: (next) => {
            contents = typeof next === 'function' ? next(contents) : next
          }
        })
      )
      vi.stubGlobal('api', { git: { diff: async () => ({ ...text, headSha: child }) } })
      await loader.result.current(activeFile)
      const diffContent = contents.single
      expect(diffContent.loadedHeadSha).toBe(child)
      const drawer = () => {
        const state = useAppStore.getState()
        return resolveEditorPanelInlineChatDrawerTarget({
          state,
          activeFile,
          gitStatusEntries: state.gitStatusByWorktree[worktreeId],
          diffContent,
          fileContent: { content: text.modifiedContent, isBinary: false },
          isSingleDiff: !changes,
          isChangesMode: changes,
          isDiffSurface: true,
          isMarkdown: false,
          sideBySide: true
        })
      }
      expect(drawer()?.originalTargetStale).toBe(true)
      if (!changes) {
        expect(drawer()?.primaryTargetStale).toBe(true)
      }
      publish(child)
      expect(drawer()).toMatchObject({ originalTargetStale: false, primaryTargetStale: false })
      expect(contents.single).toBe(diffContent)
    }
  )
})

it('rejects unsafe languageId and preserves routing metadata in formatted output', () => {
  const result = formatCrossWindowEditorSelection({
    selectedText: 'const x = 1',
    relativeFilePath: 'src/app.ts',
    startLine: 5,
    endLine: 5,
    languageId: 'ts\n```malicious',
    sourceWorktreeId: 'wt-1',
    executionHostId: null
  })

  expect(result.truncated).toBe(false)
  expect(result.sourceWorktreeId).toBe('wt-1')
  expect(result.executionHostId).toBeNull()
  expect(result.formattedPrompt).toBe('src/app.ts:L5\n```\nconst x = 1\n```')
})

it('formats original diff side with (base) header and preserves safe languageId', () => {
  const result = formatCrossWindowEditorSelection({
    selectedText: 'export const x = 1',
    relativeFilePath: 'src/foo.ts',
    startLine: 10,
    endLine: 15,
    languageId: 'typescript',
    side: 'original'
  })

  expect(result.side).toBe('original')
  expect(result.truncated).toBe(false)
  expect(result.byteLength).toBe(18)
  expect(result.formattedPrompt).toBe(
    '(base) src/foo.ts:L10-L15\n```typescript\nexport const x = 1\n```'
  )
})

it('appends the truncation footer when maxBytes is exceeded', () => {
  expect(MAX_CROSS_WINDOW_SELECTION_BYTES).toBe(262144)

  const result = formatCrossWindowEditorSelection({
    selectedText: 'abcdefghij',
    relativeFilePath: 'src/large.ts',
    startLine: 1,
    endLine: 2,
    languageId: 'typescript',
    maxBytes: 4
  })

  expect(result.truncated).toBe(true)
  expect(result.byteLength).toBe(4)
  expect(result.formattedPrompt).toBe(
    'src/large.ts:L1-L2\n```typescript\nabcd\n```\n[...truncated at 256 KB]'
  )
})
