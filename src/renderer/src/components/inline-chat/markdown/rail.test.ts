// @vitest-environment happy-dom
import { Editor } from '@tiptap/core'
import { createElement } from 'react'
import { act, cleanup, fireEvent, render, renderHook } from '@testing-library/react'
import { TooltipProvider } from '@/components/ui/tooltip'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LOCAL_EXECUTION_HOST_ID as hostId } from '../../../../../shared/execution-host/execution-host'
import { useAppStore } from '@/store/index'
import { makeTabGroup, makeUnifiedTab } from '@/store/slices/tabs/tab-group.test-fixture'
import * as patches from '@/store/slices/inline-chat/inline-chat-resolution-patches'
import { buildInlineChatFileResolutionKey } from '@/store/slices/inline-chat/inline-chat-store-keys'
import { createRichMarkdownEditorCodec } from '../../editor/rich-markdown/document/rich-markdown-source-transport'
import * as viewport from '../../editor/markdown-preview/viewport/VirtualMarkdownPreviewBody'
import { parseMarkdownPreviewDocument } from '../../editor/markdown-preview/document-worker/markdown-preview-document-tree'
import { MarkdownPreviewDocumentEngine } from '../../editor/markdown-preview/document-worker/markdown-preview-document-engine'
import MarkdownPreview from '../../editor/markdown-preview/surface/MarkdownPreview'
import { readDomMarkdownPreviewInlineChatSelection } from '../../editor/agent-selection/markdown-surface-selection-readers'
import { useRichMarkdownPendingSerialization } from '../../editor/rich-markdown/document/useRichMarkdownPendingSerialization'
import { encodeRawMarkdownHtmlForRichEditor } from '../../editor/rich-markdown/raw-source/raw-markdown-html'
import { createRichMarkdownExtensions } from '../../editor/rich-markdown/schema/rich-markdown-extensions'
import * as fixture from '../inline-chat-drawer-data.test-fixture'
import { computeMutableInlineChatBaselineKey } from '../inline-chat-drawer-baseline-state'
import * as loads from '../inline-chat-drawer-load-coordinator'
import { buildInlineChatRevealAnchorRequest } from '../inline-chat-reveal-contract'
import { revealInlineChatAnchorViaRegisteredSurface } from '../inline-chat-surface-registry'
import * as previewChat from '../surfaces/use-markdown-preview-inline-chat-anchors'
import * as richChat from '../surfaces/use-rich-markdown-inline-chat-anchors'
import { useMarkdownRail, type MarkdownRail } from './rail'

const [installPreview, state] = [previewChat.installMarkdownPreviewAnchors, useAppStore.getState]
type Anchor = MarkdownRail['anchors'][number]
const { FIXTURE_ANCHORED_COMMIT, NARROW_HEADER_FIXTURE_STORE: store } = fixture
const pane = { fileId: 'file', surfaceKind: 'markdown-preview' } as const
const file = { ...fixture.NARROW_HEADER_FILE, id: 'file', isDirty: true }
const { worktreeId, relativePath: path, id: sourceFileId } = file
const [target, initial] = [{ kind: 'working-tree', headSha: null } as const, state()]
const [ref, noNav, list] = [<V>(c: V) => ({ current: c }), { current: null }, <T>(...a: T[]) => a]
const [highlights, resources] = [new Map<string, Set<Range>>(), list<() => void>()]
const ranges = (name: string) => Array.from(highlights.get(`orca-inline-chat${name}`) ?? [])
const scrollSpy = () => vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mock.contexts
const rectSpy = (y: number, w = 100) =>
  vi.spyOn(Range.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, y, w, 20))
afterEach(() => {
  cleanup()
  resources.splice(0).forEach((dispose) => dispose())
  loads.clearInlineChatLoadCoordinatorForTests()
  useAppStore.setState(initial, true)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

function anchor(anchorId: string, line: number, start: number, end: number, last = line) {
  const lines = { kind: 'anchored' as const, currentStartLine: line, currentEndLine: last }
  const resolution = { ...lines, currentStartCol: start, currentEndCol: end }
  return { ...FIXTURE_ANCHORED_COMMIT, anchorId, resolution }
}

function railFor(viewStateId: string, anchors: Anchor[]): MarkdownRail {
  return { ...pane, viewStateId, anchors, activeAnchorId: anchors[0].anchorId, open: vi.fn() }
}

function reveal(rail: MarkdownRail, anchor: Anchor) {
  const request = { ...file, ...rail, anchor, side: null, viewTarget: target }
  return revealInlineChatAnchorViaRegisteredSurface(buildInlineChatRevealAnchorRequest(request))
}

beforeEach(() => {
  highlights.clear()
  vi.stubGlobal('Highlight', Set)
  vi.stubGlobal('CSS', { ...CSS, highlights })
})

function preview(markup = '') {
  const root = Object.assign(document.createElement('div'), { innerHTML: `<div>${markup}</div>` })
  return { root: document.body.appendChild(root), body: root.querySelector('div')! }
}
const nav = (f: (l: number) => boolean) => ref({ anchor: () => false, search() {}, sourceLine: f })
const tail = Array.from({ length: 120 }, (_, index) => `target${index}`).join('\n\n')
const prefix = `---\ntitle: ${'z'.repeat(615000)}\n---\n\n`

function rich(body: HTMLElement, source: string) {
  const codec = createRichMarkdownEditorCodec()
  const extensions = createRichMarkdownExtensions({ codec })
  const content = encodeRawMarkdownHtmlForRichEditor(source, codec)
  const editor = new Editor({ element: body, extensions, content, contentType: 'markdown' })
  resources.push(() => editor.destroy())
  return editor
}

const baseline = '---\ntitle: test\n---\n\n> [!NOTE]\n> 你好 **你好**\n\n```mermaid\ngraph TD\n```'
const liveText = baseline.replace('> [!NOTE]', 'new paragraph\n\n> [!NOTE]')

function seed(source: string, anchored: Anchor[]) {
  const [ready] = Object.values(store.inlineChatFileResolutions)
  const request = { ...ready.request, worktree: `id:${worktreeId}` }
  const key = buildInlineChatFileResolutionKey(request)
  const result = { ...ready.result, anchored, unanchored: [] }
  const resolveInlineChatFile = vi.fn(async () => result)
  const disk = { viewTarget: request.viewTarget, baselineText: source, diskSignature: undefined }
  loads.recordResolvedInlineChatBaseline(key, computeMutableInlineChatBaselineKey(disk))
  const inlineChatFileResolutions = { [key]: { ...ready, key, request, result } }
  const seeded = { ...store, openFiles: [file], inlineChatFileResolutions, resolveInlineChatFile }
  useAppStore.setState({ ...seeded, activeWorktreeId: null, activeFileId: null })
  return { key, calls: resolveInlineChatFile.mock.calls }
}

it('shares a reconciled file resolution, projects dirty lines into the live rich document and opens the grouped thread without moving the selection', async () => {
  const items = [anchor('second', 6, 8, 10), anchor('first', 6, 3, 5), anchor('diagram', 9, 1, 6)]
  const { key, calls } = seed(baseline, items)
  const owner = { ...file, ...pane, viewStateId: 'rich', surfaceKind: 'rich-markdown' } as const
  const props = { ...owner, baselineText: baseline, liveText }
  const hook = renderHook((disabled: boolean = false) => useMarkdownRail({ ...props, disabled }))
  const [{ root, body }, rail] = [preview(), { ...hook.result.current, activeAnchorId: 'second' }]
  expect(rail.anchors.map((item) => item.resolution)).toMatchObject([
    { currentStartLine: 8 },
    { currentStartLine: 8 },
    { currentStartLine: 11 }
  ])
  const editor = rich(body, liveText.split('---\n').at(-1)!.trim())
  editor.commands.setTextSelection({ from: 2, to: 6 })
  const selection = editor.state.selection.toJSON()
  resources.push(richChat.installRichMarkdownAnchors(editor, root, liveText, rail, noNav))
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
  const [source, { root, body }] = ['See [[target|Alias]]\n\n$$\nx + y\n$$', preview()]
  const rail = railFor('atoms', [anchor('link', 1, 5, 21), anchor('formula', 4, 1, 6)])
  resources.push(richChat.installRichMarkdownAnchors(rich(body, source), root, source, rail, noNav))
  expect(body.querySelector('.inline-chat-anchor-highlight-active')?.textContent).toContain('Alias')
  expect(body.querySelectorAll('[data-inline-chat-block-anchor]')).toHaveLength(1)
  expect(body.querySelector('p[data-inline-chat-block-anchor]')).toBeNull()
})

it('retains the other pane’s exact cross-node ranges and active occurrence on disposal', async () => {
  const source = 'abc abc **中文**'
  const markup =
    '<p data-source-line="1" data-source-end-line="1">abc abc <strong>中文</strong></p>'
  const [first, second] = [preview(markup), preview(markup)]
  const anchors = [anchor('second', 1, 5, 8), anchor('span', 1, 1, 13)]
  const [left, right] = [railFor('left', anchors), railFor('right', anchors)]
  const dispose = installPreview(first.root, first.body, source, left, noNav)
  resources.push(installPreview(second.root, second.body, source, right, noNav))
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
  const [{ root, body }, rail] = [preview(), railFor('virtual', [anchor('last', 3, 1, 7)])]
  const row =
    '<div data-preview-block-loaded="true" data-preview-block-source-line="3" data-preview-block-source-end-line="3"><p data-source-line="3" data-source-end-line="3">target</p></div>'
  const [navigation, shared] = [nav((l) => l === 3), viewport.createMarkdownPreviewBlockReveal()]
  const [inactive, text] = [{ ...rail, activeAnchorId: null }, 'first\n\ntarget']
  const before = installPreview(root, body, text, inactive, navigation, shared)
  const [pending] = [reveal(rail, rail.anchors[0]), before()]
  resources.push(shared.cancel, installPreview(root, body, text, rail, navigation, shared))
  body.innerHTML = row
  expect(await pending).toEqual({ handled: true })
  const original = ranges('-active')[0].startContainer
  body.innerHTML = row
  await nextFrame()
  expect(ranges('-active')[0].startContainer).not.toBe(original)
  expect(ranges('-active').map(String)).toEqual(['target'])
  body.replaceChildren()
  await nextFrame()
  expect(ranges('-active')).toHaveLength(0)
  expect(root.querySelector('button')).toBeNull()
})

it('uses block borders for generated math, mermaid and footnotes and for browsers without Highlights', () => {
  const { root, body } = preview(
    '<span data-source-line="1" data-source-end-line="3" class="katex-display">x</span><div data-source-line="5" data-source-end-line="7" class="code-block-wrapper-diagram"><svg></svg></div><p data-source-line="9" data-source-end-line="9">text<sup>1</sup></p>'
  )
  const source = '$$\nx\n$$\n\n```mermaid\ngraph TD\n```\n\ntext[^1]\n\n[^1]: footnote'
  const items = [anchor('math', 2, 1, 2), anchor('diagram', 6, 1, 6), anchor('ref', 9, 5, 9)]
  const dispose = installPreview(root, body, source, railFor('preview', items), noNav)
  expect(
    [...body.children].map((node) => node.getAttribute('data-inline-chat-block-anchor'))
  ).toEqual(['active', 'anchored', 'anchored'])
  expect(root.querySelectorAll('button[data-orca-export-hide]')).toHaveLength(3)
  expect(ranges('')).toHaveLength(0)
  dispose()
  expect(body.querySelector('[data-inline-chat-block-anchor]')).toBeNull()
  vi.stubGlobal('Highlight', undefined)
  body.innerHTML = '<p data-source-line="1">text</p>'
  const fallback = railFor('fallback', [anchor('one', 1, 1, 5)])
  resources.push(installPreview(root, body, 'text', fallback, noNav))
  expect(body.firstElementChild?.getAttribute('data-inline-chat-block-anchor')).toBe('active')
})

function renderedPreview(content: string, anchors: Anchor[]) {
  const [rail, root] = [railFor('rendered', anchors), renderMd(content, 'rendered')]
  const body = root.querySelector<HTMLElement>('.markdown-body')!
  return { root, body, rail, _: resources.push(installPreview(root, body, content, rail, noNav)) }
}

it('rejects an unowned gap in a generated virtual footnote section and routes past blank boundaries', async () => {
  const source = `---\ntitle: test\n---\n\nfirst[^n] second[^m]\n\n[^n]: One\n\nnot a footnote\n\n[^m]: Two\n\n${tail}`
  const parsed = parseMarkdownPreviewDocument(source).document
  expect(parsed.blocks[122]).toMatchObject({ sourceLine: 7, sourceEndLine: 11 })
  expect(parsed.blocks[122].sourceSpans).toEqual([
    [7, 7],
    [11, 11]
  ])
  expect(parsed.blocks[1]).toMatchObject({ sourceLine: 9, sourceEndLine: 9 })
  const aggregate =
    '<div data-preview-block-loaded="true" data-preview-block-source-line="7" data-preview-block-source-end-line="11" data-preview-block-source-exact="false"><section data-footnotes><p data-source-line="7">One</p><p data-source-line="11">Two</p></section></div>'
  const { root, body } = preview(aggregate)
  const [ordinary, acrossBlank] = [anchor('paragraph', 9, 1, 15), anchor('span', 8, 1, 15, 9)]
  const [rail, routes] = [railFor('virtual', [ordinary, acrossBlank]), list<number>()]
  const hit = (l: number) =>
    !!routes.push(viewport.previewSourceRow(parsed, l)) && routes.at(-1) === 1
  resources.push(installPreview(root, body, source, rail, nav(hit)))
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
  const selected = anchor('span', 1, 6, 5, 3)
  const { root, body, rail } = renderedPreview('first\n\nlast', [selected])
  expect(body.querySelector('[data-inline-chat-block-anchor]')).toBeNull()
  expect(ranges('-active').map(String)).toEqual(['last'])
  expect(root.querySelectorAll('button[data-inline-chat-glyph-badge]')).toHaveLength(1)
  expect(await reveal(rail, selected)).toEqual({ handled: true })
})

function renderMd(content: string, scrollCacheKey: string, options = {}) {
  const props = { content, scrollCacheKey, filePath: file.filePath, ...options }
  const { container } = render(createElement(MarkdownPreview, props), { wrapper: TooltipProvider })
  return container.querySelector<HTMLElement>('.markdown-preview')!
}
function connectedPreview(content: string, items: Anchor[], markdownAnnotationsEnabled = false) {
  seed(content, items)
  const p = { sourceFileId, sourceWorktreeId: worktreeId, sourceRelativePath: path }
  const opts = { ...p, inlineChatViewStateId: 'long', inlineChatBaselineText: content }
  return renderMd(content, items[0]?.anchorId ?? content, { ...opts, markdownAnnotationsEnabled })
}
const mount = (virtual: boolean, src: string, items: Anchor[], review = false) =>
  virtual ? virtualPreview(src, items, undefined, review) : connectedPreview(src, items, review)
async function scrollTo(root: HTMLElement, top: number) {
  await act(async () => root.scrollTo({ top }))
  await nextFrame()
}
async function virtualPreview(content: string, items: Anchor[], writes?: number[], review = false) {
  const engine = new MarkdownPreviewDocumentEngine()
  let [height, offset] = [0, 0]
  class W {
    onmessage?: (e: MessageEvent) => void
    terminate() {}
    postMessage(r: { id: number; type: string; content?: string; indices?: number[] }) {
      const d = r.type === 'load' ? engine.load(r.content ?? '') : null
      height = d ? d.blocks.length * 56 : height
      const b = r.type === 'blocks' ? engine.blocks(r.indices ?? []) : []
      const m = d ? { type: 'loaded', document: d } : { type: r.type, blocks: b }
      this.onmessage?.(new MessageEvent('message', { data: { id: r.id, ...m } }))
    }
  }
  vi.stubGlobal('Worker', W)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(56)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, 800, 56)
  )
  const root = connectedPreview(content, items, review)
  const set = (value: number) => {
    const next = Math.max(0, Math.min(value, height - 240))
    if (next !== offset && !writes) {
      queueMicrotask(() => root.dispatchEvent(new Event('scroll')))
    }
    offset = next
    writes?.push(offset)
  }
  const box = { clientHeight: { value: 240 }, clientWidth: { value: 800 } }
  const size = { ...box, offsetHeight: box.clientHeight, offsetWidth: box.clientWidth }
  const scrollTop = { get: () => offset, set }
  Object.defineProperties(root, { ...size, scrollHeight: { get: () => height }, scrollTop })
  await act(nextFrame)
  await nextFrame()
  return root
}

it('routes a real virtual preview from the final footnotes to the intervening paragraph', async () => {
  const item = anchor('gap', 9, 1, 15)
  const root = await virtualPreview(notes('not a footnote'), [item])
  expect(ranges('').map(String)).toEqual(['not a footnote'])
  await scrollTo(root, 6648)
  expect(
    root.querySelector('[data-preview-block-index="122"][data-preview-block-loaded]')
  ).not.toBeNull()
  expect(root.querySelector('[data-preview-block-index="1"]')).toBeNull()
  expect(
    root.querySelector('[data-inline-chat-block-anchor],[data-inline-chat-glyph-badge]')
  ).toBeNull()
  const result = reveal(railFor('long', [item]), item)
  expect(await result).toEqual({ handled: true })
  expect(root.querySelector('[data-preview-block-index="1"]')).not.toBeNull()
  expect(ranges('').map(String)).toEqual(['not a footnote'])
})

it('keeps tight parent text separate from nested list items and owns the details summary', () => {
  const source = '- parent\n  - child\n\n<details>\n<summary>Top</summary>\n\ncontent\n\n</details>'
  const items = [anchor('parent', 1, 3, 9), anchor('child', 2, 5, 10), anchor('summary', 5, 10, 13)]
  const { body } = renderedPreview(source, items)
  expect(ranges('-active').map(String)).toEqual(['parent'])
  expect(ranges('').map(String)).toEqual(['child'])
  expect(body.querySelector('summary')?.dataset.inlineChatBlockAnchor).toBe('anchored')
  expect(body.querySelector('li[data-inline-chat-block-anchor]')).toBeNull()
})

it('separates a standalone display formula from a nested formula', () => {
  const items = [anchor('top', 2, 1, 2), anchor('nested', 6, 3, 4)]
  const { body, root } = renderedPreview('$$\nx\n$$\n\n> $$\n> y\n> $$', items)
  const displays = body.querySelectorAll('.katex-display')
  expect(displays).toHaveLength(2)
  expect(displays[0].closest('[data-inline-chat-block-anchor="active"]')).not.toBeNull()
  expect(displays[1].closest('[data-inline-chat-block-anchor="anchored"]')).not.toBeNull()
  expect(root.querySelectorAll('[data-inline-chat-glyph-badge]')).toHaveLength(2)
})

function activatePanels(items: Anchor[]) {
  seed('text', items)
  const [panes, at] = [['left', 'right'], <Value>(value: Value) => ({ [worktreeId]: value })]
  const group = (id: string) => makeTabGroup({ id, worktreeId, activeTabId: id, tabOrder: [id] })
  const tab = { worktreeId, entityId: 'file', contentType: 'editor' } as const
  const tabs = panes.map((id) => makeUnifiedTab({ ...tab, id, groupId: id }))
  const active = { activeWorktreeId: worktreeId, activeGroupIdByWorktree: at('left') }
  const groups = { groupsByWorktree: at(panes.map(group)), unifiedTabsByWorktree: at(tabs) }
  useAppStore.setState({ ...active, ...groups, activeView: 'terminal', activeWorkspaceKey: null })
}

function changeThread(liveState: 'working' | 'idle') {
  const { threadId } = FIXTURE_ANCHORED_COMMIT.threads[1]
  const patch = { anchorId: 'text', threadId, liveState }
  setResolutions(patches.patchThreadLiveStateInResolutions(entries(), hostId, patch))
}

const entries = () => state().inlineChatFileResolutions
const setResolutions = (r: typeof initial.inlineChatFileResolutions, ok = true) =>
  ok && act(() => useAppStore.setState({ inlineChatFileResolutions: r }))

function mountPane(viewStateId: string, fileId = 'file') {
  const { root, body } = preview('<img><p data-source-line="1">text</p>')
  const [rootRef, bodyRef] = [ref(root), ref(body)]
  const props = { ...pane, ...file, fileId, viewStateId, baselineText: 'text', liveText: 'text' }
  root.addEventListener('focusin', () => initial.focusGroup(file.worktreeId, viewStateId))
  renderHook(() => previewChat.useMarkdownPreviewInlineChatAnchors(props, rootRef, bodyRef, noNav))
  return { root, body, button: root.querySelector('button')! }
}

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))

it('retains the pressed badge through layout and state changes and activates only the front pane', async () => {
  activatePanels([anchor('text', 1, 1, 5)])
  useAppStore.setState({ openFiles: [file, { ...file, id: 'same-path' }] })
  const [left, sibling] = [mountPane('left'), mountPane('right', 'same-path')]
  const { button, body, root } = mountPane('right')
  expect(ranges('')).toHaveLength(3)
  button.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }))
  body.querySelector('img')!.style.width = '40px'
  await nextFrame()
  expect(button.isConnected).toBe(true)
  const [dot, count] = [button.querySelector('span'), button.firstChild]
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
  const { root, body } = preview('<details><img></details><p data-source-line="1">text</p>')
  let top = 60
  body.querySelector('p')!.getBoundingClientRect = () => new DOMRect(0, top, 160, 20)
  const rail = railFor('flow', [anchor('text', 1, 1, 5)])
  resources.push(installPreview(root, body, 'text', rail, noNav))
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
  const [item, { root, body }, commits] = [anchor('text', 1, 1, 5), preview(), list<string>()]
  const [editor, rootRef] = [rich(body, 'text'), ref(root), activatePanels([item])]
  const onContentChange = (value: string) => commits.push(value)
  const base = { ...file, fileId: file.id, viewStateId: 'left', scrollCacheKey: 'rich' }
  const text = { content: 'text', baselineContent: 'text', markdownAnnotationFilePath: path }
  const props = { ...base, ...text, onContentChange, onSave: vi.fn(), onDirtyStateHint: vi.fn() }
  const r = { fileId: file.id, editorRef: ref(editor), originalSourceRef: ref('text') }
  const c = { onContentChangeRef: ref(onContentChange), reconcileRoundTripRef: ref(String) }
  const refs = { ...r, ...c, baseCanonicalRef: ref('text'), lastCommittedMarkdownRef: ref('text') }
  const hook = renderHook(() => {
    const pending = useRichMarkdownPendingSerialization(refs)
    richChat.useRichMarkdownInlineChatAnchors(editor, rootRef, props, pending.serializeTimerRef)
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
  const [{ root, body }, item] = [preview(), anchor('last', 201, 1, 8)]
  const code = Array.from({ length: 200 }, (_, index) => `row ${index + 1}`).join('\n')
  const [rail, source] = [railFor('tall', [item]), `\`\`\`txt\n${code}\n\`\`\``]
  body.innerHTML = `<details data-preview-block-settled="false"><pre data-source-line="1" data-source-end-line="202">${code}</pre></details>`
  Object.assign(root, { scrollTop: 20, getBoundingClientRect: () => new DOMRect(0, 40, 800, 240) })
  const [navigation] = [nav(() => false), rectSpy(4020, 50)]
  resources.push(installPreview(root, body, source, rail, navigation))
  expect(ranges('-active').map(String)).toEqual(['row 200'])
  const [outcome, details] = [reveal(rail, item), body.querySelector('details')!]
  expect(details.open).toBe(true)
  await nextFrame()
  expect(root.scrollTop).toBe(20)
  details.dataset.previewBlockSettled = 'true'
  expect(await outcome).toEqual({ handled: true })
  expect(root.scrollTop).toBe(3890)
})

it('keeps invalid, quoted and details display math associated with their own threads', async () => {
  const content =
    '$$\n\\frac{\n$$\n\n> $$\n> z\n> $$\n\n<details>\n<summary>Top</summary>\n\n$$\ny\n$$\n\n</details>'
  const items = [anchor('bad', 2, 1, 7), anchor('quote', 6, 3, 4), anchor('inside', 13, 1, 2)]
  const [root, seen] = [connectedPreview(content, items), scrollSpy()]
  const formulas = root.querySelectorAll('.katex-error,.katex-display')
  expect(formulas).toHaveLength(3)
  for (const [index, item] of items.entries()) {
    expect(await reveal(railFor('long', items), item)).toEqual({ handled: true })
    expect(seen.at(-1)).toBe(formulas[index].closest('[data-inline-chat-block-anchor]'))
    expect(root.querySelector('details')!.open).toBe(index === 2)
    const q = `[data-inline-chat-anchor-ids="${item.anchorId}"]`
    act(() => root.querySelector<HTMLButtonElement>(q)!.click())
    expect(useAppStore.getState().inlineChatFloatingWindow).toMatchObject({
      anchorId: item.anchorId
    })
  }
})

it.each(['> child', '```js\n  child\n  ```', '- child'])(
  'round-trips a prefix before %s without including the child',
  (child) => {
    const content = `- parent\n  ${child}`
    const { root } = renderedPreview(content, [anchor('parent', 1, 3, 9)])
    const [range] = ranges('-active')
    expect(String(range)).toBe('parent')
    window.getSelection()!.removeAllRanges()
    window.getSelection()!.addRange(range)
    const selection = readDomMarkdownPreviewInlineChatSelection({ root, content, ...file })
    expect(selection?.range).toEqual({ startLine: 1, startCol: 3, endLine: 1, endCol: 9 })
  }
)

it('does not assign an unpositioned nested display to a missing top formula', async () => {
  const { root, body } = preview(
    '<span class="katex-error"></span><details><span class="katex-display">y</span></details>'
  )
  const rail = railFor('unverified', [anchor('bad', 2, 1, 7)])
  const source = '$$\n\\frac{\n$$\n\n<details>\n\n$$\ny\n$$\n\n</details>'
  resources.push(installPreview(root, body, source, rail, noNav))
  expect(root.querySelector('button,[data-inline-chat-block-anchor]')).toBeNull()
  expect(await reveal(rail, rail.anchors[0])).toMatchObject({ handled: false })
  expect(body.querySelector('details')!.open).toBe(false)
})

const [definition, comment] = ['[doc]: https://example.org', '<!-- comment -->']
it.each([
  [definition, comment],
  [comment, definition]
])(
  'uses the first rendered row after %s and rebinds an offscreen live reveal',
  async (before, after) => {
    const content = `${prefix}${before}\n\nselected\n\n${tail}\n\n${after}\n\nending`
    const id = before === definition ? 'definition' : 'comment'
    const items = [anchor(id, 5, 1, 9, 7), anchor('text', 249, 1, 7, 251)]
    const [root, rail] = [await virtualPreview(content, items), railFor('long', items)]
    expect(ranges('').map(String)).toEqual(['selected'])
    expect(
      root.querySelector(`[data-inline-chat-anchor-ids="${items[0].anchorId}"]`)
    ).not.toBeNull()
    expect(await reveal(rail, items[0])).toEqual({ handled: true })
    const [pending] = [reveal(rail, items[1]), changeThread('working')]
    expect(await pending).toEqual({ handled: true })
    expect(ranges('').map(String)).toEqual(['ending'])
    expect(root.querySelector('[data-source-line="251"]')?.textContent).toBe('ending')
    expect(
      root.querySelector<HTMLElement>('[data-inline-chat-anchor-ids="text"]')?.dataset
        .inlineChatPending
    ).toBe('working')
  }
)

it('retains exact row fallback outside the positioned child', async () => {
  const c = `${prefix}<div>\nbody\n\nparagraph\n\n</div>\n\n${tail}`
  const item = anchor('html', 6, 1, 5)
  const row = (await virtualPreview(c, [item])).querySelector('[data-preview-block-index="0"]')!
  expect(row.querySelector('[data-source-line="8"]')).not.toBeNull()
  expect(row.getAttribute('data-inline-chat-block-anchor')).toBe('anchored')
  expect(await reveal(railFor('long', [item]), item)).toEqual({ handled: true })
})

it('keeps a mounted reveal through a live patch but cancels on target eviction', async () => {
  const item = anchor('text', 1, 1, 5)
  const [root, rail] = [connectedPreview('text', [item]), railFor('long', [item])]
  const [pending] = [reveal(rail, item), changeThread('working')]
  expect(await pending).toEqual({ handled: true })
  const removed = reveal(rail, item)
  act(() => void seed('text', [anchor('other', 1, 1, 5)]))
  expect(await removed).toMatchObject({ handled: false })
  expect(root.querySelector('[data-inline-chat-anchor-ids="text"]')).toBeNull()
})

const notes = (gap: string) =>
  `${prefix}first[^n] second[^m]\n\n[^n]: One\n\n${gap}\n\n[^m]: Two\n\n${tail}`

it.each([
  ['not a footnote', 11, 13],
  [definition, 9, 11],
  [definition, 9, 13],
  [comment, 9, 13]
] as const)('routes across %s from %i to %i to the second definition', async (gap, start, end) => {
  const item = anchor(`note-${gap}-${end}`, start, start === 11 ? 7 : 1, end === 11 ? 10 : 8, end)
  const root = await virtualPreview(notes(gap), [item])
  const open = () => reveal(railFor('long', [item]), item)
  expect(root.querySelector('[data-inline-chat-glyph-badge]')).toBeNull()
  expect(ranges('').map(String)).toEqual(end === 13 ? ['target0'] : [])
  expect(await open()).toEqual({ handled: true })
  expect(
    root.querySelector('p[data-source-line="11"][data-inline-chat-block-anchor]')?.textContent
  ).toContain('Two')
  expect(root.querySelector('button')?.dataset.inlineChatAnchorIds).toBe(item.anchorId)
  expect(await open()).toEqual({ handled: true })
})

it('does not navigate to the footnotes for an uncovered comment', async () => {
  const item = anchor('unowned', 9, 1, comment.length + 1)
  const root = await virtualPreview(notes(comment), [item])
  expect(await reveal(railFor('long', [item]), item)).toMatchObject({ handled: false })
  expect(root.scrollTop).toBe(0)
})

it.each([
  [false, 0],
  [true, 0],
  [false, 30]
] as const)('retargets a virtual scroll (delayed %s, row %i)', async (delayed, row) => {
  const away = anchor(`away-${delayed}-${row}`, 155, 1, 9)
  const items = [away, anchor('back', 5 + row * 2, 1, row ? 9 : 8)]
  const [root, rail] = [await virtualPreview(`${prefix}${tail}`, items), railFor('long', items)]
  const [first] = [reveal(rail, items[0]), rectSpy(18)]
  expect(root.scrollTop).toBe(4108)
  if (delayed) {
    await act(() => Promise.resolve())
  }
  expect(!!root.querySelector('[data-preview-block-index="0"]')).toBe(!delayed)
  const second = reveal(rail, items[1])
  expect(await first).toEqual({ handled: false, reason: 'unavailable' })
  expect(await second).toEqual({ handled: true })
  expect(root.scrollTop).toBe(row ? 1588 : 0)
  expect(root.querySelector(`[data-preview-block-index="${row}"]`)?.textContent).toBe(
    `target${row}`
  )
})

const nested = (note: string) =>
  `${prefix}first[^a] second[^b]\n\n[^a]: One\n\nreal\n\n[^b]:${note}\n\n${tail}`
it.each([
  [` Earlier\n\n    ${definition}`, 13, 15, 8, 'target0'],
  [` Earlier\n\n    ${comment}`, 13, 15, 8, 'target0'],
  ['\n    Two', 11, 12, 8, 'Two'],
  ['\n    Two', 11, 14, 8, 'Two'],
  [` Earlier\n\n    ${definition}\n\n    Later`, 13, 15, 10, 'Later'],
  [` Earlier\n\n    ${comment}\n\n    Later`, 13, 15, 10, 'Later']
] as const)(
  'skips non-rendered lines inside a footnote %s [%i,%i]',
  async (note, start, end, col, label) => {
    const item = anchor(`${label}-${end}-${note.length}`, start, start === 11 ? 1 : 5, col, end)
    const root = await virtualPreview(nested(note), [item])
    const badge = () => root.querySelector('button')?.dataset.inlineChatAnchorIds
    expect(badge()).toBe(label === 'target0' ? item.anchorId : undefined)
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await reveal(railFor('long', [item]), item)).toEqual({ handled: true })
      expect(badge()).toBe(item.anchorId)
      expect(ranges('').map(String)).toContain(label)
      expect(root.scrollTop < 240).toBe(label === 'target0')
      await nextFrame()
    }
  }
)

it('does not scroll to a comment inside a structural footnote item', async () => {
  const item = anchor('hole', 13, 5, 21)
  const root = await virtualPreview(nested(` Earlier\n\n    ${comment}\n\n    Later`), [item])
  expect(await reveal(railFor('long', [item]), item)).toMatchObject({ handled: false })
  expect(root.scrollTop).toBe(0)
})

it.each([7, 75])('retargets undelivered scroll from finished row %i', async (row) => {
  const [writes, old] = [list<number>(), anchor(`old-${row}`, 5 + row * 2, 1, row === 7 ? 8 : 9)]
  const [items, badge] = [[old, anchor('text', 5, 1, 8)], '[data-inline-chat-anchor-ids="text"]']
  const [rail, rect] = [railFor('long', items), rectSpy(318)]
  const root = await virtualPreview(`${prefix}${tail}`, items, writes)
  const first = reveal(rail, old)
  setResolutions(patches.removeAnchorFromResolutions(entries(), hostId, old.anchorId), row === 75)
  expect(await first).toMatchObject({ handled: row === 7 })
  expect(root.scrollTop).toBe(row === 7 ? 300 : 4108)
  expect(root.querySelector(badge)).not.toBeNull()
  rect.mockReturnValue(new DOMRect(0, 18, 100, 20))
  const second = reveal(rail, items[1])
  act(() => void root.dispatchEvent(new Event('scroll')))
  expect(await second).toEqual({ handled: true })
  expect(root.querySelector('[data-preview-block-index="0"]')).not.toBeNull()
  const [count] = [writes.length, changeThread('working')]
  root.querySelector('[data-source-line="5"]')!.setAttribute('data-source-end-line', '5')
  await nextFrame()
  expect(writes).toHaveLength(count)
  expect(root.scrollTop).toBe(0)
  expect(root.querySelector<HTMLElement>(badge)?.dataset.inlineChatPending).toBe('working')
  if (row === 75) {
    expect(root.querySelector('[data-inline-chat-anchor-ids="old-75"]')).toBeNull()
  }
})

const [quote, border] = [' Two\n\n    > quote\n', '[data-inline-chat-block-anchor]']
const [siblings, heading] = [`${quote}    - child`, ` ## Heading\n\n    ${comment}`]
const interior = ` ## Earlier\n\n    ${comment}\n\n    ## Later`
it.each([
  [' - parent\n      ***', 11, 9, 15, 'span', [11, 11]],
  [' - parent\n      <hr>', 11, 9, 15, 'span', [11, 11]],
  [' Earlier\n\n    - parent\n      ***', 13, 7, 13, 'span', [13, 13]],
  [' - parent\n      ***', 12, 7, 10, 'hr', [12, 12]],
  [' - parent\n      <hr>', 12, 7, 11, 'hr', [12, 12]],
  [interior, 13, 5, 13, 'h2', [15, 15]],
  [siblings, 14, 7, 12, 'li', [14, 14]],
  [`${siblings}\n\n[^c]: Three`, 14, 7, 12, 'li', [14, 14]],
  [siblings, 13, 7, 12, 'p', [13, 13]],
  [`${quote}    > - child`, 14, 9, 14, 'li', [13, 14]],
  [`${quote}\n    - child`, 15, 7, 12, 'li', [15, 15]],
  [`${quote}    > line2`, 14, 7, 12, 'p', [13, 14]]
] as const)('isolates %s line %i', async (note, line, start, end, tag, span) => {
  const [seen, source] = [scrollSpy(), nested(note), vi.stubGlobal('Highlight', undefined)]
  const item = anchor(`${tag}-${line}-${note.length}`, line, start, end, span[1])
  const content = note.includes('[^c]') ? source.replace('second', 'third[^c] second') : source
  const spans = parseMarkdownPreviewDocument(content).document.blocks.at(-1)?.sourceSpans
  expect(spans).toContainEqual(span)
  const root = await virtualPreview(content, [item])
  for (const mounted of [false, true]) {
    expect(!!root.querySelector('button')).toBe(mounted)
    expect(await reveal(railFor('long', [item]), item)).toEqual({ handled: true })
    const owner = root.querySelector(`${tag}${border}`)!
    expect(root.querySelectorAll(border)).toHaveLength(1)
    expect(owner.getAttribute('data-source-end-line')).toBe(String(span[1]))
    expect(seen.at(-1)).toBe(owner)
    expect(root.querySelector('button')?.dataset.inlineChatAnchorIds).toBe(item.anchorId)
  }
})

it.each([
  [heading, 13, 15],
  [` ## Heading\n\n    ${definition}`, 13, 15],
  [` $$\n    y\n    $$\n\n    ${comment}`, 15, 17],
  [heading, 13, 13],
  [interior, 13, 13]
] as const)('excludes structural holes in %s [%i,%i]', async (note, start, end) => {
  const visible = start !== end
  const item = anchor(`hole-${note.length}-${end}`, start, 5, visible ? 8 : 21, end)
  const [root] = [await virtualPreview(nested(note), [item]), rectSpy(38)]
  expect(ranges('').map(String)).toEqual(visible ? ['target0'] : [])
  expect(await reveal(railFor('long', [item]), item)).toMatchObject({ handled: visible })
  expect(root.scrollTop).toBe(visible ? 20 : 0)
  expect(!!root.querySelector('button')).toBe(visible)
  await scrollTo(root, 6648)
  expect(root.querySelector('[data-footnotes]')).not.toBeNull()
  expect(root.querySelector(`${border},button`)).toBeNull()
  expect(ranges('')).toHaveLength(0)
  expect(await reveal(railFor('long', [item]), item)).toMatchObject({ handled: visible })
})

const [hidden, quoted] = [`- parent\n  ${comment}`, `> ## Earlier\n>\n> ${comment}\n>\n> ## Later`]
const prefixes = ['## Heading', 'parent\n  ## Heading', 'parent\n  ***']
const markers = ['> > quote\n> -', '- first\n-', '> - first\n> -', '1. first\n2.']
const wrap = (raw: string) => nested(` ${raw.replaceAll('\n', '\n    ')}`)
function caseAnchor(raw: string, text: string, virtual: boolean, hot = false) {
  const source = virtual ? wrap(/first|quote/.test(raw) ? `Two\n\n${raw}` : raw) : raw
  const [id, lines] = [`${raw}-${text}-${virtual}-${hot}`, source.split('\n')]
  const last = lines.findLastIndex((line) => line.includes(text))
  const start = lines.findIndex((line, index) => index === last || line.includes(comment))
  const from = lines[start].indexOf(start === last ? text : comment) + 1
  const to = lines[last].indexOf(text) + text.length + 1
  return { source, last, item: anchor(id, start + 1, from, to, last + 1) }
}
const rev = { worktreeId, filePath: path, source: 'markdown', side: 'modified' } as const
const d = `## Heading\n\n<div>body\n${comment}\n</div>\n\n## Later`
const [rawM, card] = [d.replace('<div>body', '<div>\nbody'), '[data-markdown-review-note-id=saved]']
const g = [d, rawM, ...['', `\n<div>${comment}</div>`].map((s) => d.replace('body', s))]
const n = [`- <div>parent\n  ${comment}\n  </div>`, `> <div>body\n> ${comment}\n> </div>`]
const cards = [hidden, `> parent\n>\n> ${comment}`, '> parent\n>']
const reviewCases = cards.flatMap((r) => [false, true].map((c) => [r, c] as const))
const r7 = (v: boolean) =>
  [
    ...['[x]', 'task'].map((t) => ['- [x] task\n  - sub', t, 'span'] as const),
    ...['- [ ] task\n  after', '- [x] task'].map((r) => [r, r.slice(2, 5), 'li'] as const),
    ...[d, rawM, d].map((r, i) => [r, i < 2 ? 'body' : 'Later', i < 2 ? 'div' : 'h2'] as const),
    ...[...g, ...n, `<div><span>${comment}</span></div>`].map((r) => [r, comment, ''] as const)
  ].flatMap((e) => (v ? [false, true] : [false]).map((h) => [...e, h] as const))
for (const virtual of [false, true]) {
  it.each([
    ...prefixes.map((run) => [`- ${run}\n  after`, 'after', 'span']),
    ...['***', '<hr>'].map((rule) => [`${hidden}\n  ${rule}`, 'parent', 'span']),
    ...[hidden, `${hidden}\n  ***`, `${hidden}\n  <hr>`, quoted].map((raw) => [raw, comment, '']),
    ...['***', '<hr>'].map((rule) => [`${hidden}\n  ${rule}`, rule, 'hr']),
    [`${hidden}\n  - child`, 'child', 'li'],
    [quoted, 'Later', 'h2'],
    ['> > quote\n> - child', 'quote', 'p'],
    ['- first\n- child', 'first', 'li'],
    ...markers.map((run) => [`${run} child`, 'child', 'li']),
    ['## Heading\n\n<div>body</div>', 'body', 'div']
  ])(`virtual=${virtual}: %s selects %s`, async (raw, text, tag) => {
    const [{ source, last, item }, seen] = [caseAnchor(raw, text, virtual), scrollSpy()]
    vi.stubGlobal('Highlight', virtual ? undefined : Set)
    const root = await mount(virtual, source, [item])
    for (const hot of virtual ? [false, true] : [false]) {
      await (hot && !tag ? scrollTo(root, 6648) : null)
      expect(await reveal(railFor('long', [item]), item)).toMatchObject({ handled: !!tag })
      expect(!!root.querySelector('button')).toBe(!!tag)
      const inline = !virtual && !!tag && !['hr', 'div'].includes(tag)
      expect(ranges('').map(String)).toEqual(inline ? [text] : [])
      expect(root.querySelectorAll(border)).toHaveLength(tag && !inline ? 1 : 0)
      const target = `${tag}${border}[data-source-line="${last + 1}"]`
      expect(seen.at(-1) ?? null).toBe(root.querySelector(target))
    }
  })
  it.each(reviewCases)(`review ${virtual}: %s (%s)`, async (raw, chat) => {
    const [startLine, col] = virtual ? [11, 9] : [1, 3]
    const expected = { ...rev, startLine, lineNumber: startLine + raw.split('\n').length - 1 }
    const note = { ...expected, id: 'saved', body: 'Note', selectedText: 'parent', createdAt: 1 }
    const addDiffComment = vi.fn<typeof initial.addDiffComment>().mockResolvedValue(note)
    const items = chat ? [anchor(`rev-${raw}-${virtual}`, startLine, col, col + 6)] : []
    const root = await mount(virtual, virtual ? wrap(raw) : raw, items, true)
    const row = { ...Object.values(store.worktreesByRepo).flat()[0], diffComments: [note] }
    act(() => useAppStore.setState({ addDiffComment, worktreesByRepo: { [worktreeId]: [row] } }))
    for (const top of virtual ? [6648, 0, 6648] : [0]) {
      await scrollTo(root, top)
      expect(root.querySelectorAll(card)).toHaveLength(!virtual || top ? 1 : 0)
    }
    expect(!chat || (await reveal(railFor('long', items), items[0]))?.handled).toBe(true)
    const block = root.querySelector(card)!.closest('[data-annotation-block-key]')!
    fireEvent.click(block.querySelector(':scope > .markdown-annotation-controls > button')!)
    const field = block.querySelector('textarea')!
    fireEvent.change(field, { target: { value: 'Note' } })
    await act(async () => void fireEvent.keyDown(field, { key: 'Enter' }))
    expect(addDiffComment.mock.calls[0][1]).toMatchObject({ ...expected, selectedText: 'parent' })
  })
  it.each(r7(virtual))(`R7 ${virtual}: %s -> %s (%s)`, async (raw, text, tag, hot) => {
    const [{ source, last, item }, seen] = [caseAnchor(raw, text, virtual, hot), scrollSpy()]
    const root = await mount(virtual, source, [item])
    await (hot ? scrollTo(root, 6648) : null)
    expect(await reveal(railFor('long', [item]), item)).toMatchObject({ handled: !!tag })
    expect(!!root.querySelector('button')).toBe(!!tag)
    const inline = !!tag && (virtual ? raw === rawM : tag !== 'div' && !text.startsWith('['))
    expect(ranges('').map(String)).toEqual(inline ? [text] : [])
    expect(root.querySelectorAll(border)).toHaveLength(tag && !inline ? 1 : 0)
    const target = `${tag}${border}[data-source-line="${last + 1}"]`
    expect(seen.at(-1) ?? null).toBe(tag && !inline ? root.querySelector(target) : null)
    expect(tag ? 0 : root.scrollTop).toBe(tag ? 0 : hot ? 6648 : 0)
    expect(text[0] !== '[' || !!root.querySelector(`${target} input[type="checkbox"]`)).toBe(true)
    act(() => root.querySelector('button')?.click())
    const open = state().inlineChatFloatingWindow
    expect(open && 'anchorId' in open ? open.anchorId : '').toBe(tag ? item.anchorId : '')
  })
}
