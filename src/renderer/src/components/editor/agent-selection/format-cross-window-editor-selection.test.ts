// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import { composeWorktreeId } from '../../../../../shared/worktree/id'
import {
  InlineChatCreateParams,
  InlineChatReanchorParams
} from '../../../../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import { getLargeDiffRenderLimit } from '../../../../../shared/source-control/diff/large-diff-render-limit'
import { useAppStore } from '@/store/index'
import { makeOpenFile } from '@/store/slices/editor/types/open-file.test-fixture'
import { makeWorktree } from '@/store/slices/worktrees/worktree.test-fixture'
import { useSectionDraftSources } from '@/components/inline-chat/InlineChatSectionDrawer'
import { canSubmitInlineChatDraft } from '@/components/inline-chat/inline-chat-submit-selection'
import { submitInlineChat } from '@/components/inline-chat/inline-chat-send'
import {
  useInlineChatFloatingProjection,
  useInlineChatProjectionSource
} from '@/components/inline-chat/use-inline-chat-floating-projection'
import { registerInlineChatSurface } from '@/components/inline-chat/inline-chat-surface-registry'
import { FIXTURE_UNANCHORED_ITEMS } from '@/components/inline-chat/inline-chat-drawer-data.test-fixture'
import { useInlineChatDrawerController } from '@/components/inline-chat/use-inline-chat-drawer-controller'
import { replaceRuntimeEnvironmentRevisions } from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import type { InlineChatSectionDrawerProps } from '@/components/inline-chat/InlineChatSectionDrawer'
import { resolveEditorPanelInlineChatDrawerTarget } from '@/components/inline-chat/inline-chat-file-drawer-targets'
import { useCombinedDiffSectionSelection } from '../diff/sections/use-combined-diff-section-selection'
import {
  captureCombinedSectionSource,
  stampCombinedDiffResult,
  type DiffContent
} from '../loading/editor-panel-content-types'
import { useEditorPanelDiffContentLoader } from '../loading/useEditorPanelDiffContentLoader'
import {
  openInlineChatFromSelection,
  resolveVerifiedInlineChatSelectionPayload,
  type OpenInlineChatFromSelectionArgs
} from './inline-chat-selection-opener'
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
    replaceRuntimeEnvironmentRevisions([])
    vi.unstubAllGlobals()
    useAppStore.setState(initial, true)
  })
  const mountRow = (
    area: 'staged' | 'unstaged',
    dirty = false,
    baseline: string = text.modifiedContent
  ) => {
    const staged = area === 'staged'
    const entry = {
      area,
      path: relativePath,
      oldPath,
      status: staged ? ('renamed' as const) : ('modified' as const)
    }
    const source = captureCombinedSectionSource(useAppStore.getState(), file, entry)
    const result = staged
      ? { ...text, headSha, modifiedContent: text.originalContent }
      : { ...text, modifiedContent: baseline }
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
    return renderHook(
      (modifiedContent: string) => {
        const drawer = useCombinedDiffSectionSelection(
          { current: null },
          null,
          { ...row, modifiedContent },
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
      },
      { initialProps: row.modifiedContent }
    )
  }
  const mount = (area: 'staged' | 'unstaged', dirty = false) => mountRow(area, dirty).result
  const selectionArgs = (
    drawer: InlineChatSectionDrawerProps,
    original: boolean,
    selectedRawText: string
  ): OpenInlineChatFromSelectionArgs => ({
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
  const open = (...args: Parameters<typeof selectionArgs>) =>
    openInlineChatFromSelection(selectionArgs(...args))
  const currentDraft = () => {
    const draft = useAppStore.getState().inlineChatFloatingWindow
    if (draft?.mode !== 'draft') {
      throw new Error('expected a draft')
    }
    return draft
  }

  const mountSingle = (area: 'staged' | 'unstaged', remote: boolean) => {
    const activeFile = {
      ...file,
      filePath: '/repo/new.ts',
      relativePath,
      diffSource: area,
      runtimeEnvironmentId: remote ? 'pair' : null
    }
    if (remote) {
      replaceRuntimeEnvironmentRevisions([{ id: 'pair', createdAt: 1 }])
      useAppStore.setState({
        repos: [{ ...useAppStore.getState().repos[0], executionHostId: 'runtime:pair' }],
        worktreesByRepo: {
          [repoId]: [
            makeWorktree({
              id: worktreeId,
              repoId,
              path,
              head: headSha,
              hostId: 'runtime:pair',
              runtimeOwnerEnvironmentId: 'pair'
            })
          ]
        },
        inlineChatCapabilitiesByHost: { 'runtime:pair': { supported: true } }
      })
    }
    useAppStore.setState({ openFiles: [activeFile] })
    const state = useAppStore.getState()
    const drawer = resolveEditorPanelInlineChatDrawerTarget({
      state,
      activeFile,
      gitStatusEntries: state.gitStatusByWorktree[worktreeId],
      isSingleDiff: true,
      isChangesMode: false,
      isDiffSurface: true,
      isMarkdown: false,
      sideBySide: true,
      viewerDiffLimitState: 'unrestricted',
      diffContent: {
        ...text,
        loadedHeadSha: headSha,
        modifiedContent: area === 'staged' ? text.originalContent : text.modifiedContent
      }
    })
    if (!drawer) {
      throw new Error('missing single drawer')
    }
    const params = { ...drawer, indexOid, viewStateId: file.id }
    renderHook(() => useInlineChatProjectionSource(params))
    return params
  }

  it.each([
    ['combined', 'staged'],
    ['combined', 'unstaged'],
    ['single', 'staged'],
    ['single', 'unstaged'],
    ['paired', 'unstaged']
  ] as const)(
    'binds %s %s drawer reanchor to the exact registered index source',
    async (scope, area) => {
      const original = area === 'unstaged'
      const paired = scope === 'paired'
      const item = FIXTURE_UNANCHORED_ITEMS[0]
      const requests: unknown[] = []
      useAppStore.setState({
        reanchorInlineChat: async (request) => {
          requests.push(InlineChatReanchorParams.parse(JSON.parse(JSON.stringify(request))))
          throw new Error('The index has changed')
        }
      })
      const drawer: InlineChatSectionDrawerProps =
        scope === 'combined' ? mount(area).current : mountSingle(area, paired)
      const args = selectionArgs(drawer, original, 'foo')
      const captured = resolveVerifiedInlineChatSelectionPayload(args)
      expect(captured?.eligible.viewTarget).toEqual({ kind: 'index', headSha })
      const registration = registerInlineChatSurface({
        fileId: file.id,
        viewStateId: file.id,
        sectionKey: drawer.sectionKey,
        side: original ? 'original' : 'modified',
        surfaceKind: original ? 'monaco-diff-original' : 'monaco-diff-modified',
        effectiveDiffLayout: 'side-by-side',
        hasLiveSelection: () => true,
        captureVerifiedSelection: () => resolveVerifiedInlineChatSelectionPayload(args)
      })
      try {
        const controller = renderHook(() => useInlineChatDrawerController(drawer)).result
        act(() => controller.current.setOpen(true))
        const reanchor = async () => {
          const outcome = await act(async () => controller.current.handleReanchorAnchor(item))
          return outcome.outcome
        }
        if (paired) {
          expect(await reanchor()).toBe('no-selection')
          expect(requests).toEqual([])
          act(() =>
            useAppStore.setState({
              inlineChatCapabilitiesByHost: {
                'runtime:pair': { supported: true, supportsIndexProof: true }
              }
            })
          )
        }
        expect(await reanchor()).toBe('forbidden')
        expect(requests).toMatchObject([
          {
            anchorId: item.anchor.anchorId,
            filePath: relativePath,
            expectedIndexOid: indexOid,
            viewTarget: { kind: 'index', headSha },
            range,
            selectedRawText: 'foo'
          }
        ])
        act(() => publish(headSha, 'd'.repeat(40)))
        expect(await reanchor()).toBe('no-selection')
        expect(requests).toHaveLength(1)
      } finally {
        registration.dispose()
      }
    }
  )

  it('invalidates a compact dirty draft on line, context or mapping edits without losing the composer', async () => {
    const baseline = `foo first\n${'ctx\n'.repeat(4)}`
    const suffix = `${'x'.repeat(1050)}\n`.repeat(1000)
    const first = baseline + suffix
    const changed = first.replace('first', 'other')
    expect(
      getLargeDiffRenderLimit({ originalContent: 'stage\n', modifiedContent: first }).limited
    ).toBe(false)
    const row = mountRow('unstaged', true, baseline)
    const sent: unknown[] = []
    useAppStore.setState({
      createInlineChat: async (request) => {
        sent.push(InlineChatCreateParams.parse(request))
        throw new Error('stop after admission')
      }
    })
    const input = { agent: 'codex', permission: 'ask', paths: [], text: 'keep compact' } as const
    for (const next of [first.replace('ctx', 'changed context'), `${first}extra\n`, changed]) {
      row.rerender(first)
      expect(open(row.result.current, false, 'foo')).toBe(true)
      const draft = currentDraft()
      expect(draft.dirtyBuffer).toMatchObject({ kind: 'hunks', selectedLines: ['foo first'] })
      const projection = renderHook(() => useInlineChatFloatingProjection(draft))
      expect(projection.result.current.needsSelection).toBe(false)
      expect(canSubmitInlineChatDraft(draft)).toBe(true)
      row.rerender(next)
      expect(row.result.current.liveText === next).toBe(true)
      expect(row.result.current.section?.liveRevision).not.toBe(draft.section?.liveRevision)
      expect(row.result.current.section?.generation).toBe(draft.section?.generation)
      expect(row.result.current.section?.modelGeneration).toBe(draft.section?.modelGeneration)
      expect(projection.result.current.needsSelection).toBe(true)
      expect(canSubmitInlineChatDraft(draft)).toBe(false)
      await act(async () => submitInlineChat(draft, { ...input, paths: [] }))
      expect(sent).toEqual([])
      expect(currentDraft().composer?.text).toBe('keep compact')
      projection.unmount()
      act(() => useAppStore.getState().closeInlineChatFloatingWindow())
    }
    expect(open(row.result.current, false, 'foo')).toBe(true)
    await act(async () => submitInlineChat(currentDraft(), { ...input, paths: [] }))
    expect(sent).toMatchObject([
      {
        selectedRawText: 'foo',
        dirtyBuffer: { kind: 'hunks', selectedLines: ['foo other'], contextAfter: 'ctx\nctx\nctx' }
      }
    ])
    expect(JSON.stringify(sent).length).toBeLessThan(4096)
  })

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
