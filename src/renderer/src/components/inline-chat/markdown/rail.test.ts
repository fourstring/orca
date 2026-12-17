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
import { buildInlineChatFileResolutionKey as resKey } from '@/store/slices/inline-chat/inline-chat-store-keys'
import { createRichMarkdownEditorCodec as richCodec } from '../../editor/rich-markdown/document/rich-markdown-source-transport'
import * as viewport from '../../editor/markdown-preview/viewport/VirtualMarkdownPreviewBody'
import * as dt from '../../editor/markdown-preview/document-worker/markdown-preview-document-tree'
import { MarkdownPreviewDocumentEngine as DocEngine } from '../../editor/markdown-preview/document-worker/markdown-preview-document-engine'
import MarkdownPreview from '../../editor/markdown-preview/surface/MarkdownPreview'
import { readDomMarkdownPreviewInlineChatSelection as readDomSel } from '../../editor/agent-selection/markdown-surface-selection-readers'
import { useRichMarkdownPendingSerialization as usePending } from '../../editor/rich-markdown/document/useRichMarkdownPendingSerialization'
import { encodeRawMarkdownHtmlForRichEditor as encodeHtml } from '../../editor/rich-markdown/raw-source/raw-markdown-html'
import { createRichMarkdownExtensions as richExt } from '../../editor/rich-markdown/schema/rich-markdown-extensions'
import * as fixture from '../inline-chat-drawer-data.test-fixture'
import { computeMutableInlineChatBaselineKey as baselineKey } from '../inline-chat-drawer-baseline-state'
import * as loads from '../inline-chat-drawer-load-coordinator'
import { buildInlineChatRevealAnchorRequest as buildReq } from '../inline-chat-reveal-contract'
import { revealInlineChatAnchorViaRegisteredSurface as revealSurface } from '../inline-chat-surface-registry'
import * as previewChat from '../surfaces/use-markdown-preview-inline-chat-anchors'
import * as richChat from '../surfaces/use-rich-markdown-inline-chat-anchors'
import { useMarkdownRail, type MarkdownRail } from './rail'

const [inst, rowOf] = [previewChat.installMarkdownPreviewAnchors, viewport.previewSourceRow]
const [state, usePrev] = [useAppStore.getState, previewChat.useMarkdownPreviewInlineChatAnchors]
type Anchor = MarkdownRail['anchors'][number]
const { FIXTURE_ANCHORED_COMMIT, NARROW_HEADER_FIXTURE_STORE: store } = fixture
const pane = { fileId: 'file', surfaceKind: 'markdown-preview' } as const
const file = { ...fixture.NARROW_HEADER_FILE, id: 'file', isDirty: true }
const { worktreeId, relativePath: path, id: sourceFileId } = file
const [target, initial] = [{ kind: 'working-tree', headSha: null } as const, state()]
const [ref, noNav, run] = [<V>(c: V) => ({ current: c }), { current: null }, (...a: unknown[]) => a]
const [hi, resources] = [new Map<string, Set<Range>>(), Array<() => void>()]
const ranges = (name: string) => Array.from(hi.get(`orca-inline-chat${name}`) ?? [])
const scrollSpy = () => vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mock.contexts
const rectSpy = (y: number, w = 100) =>
  vi.spyOn(Range.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, y, w, 20))
const hl = (v: boolean) => vi.stubGlobal('Highlight', v ? undefined : Set)
afterEach(() => {
  run(cleanup(), vi.unstubAllGlobals(), vi.restoreAllMocks(), document.body.replaceChildren())
  resources.splice(0).forEach((d) => d())
  run(loads.clearInlineChatLoadCoordinatorForTests(), useAppStore.setState(initial, true))
})
function anchor(anchorId: string, l: number, s: number, e: number, last = l) {
  const p = { currentStartLine: l, currentEndLine: last, currentStartCol: s, currentEndCol: e }
  return { ...FIXTURE_ANCHORED_COMMIT, anchorId, resolution: { kind: 'anchored' as const, ...p } }
}
function railFor(viewStateId: string, anchors: Anchor[]): MarkdownRail {
  return { ...pane, viewStateId, anchors, activeAnchorId: anchors[0].anchorId, open: vi.fn() }
}
const reveal = (r: MarkdownRail, a: Anchor) =>
  revealSurface(buildReq({ ...file, ...r, anchor: a, side: null, viewTarget: target }))
beforeEach(() => void run(hi.clear(), hl(false), vi.stubGlobal('CSS', { ...CSS, highlights: hi })))
function preview(markup = '') {
  const el = Object.assign(document.createElement('div'), { innerHTML: `<div>${markup}</div>` })
  return { root: document.body.appendChild(el), body: el.querySelector('div')! }
}
const nav = (f: (l: number) => boolean) => ref({ anchor: () => false, search() {}, sourceLine: f })
const tail = Array.from({ length: 120 }, (_, index) => `target${index}`).join('\n\n')
const prefix = `---\ntitle: ${'z'.repeat(615000)}\n---\n\n`
const [def, comment, cm] = ['[doc]: https://example.org', '<!-- comment -->', '<!-- comment -->']
const [hidden, quoted] = [`- parent\n  ${comment}`, `> ## Earlier\n>\n> ${comment}\n>\n> ## Later`]
function rich(element: HTMLElement, source: string, codec = richCodec()) {
  const [extensions, content] = [richExt({ codec }), encodeHtml(source, codec)]
  const editor = new Editor({ element, extensions, content, contentType: 'markdown' })
  return (resources.push(() => editor.destroy()), editor)
}
const baseline = '---\ntitle: test\n---\n\n> [!NOTE]\n> 你好 **你好**\n\n```mermaid\ngraph TD\n```'
const liveText = baseline.replace('> [!NOTE]', 'new paragraph\n\n> [!NOTE]')
function seed(baselineText: string, anchored: Anchor[]) {
  const [ready] = Object.values(store.inlineChatFileResolutions)
  const request = { ...ready.request, worktree: `id:${worktreeId}` }
  const [key, result] = [resKey(request), { ...ready.result, anchored, unanchored: [] }]
  const [res, fn] = [{ [key]: { ...ready, key, request, result } }, vi.fn(async () => result)]
  const disk = { viewTarget: request.viewTarget, baselineText, diskSignature: undefined }
  const s = { openFiles: [file], inlineChatFileResolutions: res, resolveInlineChatFile: fn }
  run(loads.recordResolvedInlineChatBaseline(key, baselineKey(disk)))
  useAppStore.setState({ ...store, ...s, activeWorktreeId: null, activeFileId: null })
  return { key, calls: fn.mock.calls }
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
  const [source, a1] = ['abc abc **中文**', 'data-source-line="1" data-source-end-line="1"']
  const markup = `<p ${a1}>abc abc <strong>中文</strong></p>`
  const [first, second] = [preview(markup), preview(markup)]
  const anchors = [anchor('second', 1, 5, 8), anchor('span', 1, 1, 13)]
  const [left, right] = [railFor('left', anchors), railFor('right', anchors)]
  const dispose = inst(first.root, first.body, source, left, noNav)
  resources.push(inst(second.root, second.body, source, right, noNav))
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
  const [n0, sh] = [nav((l) => l === 3), viewport.createMarkdownPreviewBlockReveal()]
  const [text, inactive] = ['first\n\ntarget', { ...rail, activeAnchorId: null }]
  const before = inst(root, body, text, inactive, n0, sh)
  const [pending] = [reveal(rail, rail.anchors[0]), before()]
  run(resources.push(sh.cancel, inst(root, body, text, rail, n0, sh)), (body.innerHTML = row))
  expect(await pending).toEqual({ handled: true })
  const original = ranges('-active')[0].startContainer
  run((body.innerHTML = row), await nextFrame())
  expect(ranges('-active')[0].startContainer).not.toBe(original)
  expect(ranges('-active').map(String)).toEqual(['target'])
  run(body.replaceChildren(), await nextFrame())
  expect(ranges('-active')).toHaveLength(0)
  expect(root.querySelector('button')).toBeNull()
})

it('uses block borders for generated math, mermaid and footnotes and for browsers without Highlights', () => {
  const { root, body } = preview(
    '<span data-source-line="1" data-source-end-line="3" class="katex-display">x</span><div data-source-line="5" data-source-end-line="7" class="code-block-wrapper-diagram"><svg></svg></div><p data-source-line="9" data-source-end-line="9">text<sup>1</sup></p>'
  )
  const source = '$$\nx\n$$\n\n```mermaid\ngraph TD\n```\n\ntext[^1]\n\n[^1]: footnote'
  const items = [anchor('math', 2, 1, 2), anchor('diagram', 6, 1, 6), anchor('ref', 9, 5, 9)]
  const dispose = inst(root, body, source, railFor('preview', items), noNav)
  expect(
    [...body.children].map((node) => node.getAttribute('data-inline-chat-block-anchor'))
  ).toEqual(['active', 'anchored', 'anchored'])
  expect(root.querySelectorAll('button[data-orca-export-hide]')).toHaveLength(3)
  expect(ranges('')).toHaveLength(0)
  dispose()
  expect(body.querySelector('[data-inline-chat-block-anchor]')).toBeNull()
  run(vi.stubGlobal('Highlight', undefined), (body.innerHTML = '<p data-source-line="1">text</p>'))
  resources.push(inst(root, body, 'text', railFor('fallback', [anchor('one', 1, 1, 5)]), noNav))
  expect(body.firstElementChild?.getAttribute('data-inline-chat-block-anchor')).toBe('active')
})

function renderedPreview(c: string, a: Anchor[], root = renderMd(c, 'rendered')) {
  const [rail, body] = [railFor('rendered', a), root.querySelector<HTMLElement>('.markdown-body')!]
  return { root, body, rail, _: resources.push(inst(root, body, c, rail, noNav)) }
}

it('rejects an unowned gap in a generated virtual footnote section and routes past blank boundaries', async () => {
  const source = `---\ntitle: test\n---\n\nfirst[^n] second[^m]\n\n[^n]: One\n\nnot a footnote\n\n[^m]: Two\n\n${tail}`
  const parsed = parseDoc(source).document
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
  const [rail, routes] = [railFor('virtual', [ordinary, acrossBlank]), Array<number>()]
  const hit = (l: number) => !!routes.push(rowOf(parsed, l)) && routes.at(-1) === 1
  resources.push(inst(root, body, source, rail, nav(hit)))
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
const meta = { sourceFileId, sourceWorktreeId: worktreeId, sourceRelativePath: path }
function connectedPreview(c: string, i: Anchor[], markdownAnnotationsEnabled = false) {
  const [o] = [{ ...meta, inlineChatViewStateId: 'long', inlineChatBaselineText: c }, seed(c, i)]
  return renderMd(c, i[0]?.anchorId ?? c, { ...o, markdownAnnotationsEnabled })
}
const mount = (v: boolean, s: string, i: Anchor[], r = false) =>
  v ? virtualPreview(s, i, undefined, r) : connectedPreview(s, i, r)
const flush = async () => run(await act(nextFrame), await nextFrame())
const scrollTo = async (root: HTMLElement, top: number) =>
  run(await act(async () => root.scrollTo({ top })), await nextFrame())
async function virtualPreview(content: string, items: Anchor[], writes?: number[], review = false) {
  const [eng, proto, sp] = [new DocEngine(), HTMLElement.prototype, vi.spyOn]
  let [height, offset] = [0, 0]
  class W {
    onmessage?: (e: MessageEvent) => void
    terminate() {}
    postMessage(r: { id: number; type: string; content?: string; indices?: number[] }) {
      const d = r.type === 'load' ? eng.load(r.content ?? '') : null
      const [h, b] = [d ? d.blocks.length * 56 : height, eng.blocks(r.indices ?? [])]
      const m = ((height = h), d ? { type: 'loaded', document: d } : { type: r.type, blocks: b })
      this.onmessage?.(new MessageEvent('message', { data: { id: r.id, ...m } }))
    }
  }
  run(vi.stubGlobal('Worker', W), sp(proto, 'offsetHeight', 'get').mockReturnValue(56))
  sp(proto, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 56))
  const root = connectedPreview(content, items, review)
  const fire = () => root.dispatchEvent(new Event('scroll'))
  const set = (v: number, next = Math.max(0, Math.min(v, height - 240))) =>
    run(next !== offset && !writes && queueMicrotask(fire), (offset = next), writes?.push(offset))
  const [ch, cw, scrollTop] = [{ value: 240 }, { value: 800 }, { get: () => offset, set }]
  const size = { clientHeight: ch, offsetHeight: ch, clientWidth: cw, offsetWidth: cw }
  Object.defineProperties(root, { ...size, scrollHeight: { get: () => height }, scrollTop })
  return (await flush(), root)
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
  const [panes, at] = [['left', 'right'], <V>(v: V) => ({ [worktreeId]: v }), seed('text', items)]
  const group = (id: string) => makeTabGroup({ id, worktreeId, activeTabId: id, tabOrder: [id] })
  const tab = { worktreeId, entityId: 'file', contentType: 'editor' } as const
  const tabs = panes.map((id) => makeUnifiedTab({ ...tab, id, groupId: id }))
  const active = { activeWorktreeId: worktreeId, activeGroupIdByWorktree: at('left') }
  const groups = { groupsByWorktree: at(panes.map(group)), unifiedTabsByWorktree: at(tabs) }
  useAppStore.setState({ ...active, ...groups, activeView: 'terminal', activeWorkspaceKey: null })
}
function changeThread(liveState: 'working' | 'idle') {
  const p = { anchorId: 'text', threadId: FIXTURE_ANCHORED_COMMIT.threads[1].threadId, liveState }
  setResolutions(patches.patchThreadLiveStateInResolutions(entries(), hostId, p))
}
const [entries, hr] = [() => state().inlineChatFileResolutions, (r: string) => `${hidden}\n  ${r}`]
const setResolutions = (r: typeof initial.inlineChatFileResolutions, ok = true) =>
  ok && act(() => useAppStore.setState({ inlineChatFileResolutions: r }))
function mountPane(viewStateId: string, fileId = 'file') {
  const { root, body } = preview('<img><p data-source-line="1">text</p>')
  const [rootRef, bodyRef] = [ref(root), ref(body)]
  const props = { ...pane, ...file, fileId, viewStateId, baselineText: 'text', liveText: 'text' }
  root.addEventListener('focusin', () => initial.focusGroup(file.worktreeId, viewStateId))
  renderHook(() => usePrev(props, rootRef, bodyRef, noNav))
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
  run((body.querySelector('img')!.style.width = '40px'), await nextFrame())
  expect(button.isConnected).toBe(true)
  const [dot, count] = [button.querySelector('span'), button.firstChild, changeThread('working')]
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
  resources.push(inst(root, body, 'text', railFor('f', [anchor('text', 1, 1, 5)]), noNav))
  const badge = (root.querySelector('button')!.focus(), root.querySelector('button')!)
  const bump = async (v: number, sel: string, ev: string) =>
    run((top = v), body.querySelector(sel)!.dispatchEvent(new Event(ev)), await nextFrame())
  expect(badge.style.top).toBe('60px')
  await bump(260, 'img', 'load')
  expect(badge.style.top).toBe('260px')
  await bump(390, 'details', 'toggle')
  expect(badge.style.top).toBe('390px')
  expect(document.activeElement).toBe(badge)
})

it('uses the last verified PM document across pending live updates and a same-source undo flush', async () => {
  const [item, { root, body }, commits] = [anchor('text', 1, 1, 5), preview(), Array<string>()]
  const [editor, rootRef] = [rich(body, 'text'), ref(root), activatePanels([item])]
  const onContentChange = (v: string) => commits.push(v)
  const base = { ...file, fileId: file.id, viewStateId: 'left', scrollCacheKey: 'rich' }
  const text = { content: 'text', baselineContent: 'text', markdownAnnotationFilePath: path }
  const props = { ...base, ...text, onContentChange, onSave: vi.fn(), onDirtyStateHint: vi.fn() }
  const r = { fileId: file.id, editorRef: ref(editor), originalSourceRef: ref('text') }
  const c = { onContentChangeRef: ref(onContentChange), reconcileRoundTripRef: ref(String) }
  const refs = { ...r, ...c, baseCanonicalRef: ref('text'), lastCommittedMarkdownRef: ref('text') }
  const hook = renderHook(() => {
    const p = usePending(refs)
    richChat.useRichMarkdownInlineChatAnchors(editor, rootRef, props, p.serializeTimerRef)
    return p
  })
  const button = root.querySelector('button')!
  act(() => button.click())
  changeThread('working')
  expect(document.activeElement).toBe(button)
  expect(button.dataset.inlineChatPending).toBe('working')
  const cur = hook.result.current
  run(editor.commands.insertContentAt(1, 'X'), (cur.serializeTimerRef.current = 12345))
  changeThread('idle')
  expect(commits).toEqual([])
  expect(body.textContent).toBe('Xtext')
  expect(root.querySelector('button')).toBeNull()
  expect(body.querySelector('.inline-chat-anchor-highlight-active')).toBeNull()
  run(editor.commands.undo(), cur.flushPendingSerialization())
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
  resources.push(inst(root, body, source, rail, navigation))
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

const pfx = ['> child', '```js\n  child\n  ```', '- child']
it.each(pfx)('round-trips a prefix before %s without including the child', (child) => {
  const content = `- parent\n  ${child}`
  const { root } = renderedPreview(content, [anchor('parent', 1, 3, 9)])
  const [range] = ranges('-active')
  expect(String(range)).toBe('parent')
  run(window.getSelection()!.removeAllRanges(), window.getSelection()!.addRange(range))
  const selection = readDomSel({ root, content, ...file })
  expect(selection?.range).toEqual({ startLine: 1, startCol: 3, endLine: 1, endCol: 9 })
})

it('does not assign an unpositioned nested display to a missing top formula', async () => {
  const { root, body } = preview(
    '<span class="katex-error"></span><details><span class="katex-display">y</span></details>'
  )
  const rail = railFor('unverified', [anchor('bad', 2, 1, 7)])
  const source = '$$\n\\frac{\n$$\n\n<details>\n\n$$\ny\n$$\n\n</details>'
  resources.push(inst(root, body, source, rail, noNav))
  expect(root.querySelector('button,[data-inline-chat-block-anchor]')).toBeNull()
  expect(await reveal(rail, rail.anchors[0])).toMatchObject({ handled: false })
  expect(body.querySelector('details')!.open).toBe(false)
})

it.each([0, 1].map((i) => (i ? [comment, def] : [def, comment])))(
  'uses the first rendered row after %s and rebinds an offscreen live reveal',
  async (before, after) => {
    const content = `${prefix}${before}\n\nselected\n\n${tail}\n\n${after}\n\nending`
    const id = before === def ? 'definition' : 'comment'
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

const [parseDoc, doc] = [dt.parseMarkdownPreviewDocument, (s: string) => `${prefix}${s}\n\n${tail}`]
it('retains exact row fallback outside the positioned child', async () => {
  const [c, item] = [doc('<div>\nbody\n\nparagraph\n\n</div>'), anchor('html', 6, 1, 5)]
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
  const [removed] = [reveal(rail, item), act(() => void seed('text', [anchor('other', 1, 1, 5)]))]
  expect(await removed).toMatchObject({ handled: false })
  expect(root.querySelector('[data-inline-chat-anchor-ids="text"]')).toBeNull()
})

const notes = (g: string) => doc(`first[^n] second[^m]\n\n[^n]: One\n\n${g}\n\n[^m]: Two`)
const [tl, rv] = ['<!-- tail -->', (i: Anchor) => reveal(railFor('long', [i]), i)]
const rc = ['not a footnote', def, def, cm].map((g, i) => [g, i ? 9 : 11, i - 1 ? 13 : 11] as const)
it.each(rc)('routes across %s from %i to %i to the second definition', async (g, s, end) => {
  const item = anchor(`note-${g}-${end}`, s, s === 11 ? 7 : 1, end === 11 ? 10 : 8, end)
  const [root, open] = [await virtualPreview(notes(g), [item]), () => rv(item)]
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

const rtCases = [0, 1, 2].map((i) => [i === 1, i === 2 ? 30 : 0] as const)
it.each(rtCases)('retargets a virtual scroll (delayed %s, row %i)', async (delayed, row) => {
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

const [bot, ef] = [(r: string) => `${prefix}${tail}\n\n${r}`, (x: string) => ` Earlier\n\n    ${x}`]
const rows = (s: string) => s.split(s.includes('~') ? '~' : ';').map((x) => x.split('|'))
const nested = (s: string) => doc(`first[^a] second[^b]\n\n[^a]: One\n\nreal\n\n[^b]:${s}`)
const sc0 = `${ef(def)}|13|15|8|target0~${ef(cm)}|13|15|8|target0~\n    Two|11|12|8|Two~\n    Two|11|14|8|Two~${ef(def)}\n\n    Later|13|15|10|Later~${ef(cm)}\n\n    Later|13|15|10|Later`
const sc = rows(sc0).map(([a, b, c, d0, e]) => [a, +b, +c, +d0, e] as const)
it.each(sc)('skips non-rendered lines inside a footnote %s [%i,%i]', async (n, s, e, c, label) => {
  const item = anchor(`${label}-${e}-${n.length}`, s, s === 11 ? 1 : 5, c, e)
  const root = await virtualPreview(nested(n), [item])
  const badge = () => root.querySelector('button')?.dataset.inlineChatAnchorIds
  expect(badge()).toBe(label === 'target0' ? item.anchorId : undefined)
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await reveal(railFor('long', [item]), item)).toEqual({ handled: true })
    expect(badge()).toBe(item.anchorId)
    expect(ranges('').map(String)).toContain(label)
    expect(root.scrollTop < 240).toBe(label === 'target0')
    await nextFrame()
  }
})

it('does not scroll to a comment inside a structural footnote item', async () => {
  const item = anchor('hole', 13, 5, 21)
  const root = await virtualPreview(nested(` Earlier\n\n    ${comment}\n\n    Later`), [item])
  expect(await reveal(railFor('long', [item]), item)).toMatchObject({ handled: false })
  expect(root.scrollTop).toBe(0)
})

it.each([7, 75])('retargets undelivered scroll from finished row %i', async (row) => {
  const [writes, old] = [Array<number>(), anchor(`old-${row}`, 5 + row * 2, 1, row === 7 ? 8 : 9)]
  const [items, badge] = [[old, anchor('text', 5, 1, 8)], '[data-inline-chat-anchor-ids="text"]']
  const [rail, rect] = [railFor('long', items), rectSpy(318)]
  const [root, first] = [await virtualPreview(`${prefix}${tail}`, items, writes), reveal(rail, old)]
  setResolutions(patches.removeAnchorFromResolutions(entries(), hostId, old.anchorId), row === 75)
  expect(await first).toMatchObject({ handled: row === 7 })
  expect(root.scrollTop).toBe(row === 7 ? 300 : 4108)
  expect(root.querySelector(badge)).not.toBeNull()
  const [, second] = [rect.mockReturnValue(new DOMRect(0, 18, 100, 20)), reveal(rail, items[1])]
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

const [call, border] = [quoted.replace('## ', '[!NOTE]\n> '), '[data-inline-chat-block-anchor]']
const isoStr = ` - parent\n      ***|11|9|15|span|11|11; - parent\n      <hr>|11|9|15|span|11|11; Earlier\n\n    - parent\n      ***|13|7|13|span|13|13; - parent\n      ***|12|7|10|hr|12|12; - parent\n      <hr>|12|7|11|hr|12|12; ## Earlier\n\n    ${comment}\n\n    ## Later|13|5|13|h2|15|15; Two\n\n    > quote\n    - child|14|7|12|li|14|14; Two\n\n    > quote\n    - child\n\n[^c]: Three|14|7|12|li|14|14; Two\n\n    > quote\n    - child|13|7|12|p|13|13; Two\n\n    > quote\n    > line2|14|7|12|p|13|14; Two\n\n    > quote\n    > - child|14|9|14|li|13|14; Two\n\n    > quote\n\n    - child|15|7|12|li|15|15`
const isoCases = rows(isoStr).map(([n, l, s, e, t, a, b]) => [n, +l, +s, +e, t, [+a, +b]] as const)
it.each(isoCases)('isolates %s line %i', async (note, line, start, end, tag, span) => {
  const [seen, source] = [scrollSpy(), nested(note), vi.stubGlobal('Highlight', undefined)]
  const item = anchor(`${tag}-${line}-${note.length}`, line, start, end, span[1])
  const content = note.includes('[^c]') ? source.replace('second', 'third[^c] second') : source
  const spans = parseDoc(content).document.blocks.at(-1)?.sourceSpans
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

const holeStr = ` ## Heading\n\n    ${comment}|13|15; ## Heading\n\n    ${def}|13|15; ## Heading\n\n    ${comment}|13|13; $$\n    y\n    $$\n\n    ${comment}|15|17; ## Earlier\n\n    ${comment}\n\n    ## Later|13|13`
const holeCases = rows(holeStr).map(([n, a, b]) => [n, +a, +b] as const)
it.each(holeCases)('excludes structural holes in %s [%i,%i]', async (note, start, end) => {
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

const wrap = (raw: string) => nested(` ${raw.replaceAll('\n', '\n    ')}`)
function caseAnchor(raw: string, text: string, v: boolean, hot: boolean | string = false) {
  const [b, w] = [`${hot}`.startsWith('r9'), /first|quote/.test(raw) ? `Two\n\n${raw}` : raw]
  const source = v ? (b ? bot(raw) : wrap(w)) : raw
  const [ls, e] = [source.split('\n'), source.split('\n').findLastIndex((l) => l.includes(text))]
  const s = b ? e : ls.findIndex((l, i) => i === e || l.includes(cm))
  const [f, t] = [ls[s].indexOf(s === e ? text : cm) + 1, ls[e].indexOf(text) + text.length + 1]
  return { source, last: e, item: anchor(`${raw}-${text}-${v}-${hot}`, s + 1, f, t, e + 1) }
}
const rev = { worktreeId, filePath: path, source: 'markdown', side: 'modified' } as const
const baseNote = { ...rev, id: 'saved', body: 'Note', selectedText: 'parent', createdAt: 1 }
const d = `## Heading\n\n<div>body\n${comment}\n</div>\n\n## Later`
const [rawM, card] = [d.replace('<div>body', '<div>\nbody'), '[data-markdown-review-note-id=saved]']
const cards = [hidden, `> parent\n>\n> ${comment}`, '> parent\n>']
const reviewCases = cards.flatMap((r) => [false, true].map((c) => [r, c] as const))
const [wt0, p12] = [Object.values(store.worktreesByRepo).flat()[0], `<pre>hello ${cm} world</pre>`]
function setNotes(diffComments: typeof wt0.diffComments, add?: typeof initial.addDiffComment) {
  const worktreesByRepo = { [worktreeId]: [{ ...wt0, diffComments }] }
  act(() => useAppStore.setState({ ...(add && { addDiffComment: add }), worktreesByRepo }))
}
const openNote = (b: Element) => (
  fireEvent.click(b.querySelector(':scope > .markdown-annotation-controls > button')!),
  b.querySelector('textarea')!
)
const r7s = `- [x] task\n  - sub|[x]|span~- [x] task\n  - sub|task|span~- [ ] task\n  after|[ ]|li~- [x] task|[x]|li~${d}|body|div~${rawM}|body|div~${d}|Later|h2~${d}|${cm}|~${rawM}|${cm}|~${d.replace('body', '')}|${cm}|~${d.replace('body', `\n<div>${cm}</div>`)}|${cm}|~- <div>parent\n  ${cm}\n  </div>|${cm}|~> <div>body\n> ${cm}\n> </div>|${cm}|~<div><span>${cm}</span></div>|${cm}|`
const r7 = (v: boolean) =>
  rows(r7s).flatMap(([a, b, c]) => (v ? [false, true] : [false]).map((h) => [a, b, c, h] as const))
const both = (s: string) =>
  rows(s).flatMap(([r, ...t]) => [false, true].flatMap((v) => t.map((x) => [r, x, v] as const)))
const vStr = `- ## Heading\n  after|after|span;- parent\n  ## Heading\n  after|after|span;- first\n- child|first|li;- parent\n  ***\n  after|after|span;${hr('***')}|parent|span;${hr('<hr>')}|parent|span;${hr('***')}|***|hr;${hr('<hr>')}|<hr>|hr;${hidden}|${comment}|;${hr('***')}|${comment}|;${hr('<hr>')}|${comment}|;${quoted}|${comment}|;${hidden}\n  - child|child|li;${quoted}|Later|h2;> > quote\n> - child|quote|p;> > quote\n> - child|child|li;- first\n- child|child|li;> - first\n> - child|child|li;1. first\n2. child|child|li;## Heading\n\n<div>body</div>|body|div`
const s8 = `- [x] task|[x]|task|[x] task;- [x] first\n- [ ] child|child|[ ];- **bold** tail|tail|bold;- head **bold**|head|bold;- \`foo\` does bar|does bar|foo;- **bold** tail\n  after|tail|after;- see [link](https://example.com) here|see|link|here;- **bold** tail\n  - sub|tail|sub;- \`foo\` does bar\n  - sub|does bar|sub;- [x] task\n  ${comment}|task|${comment}`
const s9 = `<div>\n<span data-inline-chat-tight-span="2:1:4:8">hello\n${cm}\n</span>\n</div>|${cm}~<ul>\n<li data-inline-chat-tight-span="2:1:4:6">hello\n${cm}\n</li>\n</ul>|${cm}~- &lt; ${cm}|&lt;|${cm}~- &ast; **bold**|&ast;~> - first\n>   \\>|\\>~> - first\n>   &gt;|&gt;~> - **bold**\n>   &gt;|&gt;~> - **bold**\n>   \\>|\\>~> <div>\n> ${cm}\n> &gt;\n> </div>|&gt;|${cm}~- text ${cm}|${cm}~- **bold** ${cm}|${cm}~- [x] ${cm}|${cm}~- [x] task ${cm}|${cm}~<div>body ${cm}</div>|${cm}~- ${cm}|${cm}~- ${cm} suffix|${cm}|suffix~- ${cm} **bold**|${cm}|bold~> - ${cm} suffix|${cm}|suffix~- <!-- c1 --> <!-- c2 --> suffix|<!-- c1 -->|<!-- c2 -->|suffix`
const [vCases, r8t, r9] = [rows(vStr), both(s8), both(s9)]
for (const virtual of [false, true]) {
  it.each(vCases)(`virtual=${virtual}: %s selects %s`, async (raw, text, tag) => {
    const [{ source, last, item }, seen] = [caseAnchor(raw, text, virtual), scrollSpy()]
    const [, root] = [hl(virtual), await mount(virtual, source, [item])]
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
    const note = { ...baseNote, ...expected }
    const addDiffComment = vi.fn<typeof initial.addDiffComment>().mockResolvedValue(note)
    const items = chat ? [anchor(`rev-${raw}-${virtual}`, startLine, col, col + 6)] : []
    const root = await mount(virtual, virtual ? wrap(raw) : raw, items, true)
    setNotes([note], addDiffComment)
    for (const top of virtual ? [6648, 0, 6648] : [0]) {
      await scrollTo(root, top)
      expect(root.querySelectorAll(card)).toHaveLength(!virtual || top ? 1 : 0)
    }
    expect(!chat || (await reveal(railFor('long', items), items[0]))?.handled).toBe(true)
    const field = openNote(root.querySelector(card)!.closest('[data-annotation-block-key]')!)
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
    const open =
      (act(() => root.querySelector('button')?.click()), state().inlineChatFloatingWindow)
    expect(open && 'anchorId' in open ? open.anchorId : '').toBe(tag ? item.anchorId : '')
  })
}
const [unavail, okRes] = [{ handled: false, reason: 'unavailable' }, { handled: true }]
it.each(r8t)('R8 tight %s -> %s (v=%s)', async (raw, text, v) => {
  const [{ source, item }, ok] = [caseAnchor(raw, text, v, 'r8'), text !== comment]
  const [root, inline] = [await mount(v, source, [item]), ok && !v && !/^\[.\]$/.test(text)]
  expect(await rv(item)).toEqual(ok ? { handled: true } : unavail)
  expect(ranges('').map(String)).toEqual(inline ? [text.replace(/^\[.\] /, '')] : [])
  expect(root.querySelectorAll(border)).toHaveLength(ok && !inline ? 1 : 0)
  const id = root.querySelector('button')?.dataset.inlineChatAnchorIds
  expect(id).toBe(ok ? item.anchorId : undefined)
  expect(root.querySelector('[data-inline-chat-tight-span]')).toBeNull()
})
const vp = (s: string) => virtualPreview(s, [], undefined, true)
it.each(reviewCases)('R8 jump %s (fn=%s)', async (raw, fn) => {
  const [s, root] = [fn ? 11 : 245, await vp(fn ? wrap(raw) : bot(raw))]
  setNotes([{ ...baseNote, startLine: s, lineNumber: s + raw.split('\n').length - 1 }])
  run(fireEvent.click(root.querySelector('.markdown-review-toolbar-button')!), await flush())
  expect([root.scrollTop > 0, root.querySelectorAll(card).length]).toEqual([true, 1])
})
it('R8 pins leading-comment blockquote composer across scroll', async () => {
  const root = await vp(bot(`> ${comment}\n> parent`))
  run(setNotes([]), await scrollTo(root, 6648))
  const field = openNote(root.querySelector('[data-annotation-block-key="blockquote:245-246"]')!)
  expect((await scrollTo(root, 0), field.isConnected)).toBe(true)
})
const r8c = [false, true].flatMap((v) => [false, true].map((r) => [v, r] as const))
it.each(r8c)('R8 callout v=%s review=%s', async (v, r) => {
  const [c, h] = [comment, 'Later'].map((t) => caseAnchor(call, t, v, r))
  const [r1, b] = [await mount(v, c.source, [c.item], r), '[data-inline-chat-glyph-badge]']
  for (const hot of v ? [false, true] : [false]) {
    await (hot ? scrollTo(r1, 6648) : null)
    expect([await rv(c.item), r1.scrollTop]).toEqual([unavail, hot ? 6648 : 0])
    expect([r1.querySelector(`${border},${b}`), ranges('')]).toEqual([null, []])
  }
  const [, seen, r2] = [cleanup(), scrollSpy(), (hl(v), await mount(v, h.source, [h.item], r))]
  const q = (s: string) => r2.querySelectorAll(s).length
  expect([await rv(h.item), ranges('').map(String)]).toEqual([okRes, v ? [] : ['Later']])
  expect([q(border), q(`[data-callout]${border}`)]).toEqual([v ? 1 : 0, 0])
  expect(seen.at(-1) ?? null).toBe(v ? r2.querySelector('#later')?.closest(border) : null)
})
it.each(r9)('R9 %s -> %s (v=%s)', async (raw, text, v) => {
  const sRaw = v ? raw.replace('="2:1:4:', '="246:1:248:') : raw
  const [{ source, item }, ok] = [caseAnchor(sRaw, text, v, 'r9'), !text.startsWith('<!--')]
  const r = await mount(v, source, [item])
  const got = [await rv(item), r.querySelector('[data-inline-chat-tight-span]')]
  expect(got).toEqual([ok ? okRes : unavail, null])
  expect(ok || (!r.scrollTop && !r.querySelector(`${border},button,[data-index="120"]`))).toBe(true)
})
it('R9 fails fast on a settled virtual row with no owning target', async () => {
  const [src, item] = [`- text\n  ${cm}`, anchor('miss', 1, 3, 7)]
  const a = ['index="0"', 'loaded="true"', 'settled="true"'].map((x) => `data-preview-block-${x}`)
  const [{ root, body }, rail] = [preview(`<div ${a.join(' ')}></div>`), railFor('miss', [item])]
  const n = ref({ ...nav(() => true).current, document: parseDoc(src).document })
  resources.push(inst(root, body, src, rail, n))
  expect([await reveal(rail, item), root.scrollTop]).toEqual([unavail, 0])
})
const s10 = `> <div>\n> a ${tl}\n> </div>|a|${tl}~> <div>\n> ${cm}\n> a ${tl}\n> </div>|a|${cm}|${tl}~- <div>\n  ${cm}\n  a ${tl}\n  </div>|a|${cm}|${tl}~- <div>\n\ta ${tl}\n  </div>|a|${tl}~> > > <div>\n> > > hello ${tl}\n> > > </div>|hello|${tl}~> <div>\n> hello world ${tl}\n> </div>|ld|${tl}~> <div>\n> ${cm}\n> &gt; ${tl}\n> </div>|t;|${cm}|${tl}~> <div>\n> <span>hello</span>\n> </div>|lo~> > > <div>\n> > > <b>hi</b>\n> > > </div>|hi~> ${cm} suffix\n> ## Heading|suffix|${cm}~> ${cm} suffix\n>\n> paragraph|suffix|${cm}~> ${cm} suffix\n> - item|suffix|${cm}~- - sub\n  ${cm} suffix|suffix|${cm}~- <!-- c1 --> suffix\n  <!-- c2 -->\n  more|suffix|more|<!-- c2 -->~- <!-- comment --!> suffix|suffix|<!-- comment --!>~- text <!-- c --> more|<!-- c -->|text|more|text <!-- c --> more|text <!--~- [x] ${cm} suffix|${cm}|[x]|suffix~- [x] ${cm} suffix\n\n- second|${cm}|[x]|suffix~<div>\nhello ${cm}\nworld\n</div>|${cm}|hello|world~text <!-- c --> more|<!-- c -->|text|more|text <!-- c --> more~> text <!-- c1\n> c2 --> more|<!-- c1|c2 -->|text|more~- first\n\n- text ${cm}|${cm}|text~\`<!-- c -->\`|<!-- c -->~\`\`\`html\n<!-- c -->\n\`\`\`|<!-- c -->~<div data-inline-chat-comments="1:1:1:99">safe</div>|safe~<details>\n<summary>Title</summary>\n\nBody ${cm}\n\n</details>|${cm}|Body|Title~<details>\n<summary>Title ${cm}</summary>\n\nBody\n</details>|${cm}|Title|Body~<details>\n<summary>Title</summary>\n\n${cm}\n\nBody\n</details>|${cm}|Body~<details>\n<summary>Title</summary>\nBody ${cm}\n</details>|${cm}|Body~<details>\n<summary>Title</summary>\n\n$$\ny\n$$\n\n</details>|y~<div>\nbody\n\nparagraph ${cm}\n\n</div>|${cm}|body|paragraph~<div>\n<p>first</p>\n${cm}\ntail\n</div>|${cm}|tail|first~<section>\n<p>first</p>\n${cm}\ntail\n</section>|${cm}|tail|first~${cm} text|${cm}|text~<!-- c1 --> text <!-- c2 -->|<!-- c1 -->|<!-- c2 -->|text~<!-- c1 --> <b>hi</b> <!-- c2 -->|<!-- c1 -->|<!-- c2 -->|hi~<span>\n${cm}\n</span>|${cm}~- first\n  </span> second|second~- - sub\n  </span> suffix|suffix~<span>\n\nhello\n\n${cm}\n\n</span>|${cm}|hello~<ins>\nbody\n\nparagraph ${cm}\n\n</ins>|${cm}|body|paragraph~<del>\nbody\n\nparagraph ${cm}\n\n</del>|${cm}|body~<a href="https://example.com">\n\nhello\n\n${cm}\n\n</a>|${cm}|hello~<b>\n\nhello\n\n${cm}\n\n</b>|${cm}~<em>\n\nhello\n\n${cm}\n\n</em>|${cm}~<strong>\n\nhello\n\n${cm}\n\n</strong>|${cm}~<kbd>\n\nhello\n\n${cm}\n\n</kbd>|${cm}~- first\n  </span> second ${cm}|second|${cm}~- - sub\n  </span> suffix ${cm}|suffix|${cm}~- first\n  </span>\n  second|second~- first\n  </span> second ${cm}\n  - child|second|${cm}|child~- <!-- c -->\n  </span> second ${cm}|second|${cm}~<div>\nbody\n\n${def}\n\nparagraph\n\n</div>|${def}|body|paragraph~<section>\nbody\n\n${def}\n\nparagraph\n\n</section>|${def}|body|paragraph~<div>\nbody\n\nparagraph\n\n${def}\n\n</div>|${def}~<dl>\n<dt>Term</dt>\n<dd>\n\nDefinition\n\n${def}\n\nMore\n\n</dd>\n</dl>|${def}|Term|Definition|More~<dl>\n<dt>Term</dt>\n\n${def}\n\n<dd>Desc</dd>\n</dl>|${def}|Term|Desc~> <dl>\n> <dt>Term</dt>\n>\n> ${def}\n>\n> <dd>Desc</dd>\n> </dl>|${def}|Term|Desc~- <dl>\n  <dt>Term</dt>\n\n  ${def}\n\n  <dd>Desc</dd>\n  </dl>|${def}|Desc~<details>\n<summary>T</summary>\n\n<dl>\n<dt>Term</dt>\n\n${def}\n\n<dd>Desc</dd>\n</dl>\n\n</details>|${def}|Desc~<div>\n<dl>\n<dt>Term</dt>\n\n${def}\n\n<dd>Desc</dd>\n</dl>\n</div>|${def}|Desc~<ins>\nfirst\n\n${def}\n\n<img src="a.png" alt="x">\n\n</ins>|${def}|first|<img src="a.png" alt="x">~<span>\nfirst\n\n${def}\n\n<img src="a.png" alt="x">\n\n</span>|${def}|first~<del>\nfirst\n\n${def}\n\n<img src="a.png" alt="x">\n\n</del>|${def}~<a href="https://example.com">\nfirst\n\n${def}\n\n<img src="a.png" alt="x">\n\n</a>|${def}~<div>\n<ins>\nfirst\n\n${def}\n\n<img src="a.png" alt="x">\n\n</ins>\n</div>|${def}|first|<img src="a.png" alt="x">~> <ins>\n> first\n>\n> ${def}\n>\n> <img src="a.png" alt="x">\n>\n> </ins>|${def}|first~<img src="a.png" alt="x">|<img src="a.png" alt="x">~<table>\n<tr>\n<td>\n\nhello\n\n${def}\n\nworld\n\n</td>\n</tr>\n</table>|${def}|hello|world~<table>\n<tr><td>first</td></tr>\n\n${def}\n\n<tr><td>second</td></tr>\n</table>|${def}|first|second~> <table>\n> <tr><td>first</td></tr>\n>\n> ${def}\n>\n> <tr><td>second</td></tr>\n> </table>|${def}|first|second~<div>\nbody\n\n<table>\n<tr><td>first</td></tr>\n\n${def}\n\n<tr><td>second</td></tr>\n</table>\n\n</div>|${def}|body|second~<details>\n<summary>\nTitle\n\n${def}\n\nMore\n</summary>\n\nBody\n</details>|${def}|Title|More~<p>\nfirst\n\n${def}\n\n<img src="a.png" alt="x">\n\n</p>|${def}|first|<img src="a.png" alt="x">~<h1>\nfirst\n\n${def}\n\nsecond\n</h1>|${def}|first|second`
it.each(both(s10))('R10 %s -> %s (v=%s)', async (raw, text, v) => {
  const { source, item } = caseAnchor(v ? raw.replace('1:1:1', '245:1:245') : raw, text, v, 'r9')
  const ok = (!text.startsWith('<!--') && text !== 'c2 -->' && text !== def) || raw.includes('`')
  const r = await mount(v, source, [item])
  const got = [await rv(item), r.querySelector('[data-inline-chat-tight-span]')]
  expect(got).toEqual([ok ? okRes : unavail, null])
  expect(ok || (!r.scrollTop && !r.querySelector(`${border},button,[data-index="120"]`))).toBe(true)
})
it('R10 covers footnote-wrapped raw HTML and contiguous highlight across comments', async () => {
  const [a, t, m] = [anchor('fa', 12, 5, 6), anchor('ft', 12, 7, 20), anchor('mid', 1, 3, 23)]
  const r1 = await virtualPreview(wrap(`<div>\na ${tl}\n</div>`), [a, t])
  expect([await rv(t), r1.scrollTop, await rv(a)]).toEqual([unavail, 0, okRes])
  const r2 = (cleanup(), connectedPreview('- text <!-- c --> more', [m]))
  const res = [await rv(m), ranges('').map(String), r2.querySelector('li>span')]
  expect(res).toEqual([okRes, ['text  more'], null])
})
it.each([false, true])('R11 splits large table (comment=%s)', async (c) => {
  const row = (i: number) => `| r${i}${c && i === 150 ? ` ${cm}` : ''} | b | c | d | e |`
  const src = `| Col A | Col B | Col C | Col D | Col E |\n| --- | --- | --- | --- | --- |\n${Array.from({ length: 400 }, (_, i) => row(i)).join('\n')}`
  const [{ tree, document: d0 }, col] = [parseDoc(src), src.split('\n')[152].indexOf(cm) + 1]
  const over = tree.children.filter((n, i) => dt.renderMarkdownPreviewBlock(n, i).oversized)
  expect([d0.blocks.length, over.length]).toEqual([50, 0])
  const [v, h0] = [anchor(`tv-${c}`, 157, 3, 7), anchor(`tc-${c}`, 157, col, col + 16)]
  const r = await virtualPreview(`${prefix}${src}`, c ? [v, h0] : [v])
  const x = [c ? await rv(h0) : unavail, r.scrollTop, r.querySelector(`${border},button`)]
  const y = [x, await rv(v), !!r.querySelector('table'), !!r.textContent?.includes('too large')]
  expect(y).toEqual([[unavail, 0, null], okRes, true, false])
})
const q12 = `carousel|.markdown-annotation-block>[data-orca-image-carousel];mermaid|.markdown-annotation-block>.code-block-wrapper-diagram;math|[data-source-line]>.katex-display;<dl|.markdown-annotation-block>p;<table|.markdown-annotation-block>table;<ins|ins;<span><div|.markdown-annotation-block>div;<span><h1|.markdown-annotation-block>h1;<span><blockquote|.markdown-annotation-block>blockquote;<a href|a p;|.markdown-annotation-block>.code-block-wrapper>pre`
const s12 = `${p12}|${cm}|hello~<pre>\n${cm}\nhello\n</pre>|${cm}|hello~> ${p12}|${cm}~- ${p12}|${cm}~<details>\n<summary>T</summary>\n\n${p12}\n\n</details>|${cm}~<div>\n${p12}\n</div>|${cm}~<pre><code class="language-mermaid">graph TD ${cm}</code></pre>|${cm}|graph TD~> <pre><code class="language-mermaid">graph TD ${cm}</code></pre>|${cm}~- <pre><code class="language-mermaid">graph TD ${cm}</code></pre>|${cm}~<details>\n<summary>T</summary>\n\n<pre><code class="language-mermaid">graph TD ${cm}</code></pre>\n\n</details>|${cm}~<div>\n<pre><code class="language-mermaid">graph TD ${cm}</code></pre>\n</div>|${cm}~<pre><code class="language-carousel">![a](a.png)\n${cm}</code></pre>|${cm}|![a](a.png)~> <pre><code class="language-carousel">![a](a.png)\n${cm}</code></pre>|${cm}~<div>\n<pre><code class="language-carousel">![a](a.png)\n${cm}</code></pre>\n</div>|${cm}~\`\`\`ts\n${cm}\n\`\`\`|${cm}~\`\`\`mermaid\ngraph TD\n\`\`\`|graph TD~<dl>\n<dt>Term</dt>\n<dd>\n\nDefinition\n\n${def}\n\nMore\n\n</dd>\n</dl>|${def}|Term~<table>\n<tr>\n<td>\n\nhello\n\n${def}\n\nworld\n\n</td>\n</tr>\n</table>|${def}|hello~<ins>\nfirst\n\n${def}\n\n<img src="a.png" alt="x">\n\n</ins>|${def}|<img src="a.png" alt="x">~<div><pre>\nhello\n\n${def}\n\nworld\n</pre></div>|${def}|hello|world~<span><pre>\nhello\n\n${def}\n\nworld\n</pre></span>|${def}|hello|world~<span><pre>\nhello ${cm} mid\n\n${def}\n\nworld\n</pre></span>|${cm}|${def}|mid~<!-- c --><pre>\nhello\n\n${def}\n\nworld\n</pre>|${def}|hello|world~<details>\n<summary>T</summary><pre>\nhello\n\n${def}\n\nworld\n</pre>\n</details>|${def}|hello|world~<section><pre>\nhello\n\n${def}\n\nworld\n</pre></section>|${def}|hello|world~> <div><pre>\n> hello\n>\n> ${def}\n>\n> world\n> </pre></div>|${def}|hello|world~- <div><pre>\n  hello\n\n  ${def}\n\n  world\n  </pre></div>|${def}|hello|world~<div><pre><code class="language-mermaid">\ngraph TD\n\n${def}\n\nA --> B\n</code></pre></div>|${def}|graph TD|A --> B~<div><pre><code class="language-carousel">\n![a](a.png)\n\n${def}\n\n![b](b.png)\n</code></pre></div>|${def}|![a](a.png)|![b](b.png)~<div><pre><code class="language-math">\nx + y\n\n${def}\n\na + b\n</code></pre></div>|${def}|x + y|a + b~<pre>\nhello\n\n${def}\n\nworld\n</pre>|${def}|hello|world~<pre><code class="language-mermaid">\ngraph TD\n\n${def}\n\nA --> B\n</code></pre>|${def}|graph TD|A --> B~\`\`\`ts\nhello\n\n${def}\n\nworld\n\`\`\`|${def}~<span><pre>\n[[doc]]\n</pre></span>|[[doc]]~<span><pre>\na [[doc]] x\n</pre></span>|a |[[doc]]|x~<span><pre>\n[[doc]]     tail\n</pre></span>|[[doc|tail~<span><pre>\na     https://example.com。x\n</pre></span>|https://example.com|。|。x~<span><pre>\n*https://example.com*。\n</pre></span>|https://example.com|。~<span><pre>\n[[a]] [[b]]\n\n${def}\n\nworld\n</pre></span>|[[a]]|[[b]]|${def}|world~<span><pre>\n[[doc]] ${cm}\n\n${def}\n\nworld\n</pre></span>|[[doc]]|${cm}|${def}|world~<span><pre>\na [[doc]] longword ${cm}\n\n${def}\n\nworld\n</pre></span>|[[doc]]|longword|${cm}|${def}|world~<span><div>\na [[doc]] z\n\n${def}\n\nworld\n</div></span>|[[doc]]|z|${def}|world~<span><h1>\na [[doc]] x\n</h1></span>|[[doc]]|x~<span><blockquote>\n[[doc]]\n\n${def}\n\nworld\n</blockquote></span>|[[doc]]|${def}|world~<ins><pre>\n[[doc]]\n</pre></ins>|[[doc]]~<span><pre>\n[md](https://example.com)\n</pre></span>|https://example.com~<span><div>\n[md](https://example.com)\n</div></span>|https://example.com~<span><h1>\n[md](https://example.com)\n</h1></span>|https://example.com~<span><pre>\n[![alt](a.png)](https://example.com)\n</pre></span>|https://example.com~<span><pre>\n[md ${cm}](https://example.com)\n</pre></span>|${cm}|https://example.com~<a href="https://example.com">\n\nhello\n\n${def}\n\n</a>|${def}|hello`
const r12 = both(s12).flatMap((x) => [false, true].map((m) => [...x, m] as const))
it.each(r12)('R12 %s -> %s (v=%s, rev=%s)', async (raw, text, v, rm) => {
  const { source, item } = caseAnchor(raw, text, v, `r9${rm}`)
  const ok = (text !== cm && (text !== def || raw.startsWith('<pre>'))) || raw.includes('`')
  const [r, q0] = [await mount(v, source, [item], rm), `${border},[data-inline-chat-glyph-badge]`]
  const w = !rm || v || !!r.querySelector(rows(q12).find(([k]) => raw.includes(k))![1])
  const ok0 = ok || (!r.scrollTop && !r.querySelector(`${q0},[data-index="120"]`))
  expect([await rv(item), ok0, w]).toEqual([ok ? okRes : unavail, true, true])
})
