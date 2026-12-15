// @vitest-environment happy-dom
import { Editor } from '@tiptap/core'
import { cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../shared/execution-host/execution-host'
import type {
  ResolvedInlineAnchor,
  ResolveInlineChatsForFileResult
} from '../../../../../shared/inline-chat/inline-chat-types'
import { useAppStore } from '@/store/index'
import { makeWorktree } from '@/store/slices/worktrees/worktree.test-fixture'
import { buildInlineChatFileResolutionKey } from '@/store/slices/inline-chat/inline-chat-store-keys'
import { createRichMarkdownEditorCodec } from '../../editor/rich-markdown/document/rich-markdown-source-transport'
import { createMarkdownPreviewBlockReveal } from '../../editor/markdown-preview/viewport/VirtualMarkdownPreviewBody'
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
import { installMarkdownPreviewAnchors } from '../surfaces/use-markdown-preview-inline-chat-anchors'
import { installRichMarkdownAnchors } from '../surfaces/use-rich-markdown-inline-chat-anchors'
import { useMarkdownRail, type MarkdownRail } from './rail'

const initial = useAppStore.getState()
const resources: (() => void)[] = []
afterEach(() => {
  for (const dispose of resources.splice(0).toReversed()) {
    dispose()
  }
  cleanup()
  clearInlineChatLoadCoordinatorForTests()
  useAppStore.setState(initial, true)
  vi.unstubAllGlobals()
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

it('shares a reconciled file resolution, projects dirty lines into the live rich document and opens the grouped thread without moving the selection', async () => {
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
    anchored: [anchor('second', 6, 8, 10), anchor('first', 6, 3, 5), anchor('diagram', 9, 1, 6)],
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
      baselineText: baseline,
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
