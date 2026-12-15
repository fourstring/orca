// @vitest-environment happy-dom
import { Editor } from '@tiptap/core'
import { createElement } from 'react'
import { act, cleanup, render, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../shared/execution-host/execution-host'
import type {
  ResolvedInlineAnchor,
  ResolveInlineChatsForFileResult
} from '../../../../../shared/inline-chat/inline-chat-types'
import { useAppStore } from '@/store/index'
import { makeWorktree } from '@/store/slices/worktrees/worktree.test-fixture'
import { makeTabGroup, makeUnifiedTab } from '@/store/slices/tabs/tab-group.test-fixture'
import { patchThreadLiveStateInResolutions } from '@/store/slices/inline-chat/inline-chat-resolution-patches'
import { buildInlineChatFileResolutionKey } from '@/store/slices/inline-chat/inline-chat-store-keys'
import { createRichMarkdownEditorCodec } from '../../editor/rich-markdown/document/rich-markdown-source-transport'
import {
  createMarkdownPreviewBlockReveal,
  previewSourceRow
} from '../../editor/markdown-preview/viewport/VirtualMarkdownPreviewBody'
import { parseMarkdownPreviewDocument } from '../../editor/markdown-preview/document-worker/markdown-preview-document-tree'
import { MarkdownPreviewDocumentEngine } from '../../editor/markdown-preview/document-worker/markdown-preview-document-engine'
import type { MarkdownPreviewWorkerRequest } from '../../editor/markdown-preview/document-worker/markdown-preview-document-types'
import MarkdownPreview from '../../editor/markdown-preview/surface/MarkdownPreview'
import { useRichMarkdownPendingSerialization } from '../../editor/rich-markdown/document/useRichMarkdownPendingSerialization'
import { encodeRawMarkdownHtmlForRichEditor } from '../../editor/rich-markdown/raw-source/raw-markdown-html'
import { createRichMarkdownExtensions } from '../../editor/rich-markdown/schema/rich-markdown-extensions'
import { FIXTURE_ANCHORED_COMMIT } from '../inline-chat-drawer-data.test-fixture'
import { computeMutableInlineChatBaselineKey } from '../inline-chat-drawer-baseline-state'
import {
  clearInlineChatLoadCoordinatorForTests,
  recordResolvedInlineChatBaseline
} from '../inline-chat-drawer-load-coordinator'
import { buildInlineChatRevealAnchorRequest } from '../inline-chat-reveal-contract'
import { revealInlineChatAnchorViaRegisteredSurface } from '../inline-chat-surface-registry'
import {
  installMarkdownPreviewAnchors,
  useMarkdownPreviewInlineChatAnchors
} from '../surfaces/use-markdown-preview-inline-chat-anchors'
import {
  installRichMarkdownAnchors,
  useRichMarkdownInlineChatAnchors
} from '../surfaces/use-rich-markdown-inline-chat-anchors'
import { useMarkdownRail, type MarkdownRail } from './rail'

const initial = useAppStore.getState()
const resources: (() => void)[] = []
afterEach(() => {
  cleanup()
  for (const dispose of resources.splice(0).toReversed()) {
    dispose()
  }
  clearInlineChatLoadCoordinatorForTests()
  useAppStore.setState(initial, true)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

function anchor(anchorId: string, line: number, start: number, end: number): ResolvedInlineAnchor {
  return {
    ...FIXTURE_ANCHORED_COMMIT,
    anchorId,
    resolution: {
      kind: 'anchored',
      currentStartLine: line,
      currentEndLine: line,
      currentStartCol: start,
      currentEndCol: end
    }
  }
}

function railFor(viewStateId: string, anchors: ResolvedInlineAnchor[]): MarkdownRail {
  return {
    fileId: 'file',
    viewStateId,
    surfaceKind: 'markdown-preview',
    anchors,
    activeAnchorId: anchors[0].anchorId,
    open: vi.fn()
  }
}

function reveal(rail: MarkdownRail, anchor: ResolvedInlineAnchor) {
  return revealInlineChatAnchorViaRegisteredSurface(
    buildInlineChatRevealAnchorRequest({
      ...rail,
      anchor,
      side: null,
      viewTarget: { kind: 'working-tree', headSha: null },
      filePath: '/repo/book.md',
      relativePath: 'book.md'
    })
  )
}

function highlightRegistry() {
  const highlights = new Map<string, Set<Range>>()
  vi.stubGlobal('Highlight', Set)
  vi.stubGlobal('CSS', { ...CSS, highlights })
  return (name: string) => Array.from(highlights.get(`orca-inline-chat${name}`) ?? [])
}

function preview() {
  const root = document.body.appendChild(document.createElement('div'))
  const body = root.appendChild(document.createElement('div'))
  return { root, body }
}

const baseline = '---\ntitle: test\n---\n\n> [!NOTE]\n> 你好 **你好**\n\n```mermaid\ngraph TD\n```'
const inserted = 'new paragraph\n\n'
const liveText = baseline.replace('> [!NOTE]', `${inserted}> [!NOTE]`)

function seed(source: string, anchored: ResolvedInlineAnchor[]) {
  const hostId = LOCAL_EXECUTION_HOST_ID
  const worktreeId = 'wt-hook'
  const worktree = makeWorktree({ id: worktreeId, path: '/repo', repoId: 'repo-1' })
  const viewTarget = { kind: 'working-tree', headSha: 'a'.repeat(40) } as const
  const request = {
    hostId,
    worktree: 'id:wt-hook',
    filePath: 'book.md',
    viewTarget,
    includeNonAncestorUnanchored: false
  } as const
  const key = buildInlineChatFileResolutionKey(request)
  const result: ResolveInlineChatsForFileResult = {
    repoIdentity: { kind: 'git', repoCommonDirKey: 'repo:md', remoteKeys: [] },
    anchored,
    unanchored: [],
    hasHiddenNonAncestorUnanchored: false,
    renameLimitExceeded: false,
    renameLookupTimedOut: false
  }
  const calls: string[] = []
  recordResolvedInlineChatBaseline(
    key,
    computeMutableInlineChatBaselineKey({
      viewTarget,
      baselineText: source,
      diskSignature: undefined
    })
  )
  useAppStore.setState({
    worktreesByRepo: { 'repo-1': [worktree] },
    gitStatusHeadByWorktree: { [worktreeId]: viewTarget.headSha },
    openFiles: [
      {
        id: 'file',
        filePath: '/repo/book.md',
        relativePath: 'book.md',
        worktreeId,
        language: 'markdown',
        isDirty: true,
        mode: 'edit'
      }
    ],
    inlineChatCapabilitiesByHost: { [hostId]: { supported: true } },
    inlineChatFileResolutions: {
      [key]: {
        key,
        request,
        result,
        status: 'ready',
        stale: false,
        generation: 1,
        error: null,
        updatedAt: 1
      }
    },
    resolveInlineChatFile: async (input) => {
      calls.push(input.filePath)
      return result
    },
    ensureInlineChatRepoSubscribed: () => () => {}
  })
  return { worktreeId, key, calls }
}

it('shares a reconciled file resolution, projects dirty lines into the live rich document and opens the grouped thread without moving the selection', async () => {
  const { worktreeId, key, calls } = seed(baseline, [
    anchor('second', 6, 8, 10),
    anchor('first', 6, 3, 5),
    anchor('diagram', 9, 1, 6)
  ])
  const props = {
    fileId: 'file',
    viewStateId: 'rich',
    surfaceKind: 'rich-markdown' as const,
    relativePath: 'book.md',
    worktreeId,
    baselineText: baseline,
    liveText
  }
  const hook = renderHook((disabled: boolean) => useMarkdownRail({ ...props, disabled }), {
    initialProps: false
  })
  const rail = { ...hook.result.current, activeAnchorId: 'second' }
  expect(rail.anchors.map((item) => item.resolution)).toMatchObject([
    { currentStartLine: 8 },
    { currentStartLine: 8 },
    { currentStartLine: 11 }
  ])
  const { root, body } = preview()
  const codec = createRichMarkdownEditorCodec()
  const editor = new Editor({
    element: body,
    extensions: createRichMarkdownExtensions({ codec }),
    content: liveText.split('---\n').at(-1)!.trim(),
    contentType: 'markdown'
  })
  resources.push(() => editor.destroy())
  editor.commands.setTextSelection({ from: 2, to: 6 })
  const selection = editor.state.selection.toJSON()
  resources.push(installRichMarkdownAnchors(editor, root, liveText, rail, { current: null }))
  const second = body.querySelector<HTMLElement>('.inline-chat-anchor-highlight-active')!
  expect(second.textContent).toBe('你好')
  expect(second.closest('strong')).not.toBeNull()
  expect(body.querySelector('.inline-chat-anchor-highlight')?.textContent).toBe('你好')
  expect(body.querySelector('[data-inline-chat-block-anchor="anchored"]')).not.toBeNull()
  const badge = root.querySelector<HTMLButtonElement>('button[data-inline-chat-thread-count="4"]')!
  expect(badge.dataset.inlineChatPending).toBe('waiting-approval')
  badge.click()
  expect(useAppStore.getState().inlineChatFloatingWindow).toMatchObject({
    mode: 'thread',
    surfaceKind: 'rich-markdown',
    fileId: 'file',
    resolutionKey: key,
    threadId: FIXTURE_ANCHORED_COMMIT.threads[1].threadId
  })
  expect(document.activeElement).toBe(badge)
  expect(await reveal(rail, rail.anchors[0])).toEqual({ handled: true })
  expect(editor.state.selection.toJSON()).toEqual(selection)
  editor.commands.insertContent('change')
  expect(body.querySelector('.inline-chat-anchor-highlight-active')).toBeNull()
  expect(root.querySelector('button[data-inline-chat-thread-count]')).toBeNull()
  editor.commands.undo()
  expect(body.querySelector('.inline-chat-anchor-highlight-active')?.textContent).toBe('你好')
  hook.rerender(true)
  expect(hook.result.current.anchors).toHaveLength(0)
  expect(calls).toEqual([])
})

it('maps document link atoms and display math without decorating the synthetic tail', () => {
  const source = 'See [[target|Alias]]\n\n$$\nx + y\n$$'
  const { root, body } = preview()
  const codec = createRichMarkdownEditorCodec()
  const editor = new Editor({
    element: body,
    extensions: createRichMarkdownExtensions({ codec }),
    content: encodeRawMarkdownHtmlForRichEditor(source, codec),
    contentType: 'markdown'
  })
  resources.push(() => editor.destroy())
  const rail = railFor('atoms', [anchor('link', 1, 5, 21), anchor('formula', 4, 1, 6)])
  resources.push(installRichMarkdownAnchors(editor, root, source, rail, { current: null }))
  expect(body.querySelector('.inline-chat-anchor-highlight-active')?.textContent).toContain('Alias')
  expect(body.querySelectorAll('[data-inline-chat-block-anchor]')).toHaveLength(1)
  expect(body.querySelector('p[data-inline-chat-block-anchor]')).toBeNull()
})

it('retains the other pane’s exact cross-node ranges and active occurrence on disposal', async () => {
  const ranges = highlightRegistry()
  const first = preview()
  const second = preview()
  const source = 'abc abc **中文**'
  const markup =
    '<p data-source-line="1" data-source-end-line="1">abc abc <strong>中文</strong></p>'
  first.body.innerHTML = markup
  second.body.innerHTML = markup
  const anchors = [anchor('second', 1, 5, 8), anchor('span', 1, 1, 13)]
  const left = railFor('left', anchors)
  const right = railFor('right', anchors)
  const dispose = installMarkdownPreviewAnchors(first.root, first.body, source, left, {
    current: null
  })
  resources.push(
    installMarkdownPreviewAnchors(second.root, second.body, source, right, { current: null })
  )
  expect(ranges('').map(String)).toEqual(['abc abc 中文', 'abc abc 中文'])
  expect(ranges('-active').map((range) => range.startOffset)).toEqual([4, 4])
  expect(first.body.innerHTML).toBe(markup)
  const badge = first.root.querySelector<HTMLButtonElement>('button[data-orca-export-hide="true"]')!
  expect(badge.dataset.inlineChatAnchorIds).toBe('second,span')
  dispose()
  expect(ranges('-active')).toHaveLength(1)
  expect(second.body.contains(ranges('')[0].startContainer)).toBe(true)
  expect(await reveal(left, anchors[0])).toBeNull()
  expect(await reveal(right, anchors[0])).toEqual({ handled: true })
})

it('awaits virtual mount, replaces detached ranges on remount and removes them on eviction', async () => {
  const ranges = highlightRegistry()
  const { root, body } = preview()
  const rail = railFor('virtual', [anchor('last', 3, 1, 7)])
  const row =
    '<div data-preview-block-loaded="true" data-preview-block-source-line="3" data-preview-block-source-end-line="3"><p data-source-line="3" data-source-end-line="3">target</p></div>'
  const navigation = {
    current: { anchor: () => false, search: () => {}, sourceLine: (line: number) => line === 3 }
  }
  const shared = createMarkdownPreviewBlockReveal()
  const before = installMarkdownPreviewAnchors(
    root,
    body,
    'first\n\ntarget',
    { ...rail, activeAnchorId: null },
    navigation,
    shared
  )
  const pending = reveal(rail, rail.anchors[0])
  before()
  resources.push(
    shared.cancel,
    installMarkdownPreviewAnchors(root, body, 'first\n\ntarget', rail, navigation, shared)
  )
  body.innerHTML = row
  expect(await pending).toEqual({ handled: true })
  const original = ranges('-active')[0].startContainer
  const replace = (html: string) =>
    new Promise<void>((resolve) => {
      const observer = new MutationObserver(() => {
        observer.disconnect()
        resolve()
      })
      observer.observe(body, { childList: true })
      body.innerHTML = html
    })
  await replace(row)
  expect(ranges('-active')[0].startContainer).not.toBe(original)
  expect(ranges('-active').map(String)).toEqual(['target'])
  await replace('')
  expect(ranges('-active')).toHaveLength(0)
  expect(root.querySelector('button')).toBeNull()
})

it('uses block borders for generated math, mermaid and footnotes and for browsers without Highlights', () => {
  const ranges = highlightRegistry()
  const { root, body } = preview()
  body.innerHTML =
    '<span class="katex-display">x</span><div class="code-block-wrapper-diagram"><svg></svg></div><p data-source-line="9" data-source-end-line="9">text<sup>1</sup></p>'
  const source = '$$\nx\n$$\n\n```mermaid\ngraph TD\n```\n\ntext[^1]\n\n[^1]: footnote'
  const rail = railFor('preview', [
    anchor('math', 2, 1, 2),
    anchor('diagram', 6, 1, 6),
    anchor('ref', 9, 5, 9)
  ])
  const dispose = installMarkdownPreviewAnchors(root, body, source, rail, { current: null })
  expect(
    [...body.children].map((node) => node.getAttribute('data-inline-chat-block-anchor'))
  ).toEqual(['active', 'anchored', 'anchored'])
  expect(root.querySelectorAll('button[data-orca-export-hide]')).toHaveLength(3)
  expect(ranges('')).toHaveLength(0)
  dispose()
  expect(body.querySelector('[data-inline-chat-block-anchor]')).toBeNull()
  vi.stubGlobal('Highlight', undefined)
  body.innerHTML = '<p data-source-line="1">text</p>'
  resources.push(
    installMarkdownPreviewAnchors(
      root,
      body,
      'text',
      railFor('fallback', [anchor('one', 1, 1, 5)]),
      { current: null }
    )
  )
  expect(body.firstElementChild?.getAttribute('data-inline-chat-block-anchor')).toBe('active')
})

function renderedPreview(content: string, anchors: ResolvedInlineAnchor[]) {
  const rail = railFor('rendered', anchors)
  const { container } = render(
    createElement(MarkdownPreview, {
      content,
      filePath: '/repo/book.md',
      scrollCacheKey: 'rendered'
    })
  )
  const root = container.querySelector<HTMLElement>('.markdown-preview')!
  const body = root.querySelector<HTMLElement>('.markdown-body')!
  resources.push(installMarkdownPreviewAnchors(root, body, content, rail, { current: null }))
  return { root, body, rail }
}

function span(
  startLine: number,
  startCol: number,
  endLine: number,
  endCol: number
): ResolvedInlineAnchor {
  return {
    ...anchor('span', startLine, startCol, endCol),
    resolution: {
      kind: 'anchored',
      currentStartLine: startLine,
      currentStartCol: startCol,
      currentEndLine: endLine,
      currentEndCol: endCol
    }
  }
}

it('rejects an unowned gap in a generated virtual footnote section and routes past blank boundaries', async () => {
  const ranges = highlightRegistry()
  const tail = Array.from({ length: 120 }, (_, index) => `target${index}`).join('\n\n')
  const source = `---\ntitle: test\n---\n\nfirst[^n] second[^m]\n\n[^n]: One\n\nnot a footnote\n\n[^m]: Two\n\n${tail}`
  const parsed = parseMarkdownPreviewDocument(source).document
  expect(parsed.blocks[122]).toMatchObject({ sourceLine: 7, sourceEndLine: 11 })
  expect(parsed.blocks[1]).toMatchObject({ sourceLine: 9, sourceEndLine: 9 })
  const { root, body } = preview()
  const aggregate =
    '<div data-preview-block-loaded="true" data-preview-block-source-line="7" data-preview-block-source-end-line="11" data-preview-block-source-exact="false"><section data-footnotes><p data-source-line="7">One</p><p data-source-line="11">Two</p></section></div>'
  body.innerHTML = aggregate
  const ordinary = anchor('paragraph', 9, 1, 15)
  const acrossBlank = span(8, 1, 9, 15)
  const rail = railFor('virtual', [ordinary, acrossBlank])
  const routes: number[] = []
  const navigation = {
    current: {
      anchor: () => false,
      search: () => {},
      sourceLine: (line: number) => {
        const row = previewSourceRow(parsed, line)
        routes.push(row)
        return row === 1
      }
    }
  }
  resources.push(installMarkdownPreviewAnchors(root, body, source, rail, navigation))
  expect(root.querySelector('button,[data-inline-chat-block-anchor]')).toBeNull()
  expect(ranges('-active')).toHaveLength(0)
  const first = reveal(rail, ordinary)
  expect(routes).toEqual([1])
  const second = reveal(rail, acrossBlank)
  expect(routes).toEqual([1, 1])
  expect(await first).toMatchObject({ handled: false })
  body.innerHTML = `<p data-source-line="9">not a footnote</p>${aggregate}`
  expect(await second).toEqual({ handled: true })
  expect(ranges('-active').map(String)).toEqual(['not a footnote'])
  expect(root.querySelector('[data-inline-chat-block-anchor]')).toBeNull()
  expect(root.querySelector('button')?.dataset.inlineChatAnchorIds).toBe('paragraph,span')
})

it('does not attribute the empty EOL boundary to the preceding paragraph', async () => {
  const ranges = highlightRegistry()
  const selected = span(1, 6, 3, 5)
  const { root, body, rail } = renderedPreview('first\n\nlast', [selected])
  expect(body.querySelector('[data-inline-chat-block-anchor]')).toBeNull()
  expect(ranges('-active').map(String)).toEqual(['last'])
  expect(root.querySelectorAll('button[data-inline-chat-glyph-badge]')).toHaveLength(1)
  expect(await reveal(rail, selected)).toEqual({ handled: true })
})

it('routes a real virtual preview from the final footnotes to the intervening paragraph', async () => {
  const ranges = highlightRegistry()
  const tail = Array.from({ length: 120 }, (_, index) => `target${index}`).join('\n\n')
  const content = `---\ntitle: ${'z'.repeat(615000)}\n---\n\nfirst[^n] second[^m]\n\n[^n]: One\n\nnot a footnote\n\n[^m]: Two\n\n${tail}`
  const item = anchor('gap', 9, 1, 15)
  const { worktreeId } = seed(content, [item])
  const engine = new MarkdownPreviewDocumentEngine()
  vi.stubGlobal(
    'Worker',
    class {
      onmessage?: (event: MessageEvent) => void
      terminate() {}
      postMessage(request: MarkdownPreviewWorkerRequest) {
        const { id, type } = request
        if (type === 'load' || type === 'blocks') {
          const data =
            type === 'load'
              ? { id, type: 'loaded', document: engine.load(request.content) }
              : { id, type, blocks: engine.blocks(request.indices) }
          this.onmessage?.(new MessageEvent('message', { data }))
        }
      }
    }
  )
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(56)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, 800, 56)
  )
  const { container } = render(
    createElement(MarkdownPreview, {
      content,
      filePath: '/repo/book.md',
      scrollCacheKey: 'long',
      sourceFileId: 'file',
      sourceWorktreeId: worktreeId,
      sourceRelativePath: 'book.md',
      inlineChatViewStateId: 'long',
      inlineChatBaselineText: content
    })
  )
  const root = container.querySelector<HTMLElement>('.markdown-preview')!
  let offset = 0
  Object.defineProperties(root, {
    clientHeight: { value: 240 },
    offsetHeight: { value: 240 },
    offsetWidth: { value: 800 },
    clientWidth: { value: 800 },
    scrollHeight: { value: 6888 },
    scrollTop: {
      get: () => offset,
      set: (value: number) => {
        offset = value
      }
    },
    scrollTo: {
      value: ({ top }: ScrollToOptions) => {
        if (top !== undefined && offset !== top) {
          offset = top
          queueMicrotask(() => root.dispatchEvent(new Event('scroll')))
        }
      }
    }
  })
  await act(async () => {
    await nextFrame()
  })
  await nextFrame()
  expect(ranges('').map(String)).toEqual(['not a footnote'])
  await act(async () => {
    root.scrollTo({ top: 6648 })
  })
  await nextFrame()
  expect(
    root.querySelector('[data-preview-block-index="122"][data-preview-block-loaded]')
  ).not.toBeNull()
  expect(root.querySelector('[data-preview-block-index="1"]')).toBeNull()
  expect(
    root.querySelector('[data-inline-chat-block-anchor],[data-inline-chat-glyph-badge]')
  ).toBeNull()
  let result: ReturnType<typeof reveal> | undefined
  await act(async () => {
    result = reveal(railFor('long', [item]), item)
  })
  expect(await result).toEqual({ handled: true })
  expect(root.querySelector('[data-preview-block-index="1"]')).not.toBeNull()
  expect(ranges('').map(String)).toEqual(['not a footnote'])
})

it('keeps tight parent text separate from nested list items and owns the details summary', () => {
  const ranges = highlightRegistry()
  const source = '- parent\n  - child\n\n<details>\n<summary>Top</summary>\n\ncontent\n\n</details>'
  const { body } = renderedPreview(source, [
    anchor('parent', 1, 3, 9),
    anchor('child', 2, 5, 10),
    anchor('summary', 5, 10, 13)
  ])
  expect(ranges('-active').map(String)).toEqual(['parent'])
  expect(ranges('').map(String)).toEqual(['child'])
  expect(body.querySelector('summary')?.dataset.inlineChatBlockAnchor).toBe('anchored')
  expect(body.querySelector('li[data-inline-chat-block-anchor]')).toBeNull()
})

it('separates a standalone display formula from a nested formula', () => {
  highlightRegistry()
  const { body, root } = renderedPreview('$$\nx\n$$\n\n> $$\n> y\n> $$', [
    anchor('top', 2, 1, 2),
    anchor('nested', 6, 3, 4)
  ])
  const displays = body.querySelectorAll('.katex-display')
  expect(displays).toHaveLength(2)
  expect(displays[0].closest('[data-inline-chat-block-anchor="active"]')).not.toBeNull()
  expect(displays[1].closest('[data-inline-chat-block-anchor="anchored"]')).not.toBeNull()
  expect(root.querySelectorAll('[data-inline-chat-glyph-badge]')).toHaveLength(2)
})

function activatePanels(worktreeId: string) {
  const panes = ['left', 'right']
  useAppStore.setState({
    activeView: 'terminal',
    activeWorkspaceKey: null,
    activeWorktreeId: worktreeId,
    activeGroupIdByWorktree: { [worktreeId]: 'left' },
    groupsByWorktree: {
      [worktreeId]: panes.map((id) =>
        makeTabGroup({ id, worktreeId, activeTabId: id, tabOrder: [id] })
      )
    },
    unifiedTabsByWorktree: {
      [worktreeId]: panes.map((id) =>
        makeUnifiedTab({ id, worktreeId, groupId: id, entityId: 'file', contentType: 'editor' })
      )
    }
  })
}

function changeThread(liveState: 'working' | 'idle') {
  const threadId = FIXTURE_ANCHORED_COMMIT.threads[1].threadId
  act(() =>
    useAppStore.setState((state) => ({
      inlineChatFileResolutions: patchThreadLiveStateInResolutions(
        state.inlineChatFileResolutions,
        LOCAL_EXECUTION_HOST_ID,
        { anchorId: 'text', threadId, liveState }
      )
    }))
  )
}

function mountPane(viewStateId: string, fileId = 'file') {
  const { root, body } = preview()
  body.innerHTML = '<img><p data-source-line="1">text</p>'
  const rootRef = { current: root }
  const bodyRef = { current: body }
  const navigation = { current: null }
  root.addEventListener('focusin', () => useAppStore.getState().focusGroup('wt-hook', viewStateId))
  renderHook(() =>
    useMarkdownPreviewInlineChatAnchors(
      {
        fileId,
        viewStateId,
        surfaceKind: 'markdown-preview',
        relativePath: 'book.md',
        worktreeId: 'wt-hook',
        baselineText: 'text',
        liveText: 'text'
      },
      rootRef,
      bodyRef,
      navigation
    )
  )
  return { root, body, button: root.querySelector('button')! }
}

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))

it('retains the pressed badge through layout and state changes and activates only the front pane', async () => {
  const ranges = highlightRegistry()
  const { worktreeId } = seed('text', [anchor('text', 1, 1, 5)])
  activatePanels(worktreeId)
  useAppStore.setState((state) => ({
    openFiles: [...state.openFiles, { ...state.openFiles[0], id: 'same-path' }]
  }))
  const left = mountPane('left')
  const { button, body, root } = mountPane('right')
  const sibling = mountPane('right', 'same-path')
  expect(ranges('')).toHaveLength(3)
  button.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }))
  body.querySelector('img')!.style.width = '40px'
  await nextFrame()
  expect(button.isConnected).toBe(true)
  const dot = button.querySelector('span')
  const count = button.firstChild
  changeThread('working')
  expect(button.dataset.inlineChatPending).toBe('working')
  act(() => button.click())
  expect(document.activeElement).toBe(button)
  expect(root.querySelector('button')).toBe(button)
  expect(button.firstChild).toBe(count)
  expect(button.querySelector('span')).toBe(dot)
  expect(button.dataset.inlineChatActive).toBe('true')
  expect(left.button.dataset.inlineChatActive).toBeUndefined()
  expect(sibling.button.dataset.inlineChatActive).toBeUndefined()
  expect(ranges('-active')).toHaveLength(1)
  act(() => useAppStore.getState().focusGroup(worktreeId, 'left'))
  expect(left.button.dataset.inlineChatActive).toBe('true')
  expect(button.dataset.inlineChatActive).toBeUndefined()
  expect(sibling.button.dataset.inlineChatActive).toBeUndefined()
})

it('repositions an unchanged-size block on upstream media load and expansion without losing focus', async () => {
  const { root, body } = preview()
  body.innerHTML = '<details><img></details><p data-source-line="1">text</p>'
  let top = 60
  body.querySelector('p')!.getBoundingClientRect = () => new DOMRect(0, top, 160, 20)
  resources.push(
    installMarkdownPreviewAnchors(root, body, 'text', railFor('flow', [anchor('text', 1, 1, 5)]), {
      current: null
    })
  )
  const badge = root.querySelector('button')!
  badge.focus()
  expect(badge.style.top).toBe('60px')
  top = 260
  body.querySelector('img')!.dispatchEvent(new Event('load'))
  await nextFrame()
  expect(badge.style.top).toBe('260px')
  top = 390
  body.querySelector('details')!.dispatchEvent(new Event('toggle'))
  await nextFrame()
  expect(badge.style.top).toBe('390px')
  expect(document.activeElement).toBe(badge)
})

it('uses the last verified PM document across pending live updates and a same-source undo flush', async () => {
  const item = anchor('text', 1, 1, 5)
  const { worktreeId } = seed('text', [item])
  activatePanels(worktreeId)
  const { root, body } = preview()
  const editor = new Editor({
    element: body,
    extensions: createRichMarkdownExtensions({ codec: createRichMarkdownEditorCodec() }),
    content: 'text',
    contentType: 'markdown'
  })
  resources.push(() => editor.destroy())
  const rootRef = { current: root }
  const commits: string[] = []
  const props = {
    fileId: 'file',
    viewStateId: 'left',
    worktreeId,
    filePath: '/repo/book.md',
    markdownAnnotationFilePath: 'book.md',
    content: 'text',
    baselineContent: 'text',
    scrollCacheKey: 'rich',
    onContentChange: (text: string) => commits.push(text),
    onSave: () => {},
    onDirtyStateHint: () => {}
  }
  const refs: Parameters<typeof useRichMarkdownPendingSerialization>[0] = {
    fileId: 'file',
    editorRef: { current: editor },
    lastCommittedMarkdownRef: { current: 'text' },
    originalSourceRef: { current: 'text' },
    baseCanonicalRef: { current: 'text' },
    onContentChangeRef: { current: props.onContentChange },
    reconcileRoundTripRef: { current: (value) => value }
  }
  const hook = renderHook(() => {
    const pending = useRichMarkdownPendingSerialization(refs)
    useRichMarkdownInlineChatAnchors(editor, rootRef, props, pending.serializeTimerRef)
    return pending
  })
  const button = root.querySelector('button')!
  act(() => button.click())
  changeThread('working')
  expect(document.activeElement).toBe(button)
  expect(button.dataset.inlineChatPending).toBe('working')
  editor.commands.insertContentAt(1, 'X')
  hook.result.current.serializeTimerRef.current = 12345
  changeThread('idle')
  expect(commits).toEqual([])
  expect(body.textContent).toBe('Xtext')
  expect(root.querySelector('button')).toBeNull()
  expect(body.querySelector('.inline-chat-anchor-highlight-active')).toBeNull()
  editor.commands.undo()
  hook.result.current.flushPendingSerialization()
  expect(commits).toEqual(['text'])
  expect(root.querySelector('button')?.dataset.inlineChatActive).toBe('true')
  expect(body.querySelector('.inline-chat-anchor-highlight-active')?.textContent).toBe('text')
  expect(await reveal(railFor('left', [item]), item)).toEqual({ handled: true })
})

it('centers a tall code block’s inline range only after expansion and virtual layout settlement', async () => {
  const ranges = highlightRegistry()
  const { root, body } = preview()
  const code = Array.from({ length: 200 }, (_, index) => `row ${index + 1}`).join('\n')
  const source = `\`\`\`txt\n${code}\n\`\`\``
  body.innerHTML = `<details data-preview-block-settled="false"><pre data-source-line="1" data-source-end-line="202">${code}</pre></details>`
  root.getBoundingClientRect = () => new DOMRect(0, 40, 800, 240)
  root.scrollTop = 20
  vi.spyOn(Range.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 4020, 50, 20))
  const item = anchor('last', 201, 1, 8)
  const rail = railFor('tall', [item])
  resources.push(
    installMarkdownPreviewAnchors(root, body, source, rail, {
      current: { anchor: () => false, sourceLine: () => false, search: () => {} }
    })
  )
  expect(ranges('-active').map(String)).toEqual(['row 200'])
  const outcome = reveal(rail, item)
  const details = body.querySelector('details')!
  expect(details.open).toBe(true)
  await nextFrame()
  expect(root.scrollTop).toBe(20)
  details.dataset.previewBlockSettled = 'true'
  expect(await outcome).toEqual({ handled: true })
  expect(root.scrollTop).toBe(3890)
})
