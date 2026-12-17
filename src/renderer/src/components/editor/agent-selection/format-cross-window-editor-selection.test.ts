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
import {
  submitInlineChat,
  updateInlineChatComposer
} from '@/components/inline-chat/inline-chat-send'
import { useInlineChatFloatingOwner } from '@/components/inline-chat/inline-chat-floating-owner'
import { focusedInlineChatEditor } from '@/components/inline-chat/inline-chat-drawer-floating-guard'
import { moveInlineChatComposer } from '@/store/slices/inline-chat/inline-chat-composer-lifetime'
import { openUncommittedEntry } from '@/components/right-sidebar/source-control/listing/open-uncommitted-entry'
import { buildSubmoduleChildEntry } from '@/components/right-sidebar/source-control/listing/submodule-expansion'
import { useEditorContentChangeHandler } from '../model-lifetime/buffer-text/use-editor-content-change-handler'
import { buildDiffViewerInlineChatSelectionMeta } from '../diff/monaco-view/diff-viewer-props'
import { fileRepositoryHead } from './inline-chat-view-target-derivation'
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
    baseline: string = text.modifiedContent,
    transformed = false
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
      diffResult: stampCombinedDiffResult(
        transformed ? { ...result, indexOid: undefined } : result,
        source,
        source
      )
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
    viewStateId: drawer.viewStateId,
    selection: {
      relativePath: original ? (drawer.originalFilePath ?? drawer.filePath) : drawer.filePath,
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
      fileId: drawer.fileId,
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

  const loadPanel = async (activeFile: typeof file, result: DiffContent) => {
    vi.stubGlobal('api', { git: { diff: async () => result } })
    let contents: Record<string, DiffContent> = {}
    const loader = renderHook(() =>
      useEditorPanelDiffContentLoader({
        diffReadGenerationCounterRef: { current: 0 },
        diffReadGenerationRef: { current: {} },
        outstandingDiffReadsRef: { current: {} },
        setDiffContents: (update) => {
          contents = typeof update === 'function' ? update(contents) : update
        }
      })
    )
    await loader.result.current(activeFile)
    return contents
  }

  const loadedEditor = async (baseline: string, submoduleRoot?: string) => {
    const entry = { path: relativePath, status: 'modified', area: 'unstaged', indexOid } as const
    const row = submoduleRoot ? buildSubmoduleChildEntry(submoduleRoot, entry) : entry
    openUncommittedEntry(useAppStore.getState(), worktreeId, path, row, { preview: false })
    const state = useAppStore.getState()
    const activeFile = state.openFiles.find((item) => item.relativePath === row.path)!
    const viewStateId = focusedInlineChatEditor(state)?.tabId ?? activeFile.id
    const contents = await loadPanel(activeFile, {
      ...text,
      modifiedContent: baseline,
      headSha: submoduleRoot ? child : headSha,
      submoduleRoot
    })
    const diffContent = contents[activeFile.id]
    expect(diffContent.modifiedContent).toBe(baseline)
    const current = useAppStore.getState()
    const target = resolveEditorPanelInlineChatDrawerTarget({
      state: current,
      activeFile: current.openFiles.find((item) => item.id === activeFile.id)!,
      gitStatusEntries: current.gitStatusByWorktree[worktreeId],
      isSingleDiff: true,
      isChangesMode: false,
      isDiffSurface: true,
      isMarkdown: false,
      sideBySide: true,
      diffContent,
      viewerDiffLimitState: 'unrestricted'
    })!
    const drawer = { ...target, viewStateId, indexOid }
    const handler = renderHook(() => {
      useInlineChatProjectionSource(drawer)
      return useEditorContentChangeHandler({ fileContents: {}, diffContents: contents })
    }).result
    const meta = buildDiffViewerInlineChatSelectionMeta({
      relativePath: row.path,
      modelOwnerKey: activeFile.id,
      worktreeId,
      viewStateId,
      fileRepoHeadSha: fileRepositoryHead(diffContent, row.path),
      effectiveSideBySide: true,
      baseDisabled: false,
      originalDisabled: target.originalTargetStale,
      modifiedDisabled: target.primaryTargetStale,
      baselineText: target.baselineText
    })
    const capture = (displayed: string) => ({
      ...selectionArgs(drawer, false, 'foo'),
      context: meta.modifiedInlineChat,
      expectedBufferText: displayed
    })
    return {
      drawer,
      capture,
      edit: (value: string) => act(() => handler.current(activeFile, value))
    }
  }

  const question = {
    agent: 'codex',
    permission: 'ask',
    paths: ['/notes.txt'],
    text: 'Explain these notes'
  } as const
  const interceptMutations = () => {
    const sent: unknown[] = []
    useAppStore.setState({
      createInlineChat: async (request) => {
        sent.push(InlineChatCreateParams.parse(JSON.parse(JSON.stringify(request))))
        throw new Error('file content has changed')
      },
      reanchorInlineChat: async (request) => {
        sent.push(InlineChatReanchorParams.parse(request))
        throw new Error('file content has changed')
      }
    })
    return sent
  }

  it.each([
    ['single', 'full'],
    ['single', 'hunks'],
    ['combined', 'full'],
    ['combined', 'hunks']
  ] as const)(
    'rejects edits and recovers the %s %s question on verified reselection',
    async (scope, kind) => {
      const baseline = `foo first\n${'ctx\n'.repeat(4)}`
      const first = baseline + (kind === 'full' ? 'extra\n' : `${'x'.repeat(1050)}\n`.repeat(1000))
      const next = first.replace('first', 'other')
      const single = scope === 'single' ? await loadedEditor(baseline) : null
      const combined = single ? null : mountRow('unstaged', true, baseline)
      const edit = single?.edit ?? combined!.rerender
      const select = (value: string) =>
        act(() => {
          const args = single
            ? single.capture(value)
            : selectionArgs(combined!.result.current, false, 'foo')
          expect(openInlineChatFromSelection(args)).toBe(true)
        })
      const owner = renderHook(() => useInlineChatFloatingOwner()).result
      const sent = interceptMutations()
      edit(first)
      select(first)
      act(() =>
        updateInlineChatComposer(currentDraft(), {
          ...question,
          paths: [...question.paths],
          attempt: { clientOperationId: 'old-op', clientMessageId: 'old-msg', pending: false }
        })
      )
      const previous = currentDraft()
      expect(owner.current?.win).toBe(previous)
      const projection = renderHook(() =>
        useInlineChatFloatingProjection(previous, undefined, owner.current?.editorTabId)
      ).result
      expect(previous.dirtyBuffer?.kind).toBe(kind)
      expect(projection.current.needsSelection).toBe(false)
      expect(canSubmitInlineChatDraft(previous)).toBe(true)
      edit(next)
      expect(projection.current.needsSelection).toBe(true)
      expect(canSubmitInlineChatDraft(previous)).toBe(false)
      await act(async () => submitInlineChat(previous, previous.composer!))
      expect(sent).toEqual([])
      select(next)
      const fresh = currentDraft()
      expect(fresh.draftId).not.toBe(previous.draftId)
      expect(fresh.composer).toMatchObject(question)
      expect(fresh.composer?.attempt).toBeUndefined()
      expect(canSubmitInlineChatDraft(fresh)).toBe(true)
      expect(fresh.dirtyBuffer).toMatchObject(
        kind === 'full' ? { content: next } : { selectedLines: ['foo other'] }
      )
      await act(async () => submitInlineChat(fresh, fresh.composer!))
      expect(sent).toMatchObject([
        {
          clientOperationId: expect.not.stringMatching(/^old-op$/),
          firstMessage: { clientMessageId: expect.not.stringMatching(/^old-msg$/) },
          dirtyBuffer: fresh.dirtyBuffer
        }
      ])
      expect(JSON.stringify(sent)).toContain('/notes.txt')
      expect(JSON.stringify(sent)).toContain(question.text)
    }
  )

  it('never transfers dirty input across host, path, pane or section and preserves a pending request', () => {
    const drawer = mount('unstaged', true)
    expect(open(drawer.current, false, 'old')).toBe(true)
    const previous = { ...currentDraft(), composer: { ...question, paths: [...question.paths] } }
    const next = { ...currentDraft(), draftId: 'fresh' }
    for (const foreign of [
      { ...next, hostId: 'runtime:pair' as const },
      { ...next, filePath: 'other.ts' },
      { ...next, proof: { ...next.proof, viewStateId: 'other-pane' } },
      { ...next, section: { ...next.section!, key: 'other' } },
      { ...next, isDiffOriginalSide: true }
    ]) {
      expect(moveInlineChatComposer(previous, foreign).composer).toBeUndefined()
    }
    const pending = {
      ...previous,
      composer: {
        ...previous.composer,
        attempt: { pending: true, clientOperationId: 'op', clientMessageId: 'msg' }
      }
    }
    expect(moveInlineChatComposer(pending, next)).toBe(pending)
  })

  const reanchorSelection = async (
    drawer: InlineChatSectionDrawerProps,
    args: OpenInlineChatFromSelectionArgs
  ) => {
    const captureLiveSelection = () => resolveVerifiedInlineChatSelectionPayload(args)
    const controller = renderHook(() =>
      useInlineChatDrawerController({ ...drawer, captureLiveSelection })
    ).result
    act(() => controller.current.setOpen(true))
    return act(async () => controller.current.handleReanchorAnchor(FIXTURE_UNANCHORED_ITEMS[0]))
  }

  it.each(['single', 'combined', 'submodule'] as const)(
    'sends normalized displayed bytes from %s for both clean mutations',
    async (scope) => {
      const displayed = 'foo other\r\n'
      const single =
        scope === 'combined'
          ? null
          : await loadedEditor(displayed, scope === 'submodule' ? 'libs/sub' : undefined)
      const drawer = single?.drawer ?? mountRow('unstaged', false, displayed).result.current
      const args = single?.capture(displayed) ?? selectionArgs(drawer, false, 'foo')
      const sent = interceptMutations()
      const expected = {
        filePath: drawer.filePath,
        expectedContentSha256: 'c76d2cde1e2adde300f6a21a501a6cfbbdb7926a0bb1ab623ad151a2190b0304',
        viewTarget: { kind: 'working-tree', headSha: scope === 'submodule' ? child : headSha }
      }
      expect(openInlineChatFromSelection(args)).toBe(true)
      expect(canSubmitInlineChatDraft(currentDraft())).toBe(true)
      await submitInlineChat(currentDraft(), { ...question, paths: [] })
      expect(sent).toMatchObject([expected])
      expect(currentDraft().composer?.text).toBe(question.text)
      const outcome = await reanchorSelection(drawer, args)
      expect(outcome.outcome).toBe('forbidden')
      expect(sent).toMatchObject([expected, expected])
    }
  )

  const mountSingle = (area: 'staged' | 'unstaged', remote: boolean, transformed = false) => {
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
        indexOid: transformed ? undefined : indexOid,
        loadedHeadSha: headSha,
        modifiedContent: area === 'staged' ? text.originalContent : text.modifiedContent
      }
    })
    if (!drawer) {
      throw new Error('missing single drawer')
    }
    const params = { ...drawer, indexOid: transformed ? undefined : indexOid, viewStateId: file.id }
    renderHook(() => useInlineChatProjectionSource(params))
    return params
  }

  it.each(['staged', 'unstaged'] as const)(
    'withdraws the transformed %s index on single and combined panes',
    async (area) => {
      const combined = mountRow(area, false, text.modifiedContent, true)
      const original = area === 'unstaged'
      const sent = interceptMutations()
      const blocked = async (drawer: InlineChatSectionDrawerProps) => {
        const args = selectionArgs(drawer, original, 'foo')
        const disabled = original
          ? !drawer.originalViewTarget || drawer.originalTargetStale
          : drawer.primaryTargetStale
        expect(disabled).toBe(true)
        expect(
          openInlineChatFromSelection({ ...args, context: { ...args.context, disabled } })
        ).toBe(false)
        const outcome = await reanchorSelection(drawer, args)
        expect(outcome.outcome).not.toBe('reanchored')
      }
      await blocked(combined.result.current)
      cleanup()
      await blocked(mountSingle(area, false, true))
      expect(sent).toEqual([])
    }
  )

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
      const args = {
        ...selectionArgs(drawer, original, 'foo'),
        expectedBufferText: text.originalContent
      }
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
                'runtime:pair': {
                  supported: true,
                  supportsIndexProof: true,
                  supportsContentProof: true
                }
              }
            })
          )
        }
        expect(await reanchor()).toBe('forbidden')
        expect(requests).toMatchObject([
          {
            expectedContentSha256:
              'b565b75c9a2282a6dce270745f4a1853229900e04da4125c79662ae7d54c7e20'
          }
        ])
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
      const contents = await loadPanel(activeFile, { ...text, headSha: child })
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
