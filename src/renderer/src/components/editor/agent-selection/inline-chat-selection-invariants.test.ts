// @vitest-environment happy-dom

import { Editor } from '@tiptap/react'
import * as monaco from 'monaco-editor/esm/vs/editor/editor.api.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import { useState } from 'react'
import { composeWorktreeId } from '../../../../../shared/worktree/id'
import { useAppStore } from '@/store/index'
import { makeOpenFile } from '@/store/slices/editor/types/open-file.test-fixture'
import { makeWorktree } from '@/store/slices/worktrees/worktree.test-fixture'
import {
  FIXTURE_ANCHORED_COMMIT,
  FIXTURE_UNANCHORED_ITEMS
} from '@/components/inline-chat/inline-chat-drawer-data.test-fixture'
import { useSectionDraftSources } from '@/components/inline-chat/InlineChatSectionDrawer'
import { resolveEditorPanelInlineChatDrawerTarget } from '@/components/inline-chat/inline-chat-file-drawer-targets'
import { buildInlineChatRevealAnchorRequest } from '@/components/inline-chat/inline-chat-reveal-contract'
import { revealInlineChatAnchorViaRegisteredSurface } from '@/components/inline-chat/inline-chat-surface-registry'
import { useInlineChatDrawerController } from '@/components/inline-chat/use-inline-chat-drawer-controller'
import { useInlineChatProjectionSource } from '@/components/inline-chat/use-inline-chat-floating-projection'
import { useSectionNavigation } from '../combined-diff/scroll-viewport/combined-diff-section-list'
import { usePendingSectionReveal } from '../diff/sections/diff-section-item-props'
import { useCombinedDiffSectionSelection } from '../diff/sections/use-combined-diff-section-selection'
import {
  buildDiffViewerInlineChatSelectionMeta,
  revealDiffInlineChatAnchor
} from '../diff/monaco-view/diff-viewer-props'
import {
  captureCombinedSectionSource,
  stampCombinedDiffResult
} from '../loading/editor-panel-content-types'
import { resolveMarkdownVisibleSelectionToSourceRange } from '@/components/inline-chat/markdown/markdown-inline-anchor-mapper'
import { extractFrontMatter } from '../markdown/source-scanning/markdown-frontmatter'
import { createRichMarkdownEditorCodec } from '../rich-markdown/document/rich-markdown-source-transport'
import { encodeRawMarkdownHtmlForRichEditor } from '../rich-markdown/raw-source/raw-markdown-html'
import { createRichMarkdownExtensions } from '../rich-markdown/schema/rich-markdown-extensions'
import { countNormalizedVisibleOccurrencesBefore } from './inline-chat-markdown-occurrence'
import { resolveMarkdownPreviewSourceCoordinates } from './inline-chat-markdown-preview-source-alignment'
import { installMonacoInlineChatActionBinding } from './inline-chat-monaco-action-binding'
import {
  hasFastMonacoPrimaryInlineChatSelection,
  hasValidMonacoPrimaryInlineChatSelection,
  normalizeMonacoPrimarySelectionRange,
  readMonacoPrimaryInlineChatSelection,
  type MonacoPrimarySelectionEditorLike,
  type MonacoPrimarySelectionLike
} from './inline-chat-monaco-selection-reader'
import { readRichMarkdownInlineChatSelection } from './inline-chat-rich-markdown-selection-reader'
import {
  buildInlineChatDirtyBufferSafely,
  resolveVerifiedInlineChatSelectionPayload
} from './inline-chat-selection-opener'

const HEAD_SHA = '1111111111111111111111111111111111111111'
const COMMIT_SHA = '3333333333333333333333333333333333333333'

vi.mock('../diff/sections/DiffSectionItem', () => ({}))

describe('combined diff reveal lifecycle', () => {
  const sectionKey = 'staged:app.ts'
  const request = buildInlineChatRevealAnchorRequest({
    anchor: FIXTURE_ANCHORED_COMMIT,
    fileId: 'tab',
    viewStateId: 'pane',
    filePath: '/repo/app.ts',
    relativePath: 'app.ts',
    surfaceKind: 'monaco-diff-original',
    viewTarget: { kind: 'commit', commitSha: HEAD_SHA },
    sectionKey,
    side: 'original'
  })

  it.each([true, false])(
    'retains offscreen original across collapse and unresolved layout, then returns the effective result (%s)',
    async (sideBySide) => {
      const editor = { getModel: () => row }
      const row = {
        key: sectionKey,
        path: 'app.ts',
        status: 'modified',
        originalContent: '',
        modifiedContent: '',
        dirty: false,
        loading: false,
        diffResult: null,
        largeDiffRenderLimit: null
      }
      const positions: number[] = []
      const initialProps: { mounted: boolean; layout: boolean | null } = {
        mounted: false,
        layout: null
      }
      const hook = renderHook(
        ({ mounted, layout }) => {
          const [collapsed, setCollapsed] = useState(true)
          const navigation = useSectionNavigation(
            [{ ...row, collapsed }],
            { scrollToIndex: (index) => positions.push(index) },
            () => setCollapsed(false),
            true,
            'tab',
            'pane'
          )
          usePendingSectionReveal(
            navigation,
            sectionKey,
            mounted ? editor : null,
            layout,
            undefined,
            false,
            () => (layout ? { handled: true } : { handled: false, reason: 'requires-side-by-side' })
          )
          return { pending: navigation.pending, collapsed }
        },
        { initialProps }
      )
      try {
        let outcome: ReturnType<typeof revealInlineChatAnchorViaRegisteredSurface> | undefined
        act(() => {
          outcome = revealInlineChatAnchorViaRegisteredSurface(request)
        })
        expect(hook.result.current).toMatchObject({ pending: request, collapsed: false })
        expect(positions).toEqual([0])
        hook.rerender({ mounted: true, layout: null })
        expect(hook.result.current.pending).toBe(request)
        await act(async () => hook.rerender({ mounted: true, layout: sideBySide }))
        expect(await outcome).toEqual(
          sideBySide ? { handled: true } : { handled: false, reason: 'requires-side-by-side' }
        )
      } finally {
        hook.unmount()
      }
    }
  )

  it('waits for the first diff, visible range and measured row height; cancels on replacement, disposal or timeout', async () => {
    vi.useFakeTimers()
    const viewport = document.createElement('div')
    viewport.dataset.combinedDiffViewport = ''
    const node = document.createElement('div')
    viewport.append(node)
    document.body.append(viewport)
    let measured = 200
    Object.defineProperty(viewport, 'clientHeight', { value: 500 })
    Object.defineProperty(node, 'clientHeight', { get: () => measured })
    node.getBoundingClientRect = () =>
      DOMRect.fromRect({ y: -viewport.scrollTop, height: measured })
    let model = { getLineCount: () => 100 }
    let [ready, unfolded, visible, focused] = [false, false, false, false]
    const pane = {
      getContainerDomNode: () => node,
      getModel: () => model,
      getContentHeight: () => 4000,
      getScrollTop: () => 0,
      getTopForLineNumber: () => 2000,
      getVisibleRanges: () => (visible ? [{ startLineNumber: 10, endLineNumber: 30 }] : []),
      setSelection: () => void (unfolded = true),
      revealLineInCenter: () => {},
      focus: () => void (focused = true)
    }
    const diff = {
      getLineChanges: () => (ready ? [] : null),
      getOriginalEditor: () => pane,
      getModifiedEditor: () => pane
    }
    const reveal = () => revealDiffInlineChatAnchor(diff, request, true)
    try {
      const canceled = { handled: false, reason: 'unavailable' }
      const pendingModified = () =>
        revealDiffInlineChatAnchor(diff, { ...request, side: 'modified' }, false)
      const first = pendingModified()
      await expect(revealDiffInlineChatAnchor(diff, request, false)).resolves.toEqual({
        handled: false,
        reason: 'requires-side-by-side'
      })
      await expect(first).resolves.toEqual(canceled)
      const second = pendingModified()
      const invalid = { ...request, range: { ...request.range, endLine: 470 } }
      await expect(revealDiffInlineChatAnchor(diff, invalid, true)).resolves.toEqual(canceled)
      await expect(second).resolves.toEqual(canceled)
      const superseded = reveal()
      const active = reveal()
      await expect(superseded).resolves.toEqual({ handled: false, reason: 'unavailable' })
      expect(unfolded).toBe(false)
      ready = true
      vi.advanceTimersByTime(200)
      expect(unfolded).toBe(true)
      expect(focused).toBe(false)
      measured = 4000
      vi.advanceTimersByTime(200)
      expect(focused).toBe(false)
      visible = true
      vi.advanceTimersToNextFrame()
      await expect(active).resolves.toEqual({ handled: true })
      expect(viewport.scrollTop).toBe(1750)
      visible = false
      const swapped = reveal()
      model = { getLineCount: () => 100 }
      vi.advanceTimersToNextFrame()
      await expect(swapped).resolves.toEqual({ handled: false, reason: 'unavailable' })
      const timedOut = reveal()
      vi.advanceTimersByTime(5100)
      await expect(timedOut).resolves.toEqual({ handled: false, reason: 'unavailable' })
      viewport.remove()
      await expect(reveal()).resolves.toEqual({ handled: false, reason: 'unavailable' })
    } finally {
      viewport.remove()
      vi.useRealTimers()
    }
  })
})

const sel = (sL: number, sC: number, eL: number, eC: number): MonacoPrimarySelectionLike => ({
  startLineNumber: sL,
  startColumn: sC,
  endLineNumber: eL,
  endColumn: eC,
  isEmpty: () => false
})

function rangeTextFromLines(
  lines: readonly string[],
  {
    startLineNumber: sL,
    startColumn: sC,
    endLineNumber: eL,
    endColumn: eC
  }: Omit<MonacoPrimarySelectionLike, 'isEmpty'>
): string {
  if (sL === eL) {
    return (lines[sL - 1] ?? '').slice(sC - 1, eC - 1)
  }
  return Array.from({ length: eL - sL + 1 }, (_, i) => {
    const line = lines[sL + i - 1] ?? ''
    return i === 0 ? line.slice(sC - 1) : sL + i === eL ? line.slice(0, eC - 1) : line
  }).join('\n')
}

function makeMonacoEditor(
  lines: readonly string[],
  primary: MonacoPrimarySelectionLike | null,
  languageId = 'typescript'
): MonacoPrimarySelectionEditorLike & { getSelections: () => MonacoPrimarySelectionLike[] } {
  const fullText = lines.join('\n')
  const secondary = sel(lines.length, 1, lines.length, (lines.at(-1)?.length ?? 0) + 1)
  return {
    getModel: () => ({
      getLineCount: () => lines.length,
      getLineMaxColumn: (lineNumber) => (lines[lineNumber - 1]?.length ?? 0) + 1,
      getValueLengthInRange: (range) => rangeTextFromLines(lines, range).length,
      getValueInRange: (range) => rangeTextFromLines(lines, range),
      getLanguageId: () => languageId,
      getValue: () => fullText,
      getValueLength: () => fullText.length
    }),
    getSelection: () => primary,
    // Secondary cursor must NEVER be read or concatenated by the Inline Chat reader.
    getSelections: () => (primary ? [primary, secondary] : [secondary]),
    getContainerDomNode: () => ({ getBoundingClientRect: () => ({ left: 100, top: 200 }) }),
    getScrolledVisiblePosition: (pos) => ({
      top: (pos.lineNumber - 1) * 20,
      left: (pos.column - 1) * 8,
      height: 20
    })
  }
}

type PreviewCoordsArg = Parameters<typeof resolveMarkdownPreviewSourceCoordinates>[0]
const previewCoords = (
  overrides: Partial<PreviewCoordsArg> &
    Pick<
      PreviewCoordsArg,
      | 'content'
      | 'selectedVisibleText'
      | 'occurrence'
      | 'domBeforeNormalized'
      | 'domFirstBlockNormalized'
    >
) =>
  resolveMarkdownPreviewSourceCoordinates({
    isVirtualizedPreview: false,
    normalizedNeedle: overrides.selectedVisibleText,
    firstBlockLines: null,
    lastBlockLines: null,
    isSingleBlock: true,
    outerFirstLines: null,
    outerLastLines: null,
    virtualFirstLines: null,
    virtualLastLines: null,
    isCodeBlock: false,
    mdBlockStartLine: null,
    mdBlockEndLine: null,
    domLastBlockNormalized: null,
    ...overrides
  })

describe('inline-chat primary selection coordinate and dirty-buffer invariants', () => {
  it('reads only the primary Monaco selection and never concatenates secondary cursors', () => {
    const editor = makeMonacoEditor(
      ['const alpha = 1', 'const beta = 2', 'return alpha + beta'],
      sel(1, 7, 1, 12)
    )

    const captured = readMonacoPrimaryInlineChatSelection(editor, {
      relativePath: 'src/math.ts',
      worktreeId: 'wt-1'
    })

    expect(captured).not.toBeNull()
    expect(captured?.range).toEqual({ startLine: 1, startCol: 7, endLine: 1, endCol: 12 })
    expect(captured?.selectedRawText).toBe('alpha')
    expect(captured?.anchorRect).toEqual({ left: 148, top: 200, width: 40, height: 20 })
  })

  it('normalizes Monaco whole-line drag ending at (L+1, col 1) to (L, lineLength + 1) and rejects whitespace-only', () => {
    const editor = makeMonacoEditor(['first line', 'second line', '   \t  '], sel(1, 1, 2, 1))
    const captured = readMonacoPrimaryInlineChatSelection(editor, { relativePath: 'src/a.ts' })
    expect(captured?.range).toEqual({ startLine: 1, startCol: 1, endLine: 1, endCol: 11 })
    expect(captured?.selectedRawText).toBe('first line')

    // Collapsed after trailing-newline normalization (EOL of line 1 to col 1 of line 2).
    expect(
      normalizeMonacoPrimarySelectionRange(
        { startLineNumber: 1, startColumn: 11, endLineNumber: 2, endColumn: 1 },
        3,
        (line) => (line === 1 ? 11 : 12)
      )
    ).toBeNull()

    // Whitespace-only selection is rejected.
    const wsEditor = makeMonacoEditor(['first', '   \t  '], sel(2, 1, 2, 7))
    expect(readMonacoPrimaryInlineChatSelection(wsEditor, { relativePath: 'src/a.ts' })).toBeNull()
  })

  it('projects Markdown source selections to round-trippable dual-anchor visible metadata', () => {
    const lines = ['# Title', '', 'Hello **world**, hello **world** again.']
    const editor = makeMonacoEditor(lines, sel(3, 24, 3, 33), 'markdown')

    const captured = readMonacoPrimaryInlineChatSelection(editor, {
      relativePath: 'docs/guide.md',
      languageId: 'markdown'
    })
    expect(captured?.range).toEqual({ startLine: 3, startCol: 24, endLine: 3, endCol: 33 })
    expect(captured?.selectedVisibleText).toBe('world')
    expect(captured?.visibleTextOccurrence).toBe(1)
    expect(captured?.mdBlockStartLine).toBe(3)
    expect(captured?.mdBlockEndLine).toBe(3)

    const roundTripped = resolveMarkdownVisibleSelectionToSourceRange(lines.join('\n'), {
      selectedVisibleText: captured?.selectedVisibleText ?? '',
      visibleTextOccurrence: captured?.visibleTextOccurrence,
      mdBlockStartLine: captured?.mdBlockStartLine,
      mdBlockEndLine: captured?.mdBlockEndLine
    })
    expect(roundTripped?.range).toEqual({ startLine: 3, startCol: 26, endLine: 3, endCol: 31 })
  })

  it('counts overlapping and whitespace-collapsed visible occurrences before selection start', () => {
    expect(countNormalizedVisibleOccurrencesBefore('foo bar ', 'foo', 'foo')).toBe(1)
    expect(countNormalizedVisibleOccurrencesBefore('a', 'aa', 'aa')).toBe(1)
    expect(countNormalizedVisibleOccurrencesBefore('foo ', 'bar', 'bar')).toBe(0)
    expect(countNormalizedVisibleOccurrencesBefore('  ', ' foo', 'foo')).toBe(0)
    expect(countNormalizedVisibleOccurrencesBefore('foo\n  foo ', 'foo', 'foo')).toBe(2)
  })

  it('enforces exact 1 MiB UTF-8 and Unicode whitespace boundaries across preflight and capture', () => {
    const one = (s: string) => makeMonacoEditor([s], sel(1, 1, 1, s.length + 1))
    const oversizedEditor = one('a'.repeat(1024 * 1024 + 16))
    expect(hasFastMonacoPrimaryInlineChatSelection(oversizedEditor)).toBe(false)
    expect(hasValidMonacoPrimaryInlineChatSelection(oversizedEditor)).toBe(false)
    expect(
      readMonacoPrimaryInlineChatSelection(oversizedEditor, { relativePath: 'src/big.ts' })
    ).toBeNull()

    // 400k CJK chars = 400k UTF-16 code units (passes char cap) but 1.2 MB UTF-8 (> 1 MiB limit).
    const cjkEditor = one('汉'.repeat(400_000))
    expect(hasValidMonacoPrimaryInlineChatSelection(cjkEditor)).toBe(false)
    expect(
      readMonacoPrimaryInlineChatSelection(cjkEditor, { relativePath: 'src/cjk.ts' })
    ).toBeNull()

    // 300k CJK chars = 900 KB UTF-8 (within 1 MiB limit) and 400k ASCII chars remain valid.
    expect(hasValidMonacoPrimaryInlineChatSelection(one('汉'.repeat(300_000)))).toBe(true)
    expect(hasValidMonacoPrimaryInlineChatSelection(one('a'.repeat(400_000)))).toBe(true)

    // ASCII and Unicode (U+3000 ideographic space) whitespace-only selections reject consistently.
    const hugeWsEditor = one(' '.repeat(10_000))
    expect(hasValidMonacoPrimaryInlineChatSelection(hugeWsEditor)).toBe(false)
    expect(
      readMonacoPrimaryInlineChatSelection(hugeWsEditor, { relativePath: 'src/ws.ts' })
    ).toBeNull()

    const ideographicWsEditor = one('\u3000\u3000\u3000')
    expect(hasFastMonacoPrimaryInlineChatSelection(ideographicWsEditor)).toBe(false)
    expect(hasValidMonacoPrimaryInlineChatSelection(ideographicWsEditor)).toBe(false)
    expect(
      readMonacoPrimaryInlineChatSelection(ideographicWsEditor, { relativePath: 'src/ws.ts' })
    ).toBeNull()

    // Mixed valid CJK with surrounding U+3000 ideographic spaces stays valid and captures exact range.
    const mixedCjkEditor = one('\u3000汉\u3000')
    expect(hasFastMonacoPrimaryInlineChatSelection(mixedCjkEditor)).toBe(true)
    expect(hasValidMonacoPrimaryInlineChatSelection(mixedCjkEditor)).toBe(true)
    const capturedMixedCjk = readMonacoPrimaryInlineChatSelection(mixedCjkEditor, {
      relativePath: 'src/cjk.ts'
    })
    expect(capturedMixedCjk?.range).toEqual({ startLine: 1, startCol: 1, endLine: 1, endCol: 4 })
    expect(capturedMixedCjk?.selectedRawText).toBe('\u3000汉\u3000')
  })

  it('verifies Preview DOM-to-source alignment, rejects context-dependent ref slices, and preserves valid Markdown shapes', () => {
    const span = (startLine: number, endLine = startLine) => ({ startLine, endLine })
    const block = (s: number, e = s, outer = span(s, e)) => ({
      firstBlockLines: span(s, e),
      lastBlockLines: span(s, e),
      outerFirstLines: outer,
      outerLastLines: outer,
      mdBlockStartLine: s,
      mdBlockEndLine: e
    })
    // 1. Large virtualized doc with external ref def: isolated slice must refuse rather than anchoring hidden `[source]` cols 7-13.
    const filler = 'Lorem ipsum dolor sit amet consectetur adipiscing elit 1234567890.\n\n'.repeat(
      15_100
    )
    const hugeRefDoc = `[See][source] then source\n\n${filler}[source]: https://example.org\n`
    const refArgs = {
      selectedVisibleText: 'source',
      occurrence: 0,
      ...block(1),
      domBeforeNormalized: 'See then',
      domFirstBlockNormalized: 'See then source'
    }
    expect(hugeRefDoc.length).toBeGreaterThan(1_025_000)
    expect(
      previewCoords({ content: hugeRefDoc, isVirtualizedPreview: true, ...refArgs })
    ).toBeNull()

    // 2. Ordinary small doc with external ref def resolves final visible `source` to exact cols 20-26.
    const resolvedSmallRef = previewCoords({
      content: '[See][source] then source\n\n[source]: https://example.org\n',
      ...refArgs
    })
    expect(resolvedSmallRef?.range).toEqual({ startLine: 1, startCol: 20, endLine: 1, endCol: 26 })
    expect(resolvedSmallRef?.selectedRawText).toBe('source')

    // 3. Callout body (`> [!NOTE]\n> Another Note in body`) with frontmatter + repeated inline link text stay exact.
    const calloutWithFrontmatter =
      '---\ntitle: Demo\n---\n\n> [!NOTE]\n> Another Note in body\n\n[See](https://example.org) repeat and repeat\n'
    const calloutBody = previewCoords({
      content: calloutWithFrontmatter,
      selectedVisibleText: 'Note',
      occurrence: 0,
      ...block(6, 6, span(5, 6)),
      domBeforeNormalized: 'Another',
      domFirstBlockNormalized: 'Another Note in body'
    })
    expect(calloutBody?.range).toEqual({ startLine: 6, startCol: 11, endLine: 6, endCol: 15 })

    const repeatedInlineLink = previewCoords({
      content: calloutWithFrontmatter,
      isVirtualizedPreview: true,
      selectedVisibleText: 'repeat',
      occurrence: 1,
      ...block(8),
      domBeforeNormalized: 'See repeat and',
      domFirstBlockNormalized: 'See repeat and repeat'
    })
    expect(repeatedInlineLink?.range).toEqual({
      startLine: 8,
      startCol: 39,
      endLine: 8,
      endCol: 45
    })
    expect(repeatedInlineLink?.visibleTextOccurrence).toBe(1)

    // 4. Unbounded small-doc lookups fail closed instead of falling back to unrelated prose;
    //    verified display-math bounds resolve strictly to the math block and refuse stale/broad bounds.
    const mathAndProse = '$$\nx + 1\n$$\n\nother x x x x\n'
    expect(
      previewCoords({
        content: mathAndProse,
        selectedVisibleText: 'x',
        occurrence: 2,
        isSingleBlock: false,
        domBeforeNormalized: 'x+1 x + 1',
        domFirstBlockNormalized: null
      })
    ).toBeNull()

    const displayMath = {
      content: mathAndProse,
      isDisplayMathSelection: true,
      selectedVisibleText: 'x',
      occurrence: 0,
      domBeforeNormalized: '',
      domFirstBlockNormalized: 'x+1'
    }
    const verifiedDisplayMath = previewCoords({ ...displayMath, ...block(1, 3) })
    expect(verifiedDisplayMath?.range).toEqual({ startLine: 1, startCol: 1, endLine: 3, endCol: 3 })
    expect(verifiedDisplayMath?.selectedRawText).toBe('$$\nx + 1\n$$')
    expect(verifiedDisplayMath?.selectedVisibleText).toBeNull()

    // Stale/broad display-math bounds (pointing to L5 prose or spanning L1..L5) must refuse.
    for (const stale of [span(5), span(1, 5)]) {
      expect(previewCoords({ ...displayMath, ...block(stale.startLine, stale.endLine) })).toBeNull()
    }

    // Ordinary repeated prose `x` after display math resolves to exact L5 columns.
    const proseSecondX = previewCoords({
      content: mathAndProse,
      selectedVisibleText: 'x',
      occurrence: 1,
      ...block(5),
      domBeforeNormalized: 'other x',
      domFirstBlockNormalized: 'other x x x x'
    })
    expect(proseSecondX?.range).toEqual({ startLine: 5, startCol: 9, endLine: 5, endCol: 10 })
    expect(proseSecondX?.selectedRawText).toBe('x')
  })

  it('maps Rich Markdown Setext headings with frontmatter via verified source and refuses lossy/unverifiable coordinates', () => {
    const codec = createRichMarkdownEditorCodec()
    const fullWithFrontmatter = '---\ntitle: Demo\n---\nTitle\n=====\n\nBody'
    const frontMatter = extractFrontMatter(fullWithFrontmatter)
    const bodyOnly = frontMatter ? frontMatter.body : fullWithFrontmatter
    const root = document.createElement('div')
    document.body.appendChild(root)
    const editor = new Editor({
      element: root,
      extensions: createRichMarkdownExtensions({ codec }),
      content: encodeRawMarkdownHtmlForRichEditor(bodyOnly, codec),
      contentType: 'markdown'
    })

    try {
      let bodyFrom = -1
      let bodyTo = -1
      editor.state.doc.descendants((node, pos) => {
        if (node.isText && node.text === 'Body') {
          bodyFrom = pos
          bodyTo = pos + node.text.length
          return false
        }
        return true
      })
      expect(bodyFrom).toBeGreaterThan(0)
      editor.commands.setTextSelection({ from: bodyFrom, to: bodyTo })

      const readRich = (markdownSource: string | null) =>
        readRichMarkdownInlineChatSelection({
          editor,
          root,
          relativePath: 'docs/guide.md',
          worktreeId: 'wt-1',
          markdownSource
        })
      // Without verified source, must refuse rather than falling back to canonical `# Title\n\nBody` (line 3).
      expect(readRich(null)).toBeNull()

      // With verified Setext source, `Body` maps to exact line 4 (not canonical line 3).
      const setextCaptured = readRich('Title\n=====\n\nBody')
      expect(setextCaptured?.range).toEqual({ startLine: 4, startCol: 1, endLine: 4, endCol: 5 })
      expect(setextCaptured?.selectedRawText).toBe('Body')

      // With YAML frontmatter + Setext heading, `Body` maps to exact line 7.
      const frontmatterCaptured = readRich(fullWithFrontmatter)
      expect(frontmatterCaptured?.range).toEqual({
        startLine: 7,
        startCol: 1,
        endLine: 7,
        endCol: 5
      })
      expect(frontmatterCaptured?.selectedRawText).toBe('Body')

      // Diverged/unaligned source must fail closed instead of guessing coordinates.
      expect(readRich('Title\n=====\n\nCompletely different paragraph')).toBeNull()
    } finally {
      editor.destroy()
      root.remove()
    }
  })

  it('omits dirtyBuffer on read-only sides, refuses missing/oversized dirty text, and keeps compact hunks', () => {
    const range = { startLine: 1, startCol: 1, endLine: 1, endCol: 5 }
    const dirtyBuf = (overrides: Partial<Parameters<typeof buildInlineChatDirtyBufferSafely>[0]>) =>
      buildInlineChatDirtyBufferSafely({
        viewTarget: { kind: 'working-tree', headSha: HEAD_SHA },
        isDiffOriginalSide: false,
        isDirty: true,
        baselineText: 'old',
        liveText: null,
        range,
        ...overrides
      })
    expect(dirtyBuf({ viewTarget: { kind: 'commit', commitSha: COMMIT_SHA } })).toEqual({
      ok: true,
      dirtyBuffer: undefined
    })
    expect(dirtyBuf({ isDiffOriginalSide: true })).toEqual({ ok: true, dirtyBuffer: undefined })
    // Dirty writable source with missing/null liveText must fail closed rather than anchoring to disk.
    expect(dirtyBuf({})).toEqual({ ok: false })
    expect(dirtyBuf({ viewTarget: { kind: 'folder' }, liveText: undefined })).toEqual({ ok: false })
    expect(dirtyBuf({ liveText: 'new' })).toEqual({
      ok: true,
      dirtyBuffer: { kind: 'full', content: 'new' }
    })
    // Large dirty files (> 1 MiB) retain compact hunk payloads when baselineText is provided.
    const filler = Array.from({ length: 22_000 }, (_, i) => `line-${i}-${'x'.repeat(45)}`).join(
      '\n'
    )
    const compact = dirtyBuf({
      baselineText: `header\n${filler}`,
      liveText: `header-edited\n${filler}`,
      range: { startLine: 1, startCol: 1, endLine: 1, endCol: 14 }
    })
    expect(compact.ok).toBe(true)
    if (compact.ok) {
      expect(compact.dirtyBuffer?.kind).toBe('hunks')
    }
    // > 1 MiB single selected line triggers buildInlineChatDirtyBufferPayload throw; must refuse ({ ok: false }).
    expect(
      dirtyBuf({
        liveText: 'x'.repeat(1024 * 1024 + 32),
        range: { startLine: 1, startCol: 1, endLine: 1, endCol: 10 }
      })
    ).toEqual({ ok: false })
  })
})

describe('real Monaco bare-CR inline-chat proof invariants', () => {
  const initial = useAppStore.getState()
  const [repoId, repoPath, rel, indexOid] = ['repo', '/repo', 'new.ts', 'c'.repeat(40)]
  const worktreeId = composeWorktreeId(repoId, repoPath)
  const models: monaco.editor.ITextModel[] = []
  const baseFile = makeOpenFile({
    id: 'combined',
    worktreeId,
    mode: 'diff',
    filePath: repoPath,
    relativePath: '',
    diffSource: 'combined-uncommitted'
  })
  afterEach(() => {
    cleanup()
    models.splice(0).forEach((m) => m.dispose())
    useAppStore.setState(initial, true)
  })
  it.each([
    ['single', 'staged', false, 'foo stable\rfoo other\n', 2],
    ['single', 'unstaged', true, 'foo stable\rfoo other\n', 2],
    ['combined', 'staged', false, 'foo stable\rfoo other\n', 2],
    ['combined', 'unstaged', true, 'foo stable\rfoo other\n', 2],
    ['single', 'unstaged', false, 'foo other\rbar\n', 1],
    ['combined', 'unstaged', false, 'foo other\rbar\n', 1]
  ] as const)(
    'withholds bare-CR %s %s (original=%s) proof from real Monaco and fails closed',
    async (scope, area, original, rawBody, line) => {
      const sent: unknown[] = []
      const deny = async (req: unknown) => {
        sent.push(req)
        throw new Error('unexpected')
      }
      const activeFile =
        scope === 'combined'
          ? baseFile
          : { ...baseFile, filePath: '/repo/new.ts', relativePath: rel, diffSource: area }
      const wt = makeWorktree({
        id: worktreeId,
        repoId,
        path: repoPath,
        hostId: 'local',
        head: HEAD_SHA
      })
      useAppStore.setState({
        repos: [
          { id: repoId, path: repoPath, displayName: 'repo', addedAt: 0, badgeColor: '#000' }
        ],
        worktreesByRepo: { [repoId]: [wt] },
        activeWorktreeId: worktreeId,
        activeTabType: 'editor',
        activeView: 'terminal',
        openFiles: [activeFile],
        activeFileId: activeFile.id,
        inlineChatCapabilitiesByHost: { local: { supported: true, supportsIndexProof: true } },
        resolveInlineChatFile: () => new Promise(() => {}),
        ensureInlineChatRepoSubscribed: () => () => {},
        createInlineChat: deny,
        reanchorInlineChat: deny
      })
      const st = { path: rel, indexOid, added: 1, removed: 1, status: 'modified' as const }
      useAppStore.getState().setGitStatus(worktreeId, {
        head: HEAD_SHA,
        conflictOperation: 'unknown',
        entries: [
          { ...st, area: 'staged' },
          { ...st, area: 'unstaged' }
        ]
      })
      const diff = {
        kind: 'text' as const,
        originalContent: original ? rawBody : 'foo first\n',
        modifiedContent: original ? 'bar\n' : rawBody,
        originalIsBinary: false as const,
        modifiedIsBinary: false as const,
        headSha: HEAD_SHA,
        indexOid
      }
      const side = original ? ('original' as const) : ('modified' as const)
      const state = useAppStore.getState()
      let drawer
      if (scope === 'combined') {
        const entry = { area, path: rel, status: 'modified' as const }
        const src = captureCombinedSectionSource(state, baseFile, entry)
        const row = {
          ...entry,
          ...diff,
          key: `${area}:${rel}`,
          dirty: false,
          collapsed: false,
          loading: false,
          largeDiffRenderLimit: null,
          diffResult: stampCombinedDiffResult(diff, src, src)
        }
        const opt = {
          fileId: baseFile.id,
          viewStateId: baseFile.id,
          visible: true,
          sideBySide: true,
          isLargeDiffLimited: false
        }
        drawer = renderHook(() => {
          const d = useCombinedDiffSectionSelection(
            { current: null },
            null,
            row,
            'typescript',
            worktreeId,
            opt
          )!
          useSectionDraftSources(d)
          return d
        }).result.current
      } else {
        const t = resolveEditorPanelInlineChatDrawerTarget({
          state,
          activeFile,
          gitStatusEntries: state.gitStatusByWorktree[worktreeId],
          isSingleDiff: true,
          isChangesMode: false,
          isDiffSurface: true,
          isMarkdown: false,
          sideBySide: true,
          viewerDiffLimitState: 'unrestricted',
          diffContent: { ...diff, loadedHeadSha: HEAD_SHA }
        })!
        drawer = { ...t, indexOid, viewStateId: baseFile.id }
        renderHook(() => useInlineChatProjectionSource(drawer))
      }
      const disabled = original
        ? !drawer.originalViewTarget || drawer.originalTargetStale
        : drawer.primaryTargetStale
      expect(disabled).toBe(true)
      const model = monaco.editor.createModel(rawBody, 'typescript')
      models.push(model)
      let available = false
      const noop = () => ({ dispose: () => {} })
      const editor = {
        getModel: () => model,
        getSelection: () => new monaco.Selection(line, 1, line, 4),
        getContainerDomNode: () => document.createElement('div'),
        getScrolledVisiblePosition: () => ({ top: 1, left: 1, height: 18 }),
        createContextKey: <T extends monaco.editor.ContextKeyValue>(_k: string, _v: T) => ({
          set: (n: T | undefined) => void (available = Boolean(n))
        }),
        addAction: noop,
        onDidFocusEditorText: noop,
        onDidFocusEditorWidget: noop
      }
      const viewTarget = original ? drawer.originalViewTarget : drawer.primaryViewTarget
      const inlineChat =
        scope === 'single'
          ? buildDiffViewerInlineChatSelectionMeta({
              relativePath: rel,
              modelOwnerKey: baseFile.id,
              worktreeId,
              viewStateId: drawer.viewStateId,
              fileRepoHeadSha: HEAD_SHA,
              effectiveSideBySide: true,
              baseDisabled: false,
              originalDisabled: drawer.originalTargetStale,
              modifiedDisabled: drawer.primaryTargetStale,
              baselineText: drawer.primaryTargetStale ? null : rawBody
            })[original ? 'originalInlineChat' : 'modifiedInlineChat']
          : {
              fileId: drawer.fileId,
              section: drawer.section,
              viewTarget,
              combinedSectionArea: area,
              liveText: original ? undefined : drawer.liveText,
              baselineText: original ? rawBody : drawer.baselineText,
              isDirty: !original && drawer.sectionDirty,
              disabled
            }
      const binding = installMonacoInlineChatActionBinding({
        editor,
        dismissOffer: () => {},
        getMeta: () => ({
          relativePath: drawer.filePath,
          languageId: 'typescript',
          side,
          worktreeId,
          viewStateId: drawer.viewStateId,
          sectionKey: drawer.sectionKey,
          effectiveDiffLayout: 'side-by-side',
          inlineChat
        })
      })
      try {
        expect(model.getLineCount()).toBe(3)
        expect(model.getValue(undefined, true)).toBe(rawBody.replace('\r', '\n'))
        binding.syncAvailability({ exact: true })
        expect(available).toBe(false)
        let opened = true
        act(() => void (opened = binding.trigger()))
        expect(opened).toBe(false)
        expect(useAppStore.getState().inlineChatFloatingWindow).toBeNull()
        const ctrl = renderHook(() => useInlineChatDrawerController(drawer)).result
        act(() => ctrl.current.setOpen(true))
        const outcome = await act(async () =>
          ctrl.current.handleReanchorAnchor(FIXTURE_UNANCHORED_ITEMS[0])
        )
        expect(outcome.outcome).toBe(original ? 'no-selection' : 'forbidden')
        const captured = readMonacoPrimaryInlineChatSelection(editor, {
          relativePath: drawer.filePath,
          side,
          worktreeId,
          languageId: 'typescript'
        })!
        expect(
          resolveVerifiedInlineChatSelectionPayload({
            viewStateId: drawer.viewStateId,
            selection: captured,
            context: {
              fileId: drawer.fileId,
              section: drawer.section,
              viewTarget,
              baselineText: rawBody
            },
            expectedBufferText: model.getValue(undefined, true)
          })
        ).toBeNull()
        expect(sent).toEqual([])
      } finally {
        binding.dispose()
      }
    }
  )
})
