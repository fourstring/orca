// @vitest-environment happy-dom

import { Editor } from '@tiptap/react'
import { describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useState } from 'react'
import { FIXTURE_ANCHORED_COMMIT } from '@/components/inline-chat/inline-chat-drawer-data.test-fixture'
import { buildInlineChatRevealAnchorRequest } from '@/components/inline-chat/inline-chat-reveal-contract'
import { revealInlineChatAnchorViaRegisteredSurface } from '@/components/inline-chat/inline-chat-surface-registry'
import { useSectionNavigation } from '../combined-diff/scroll-viewport/combined-diff-section-list'
import { usePendingSectionReveal } from '../diff/sections/diff-section-item-props'
import { revealDiffInlineChatAnchor } from '../diff/monaco-view/diff-viewer-props'
import { resolveMarkdownVisibleSelectionToSourceRange } from '@/components/inline-chat/markdown/markdown-inline-anchor-mapper'
import { extractFrontMatter } from '../markdown/source-scanning/markdown-frontmatter'
import { createRichMarkdownEditorCodec } from '../rich-markdown/document/rich-markdown-source-transport'
import { encodeRawMarkdownHtmlForRichEditor } from '../rich-markdown/raw-source/raw-markdown-html'
import { createRichMarkdownExtensions } from '../rich-markdown/schema/rich-markdown-extensions'
import { countNormalizedVisibleOccurrencesBefore } from './inline-chat-markdown-occurrence'
import { resolveMarkdownPreviewSourceCoordinates } from './inline-chat-markdown-preview-source-alignment'
import {
  hasFastMonacoPrimaryInlineChatSelection,
  hasValidMonacoPrimaryInlineChatSelection,
  normalizeMonacoPrimarySelectionRange,
  readMonacoPrimaryInlineChatSelection,
  type MonacoPrimarySelectionEditorLike,
  type MonacoPrimarySelectionLike
} from './inline-chat-monaco-selection-reader'
import { readRichMarkdownInlineChatSelection } from './inline-chat-rich-markdown-selection-reader'
import { buildInlineChatDirtyBufferSafely } from './inline-chat-selection-opener'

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
    let ready = false
    let unfolded = false
    let visible = false
    let focused = false
    const pane = {
      getContainerDomNode: () => node,
      getModel: () => model,
      getContentHeight: () => 4000,
      getScrollTop: () => 0,
      getTopForLineNumber: () => 2000,
      getVisibleRanges: () => (visible ? [{ startLineNumber: 10, endLineNumber: 30 }] : []),
      setSelection: () => {
        unfolded = true
      },
      revealLineInCenter: () => {},
      focus: () => {
        focused = true
      }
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

function rangeTextFromLines(
  lines: readonly string[],
  range: {
    readonly startLineNumber: number
    readonly startColumn: number
    readonly endLineNumber: number
    readonly endColumn: number
  }
): string {
  if (range.startLineNumber === range.endLineNumber) {
    const line = lines[range.startLineNumber - 1] ?? ''
    return line.slice(range.startColumn - 1, range.endColumn - 1)
  }
  const selected: string[] = []
  for (let lineNum = range.startLineNumber; lineNum <= range.endLineNumber; lineNum += 1) {
    const line = lines[lineNum - 1] ?? ''
    if (lineNum === range.startLineNumber) {
      selected.push(line.slice(range.startColumn - 1))
    } else if (lineNum === range.endLineNumber) {
      selected.push(line.slice(0, range.endColumn - 1))
    } else {
      selected.push(line)
    }
  }
  return selected.join('\n')
}

function rangeLengthFromLines(
  lines: readonly string[],
  range: {
    readonly startLineNumber: number
    readonly startColumn: number
    readonly endLineNumber: number
    readonly endColumn: number
  }
): number {
  if (range.startLineNumber === range.endLineNumber) {
    const line = lines[range.startLineNumber - 1] ?? ''
    return Math.max(0, Math.min(line.length, range.endColumn - 1) - (range.startColumn - 1))
  }
  let total = 0
  for (let lineNum = range.startLineNumber; lineNum <= range.endLineNumber; lineNum += 1) {
    const line = lines[lineNum - 1] ?? ''
    if (lineNum > range.startLineNumber) {
      total += 1
    }
    if (lineNum === range.startLineNumber) {
      total += Math.max(0, line.length - (range.startColumn - 1))
    } else if (lineNum === range.endLineNumber) {
      total += Math.max(0, Math.min(line.length, range.endColumn - 1))
    } else {
      total += line.length
    }
  }
  return total
}

function makeMonacoEditor(
  lines: readonly string[],
  primary: MonacoPrimarySelectionLike | null,
  languageId = 'typescript'
): MonacoPrimarySelectionEditorLike & { getSelections: () => MonacoPrimarySelectionLike[] } {
  const fullText = lines.join('\n')
  const secondary: MonacoPrimarySelectionLike = {
    startLineNumber: lines.length,
    startColumn: 1,
    endLineNumber: lines.length,
    endColumn: (lines.at(-1)?.length ?? 0) + 1,
    isEmpty: () => false
  }
  return {
    getModel: () => ({
      getLineCount: () => lines.length,
      getLineMaxColumn: (lineNumber) => (lines[lineNumber - 1]?.length ?? 0) + 1,
      getValueLengthInRange: (range) => rangeLengthFromLines(lines, range),
      getValueInRange: (range) => rangeTextFromLines(lines, range),
      getLanguageId: () => languageId,
      getValue: () => fullText,
      getValueLength: () => fullText.length
    }),
    getSelection: () => primary,
    // Secondary cursor must NEVER be read or concatenated by the Inline Chat reader.
    getSelections: () => (primary ? [primary, secondary] : [secondary]),
    getContainerDomNode: () => ({
      getBoundingClientRect: () => ({ left: 100, top: 200 })
    }),
    getScrolledVisiblePosition: (pos) => ({
      top: (pos.lineNumber - 1) * 20,
      left: (pos.column - 1) * 8,
      height: 20
    })
  }
}

describe('inline-chat primary selection coordinate and dirty-buffer invariants', () => {
  it('reads only the primary Monaco selection and never concatenates secondary cursors', () => {
    const editor = makeMonacoEditor(['const alpha = 1', 'const beta = 2', 'return alpha + beta'], {
      startLineNumber: 1,
      startColumn: 7,
      endLineNumber: 1,
      endColumn: 12,
      isEmpty: () => false
    })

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
    const editor = makeMonacoEditor(['first line', 'second line', '   \t  '], {
      startLineNumber: 1,
      startColumn: 1,
      endLineNumber: 2,
      endColumn: 1,
      isEmpty: () => false
    })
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
    const wsEditor = makeMonacoEditor(['first', '   \t  '], {
      startLineNumber: 2,
      startColumn: 1,
      endLineNumber: 2,
      endColumn: 7,
      isEmpty: () => false
    })
    expect(readMonacoPrimaryInlineChatSelection(wsEditor, { relativePath: 'src/a.ts' })).toBeNull()
  })

  it('projects Markdown source selections to round-trippable dual-anchor visible metadata', () => {
    const lines = ['# Title', '', 'Hello **world**, hello **world** again.']
    const editor = makeMonacoEditor(
      lines,
      {
        startLineNumber: 3,
        startColumn: 24,
        endLineNumber: 3,
        endColumn: 33,
        isEmpty: () => false
      },
      'markdown'
    )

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
    const oversizedLine = 'a'.repeat(1024 * 1024 + 16)
    const oversizedEditor = makeMonacoEditor([oversizedLine], {
      startLineNumber: 1,
      startColumn: 1,
      endLineNumber: 1,
      endColumn: oversizedLine.length + 1,
      isEmpty: () => false
    })
    expect(hasFastMonacoPrimaryInlineChatSelection(oversizedEditor)).toBe(false)
    expect(hasValidMonacoPrimaryInlineChatSelection(oversizedEditor)).toBe(false)
    expect(
      readMonacoPrimaryInlineChatSelection(oversizedEditor, { relativePath: 'src/big.ts' })
    ).toBeNull()

    // 400k CJK chars = 400k UTF-16 code units (passes char cap) but 1.2 MB UTF-8 (> 1 MiB limit).
    const cjkLine = '汉'.repeat(400_000)
    const cjkEditor = makeMonacoEditor([cjkLine], {
      startLineNumber: 1,
      startColumn: 1,
      endLineNumber: 1,
      endColumn: cjkLine.length + 1,
      isEmpty: () => false
    })
    expect(hasValidMonacoPrimaryInlineChatSelection(cjkEditor)).toBe(false)
    expect(
      readMonacoPrimaryInlineChatSelection(cjkEditor, { relativePath: 'src/cjk.ts' })
    ).toBeNull()

    // 300k CJK chars = 900 KB UTF-8 (within 1 MiB limit) and 400k ASCII chars remain valid.
    const validCjkLine = '汉'.repeat(300_000)
    const validCjkEditor = makeMonacoEditor([validCjkLine], {
      startLineNumber: 1,
      startColumn: 1,
      endLineNumber: 1,
      endColumn: validCjkLine.length + 1,
      isEmpty: () => false
    })
    expect(hasValidMonacoPrimaryInlineChatSelection(validCjkEditor)).toBe(true)

    const asciiLine = 'a'.repeat(400_000)
    const asciiEditor = makeMonacoEditor([asciiLine], {
      startLineNumber: 1,
      startColumn: 1,
      endLineNumber: 1,
      endColumn: asciiLine.length + 1,
      isEmpty: () => false
    })
    expect(hasValidMonacoPrimaryInlineChatSelection(asciiEditor)).toBe(true)

    // ASCII and Unicode (U+3000 ideographic space) whitespace-only selections reject consistently.
    const hugeWs = ' '.repeat(10_000)
    const hugeWsEditor = makeMonacoEditor([hugeWs], {
      startLineNumber: 1,
      startColumn: 1,
      endLineNumber: 1,
      endColumn: hugeWs.length + 1,
      isEmpty: () => false
    })
    expect(hasValidMonacoPrimaryInlineChatSelection(hugeWsEditor)).toBe(false)
    expect(
      readMonacoPrimaryInlineChatSelection(hugeWsEditor, { relativePath: 'src/ws.ts' })
    ).toBeNull()

    const ideographicWsEditor = makeMonacoEditor(['\u3000\u3000\u3000'], {
      startLineNumber: 1,
      startColumn: 1,
      endLineNumber: 1,
      endColumn: 4,
      isEmpty: () => false
    })
    expect(hasFastMonacoPrimaryInlineChatSelection(ideographicWsEditor)).toBe(false)
    expect(hasValidMonacoPrimaryInlineChatSelection(ideographicWsEditor)).toBe(false)
    expect(
      readMonacoPrimaryInlineChatSelection(ideographicWsEditor, { relativePath: 'src/ws.ts' })
    ).toBeNull()

    // Mixed valid CJK with surrounding U+3000 ideographic spaces stays valid and captures exact range.
    const mixedCjkEditor = makeMonacoEditor(['\u3000汉\u3000'], {
      startLineNumber: 1,
      startColumn: 1,
      endLineNumber: 1,
      endColumn: 4,
      isEmpty: () => false
    })
    expect(hasFastMonacoPrimaryInlineChatSelection(mixedCjkEditor)).toBe(true)
    expect(hasValidMonacoPrimaryInlineChatSelection(mixedCjkEditor)).toBe(true)
    const capturedMixedCjk = readMonacoPrimaryInlineChatSelection(mixedCjkEditor, {
      relativePath: 'src/cjk.ts'
    })
    expect(capturedMixedCjk?.range).toEqual({ startLine: 1, startCol: 1, endLine: 1, endCol: 4 })
    expect(capturedMixedCjk?.selectedRawText).toBe('\u3000汉\u3000')
  })

  it('verifies Preview DOM-to-source alignment, rejects context-dependent ref slices, and preserves valid Markdown shapes', () => {
    // 1. Large virtualized doc with external ref def: isolated slice must refuse rather than anchoring hidden `[source]` cols 7-13.
    const filler = 'Lorem ipsum dolor sit amet consectetur adipiscing elit 1234567890.\n\n'.repeat(
      15_100
    )
    const refTargetLine = 1
    const hugeRefDoc = `[See][source] then source\n\n${filler}[source]: https://example.org\n`
    expect(hugeRefDoc.length).toBeGreaterThan(1_025_000)
    expect(
      resolveMarkdownPreviewSourceCoordinates({
        content: hugeRefDoc,
        isVirtualizedPreview: true,
        selectedVisibleText: 'source',
        normalizedNeedle: 'source',
        occurrence: 0,
        firstBlockLines: { startLine: refTargetLine, endLine: refTargetLine },
        lastBlockLines: { startLine: refTargetLine, endLine: refTargetLine },
        isSingleBlock: true,
        outerFirstLines: { startLine: refTargetLine, endLine: refTargetLine },
        outerLastLines: { startLine: refTargetLine, endLine: refTargetLine },
        virtualFirstLines: null,
        virtualLastLines: null,
        isCodeBlock: false,
        mdBlockStartLine: refTargetLine,
        mdBlockEndLine: refTargetLine,
        domBeforeNormalized: 'See then',
        domFirstBlockNormalized: 'See then source',
        domLastBlockNormalized: null
      })
    ).toBeNull()

    // 2. Ordinary small doc with external ref def resolves final visible `source` to exact cols 20-26.
    const smallRefDoc = '[See][source] then source\n\n[source]: https://example.org\n'
    const resolvedSmallRef = resolveMarkdownPreviewSourceCoordinates({
      content: smallRefDoc,
      isVirtualizedPreview: false,
      selectedVisibleText: 'source',
      normalizedNeedle: 'source',
      occurrence: 0,
      firstBlockLines: { startLine: 1, endLine: 1 },
      lastBlockLines: { startLine: 1, endLine: 1 },
      isSingleBlock: true,
      outerFirstLines: { startLine: 1, endLine: 1 },
      outerLastLines: { startLine: 1, endLine: 1 },
      virtualFirstLines: null,
      virtualLastLines: null,
      isCodeBlock: false,
      mdBlockStartLine: 1,
      mdBlockEndLine: 1,
      domBeforeNormalized: 'See then',
      domFirstBlockNormalized: 'See then source',
      domLastBlockNormalized: null
    })
    expect(resolvedSmallRef?.range).toEqual({ startLine: 1, startCol: 20, endLine: 1, endCol: 26 })
    expect(resolvedSmallRef?.selectedRawText).toBe('source')

    // 3. Callout body (`> [!NOTE]\n> Another Note in body`) with frontmatter + repeated inline link text stay exact.
    const calloutWithFrontmatter =
      '---\ntitle: Demo\n---\n\n> [!NOTE]\n> Another Note in body\n\n[See](https://example.org) repeat and repeat\n'
    const calloutBody = resolveMarkdownPreviewSourceCoordinates({
      content: calloutWithFrontmatter,
      isVirtualizedPreview: false,
      selectedVisibleText: 'Note',
      normalizedNeedle: 'Note',
      occurrence: 0,
      firstBlockLines: { startLine: 6, endLine: 6 },
      lastBlockLines: { startLine: 6, endLine: 6 },
      isSingleBlock: true,
      outerFirstLines: { startLine: 5, endLine: 6 },
      outerLastLines: { startLine: 5, endLine: 6 },
      virtualFirstLines: null,
      virtualLastLines: null,
      isCodeBlock: false,
      mdBlockStartLine: 6,
      mdBlockEndLine: 6,
      domBeforeNormalized: 'Another',
      domFirstBlockNormalized: 'Another Note in body',
      domLastBlockNormalized: null
    })
    expect(calloutBody?.range).toEqual({ startLine: 6, startCol: 11, endLine: 6, endCol: 15 })

    const repeatedInlineLink = resolveMarkdownPreviewSourceCoordinates({
      content: calloutWithFrontmatter,
      isVirtualizedPreview: true,
      selectedVisibleText: 'repeat',
      normalizedNeedle: 'repeat',
      occurrence: 1,
      firstBlockLines: { startLine: 8, endLine: 8 },
      lastBlockLines: { startLine: 8, endLine: 8 },
      isSingleBlock: true,
      outerFirstLines: { startLine: 8, endLine: 8 },
      outerLastLines: { startLine: 8, endLine: 8 },
      virtualFirstLines: null,
      virtualLastLines: null,
      isCodeBlock: false,
      mdBlockStartLine: 8,
      mdBlockEndLine: 8,
      domBeforeNormalized: 'See repeat and',
      domFirstBlockNormalized: 'See repeat and repeat',
      domLastBlockNormalized: null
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
      resolveMarkdownPreviewSourceCoordinates({
        content: mathAndProse,
        isVirtualizedPreview: false,
        selectedVisibleText: 'x',
        normalizedNeedle: 'x',
        occurrence: 2,
        firstBlockLines: null,
        lastBlockLines: null,
        isSingleBlock: false,
        outerFirstLines: null,
        outerLastLines: null,
        virtualFirstLines: null,
        virtualLastLines: null,
        isCodeBlock: false,
        mdBlockStartLine: null,
        mdBlockEndLine: null,
        domBeforeNormalized: 'x+1 x + 1',
        domFirstBlockNormalized: null,
        domLastBlockNormalized: null
      })
    ).toBeNull()

    const verifiedDisplayMath = resolveMarkdownPreviewSourceCoordinates({
      content: mathAndProse,
      isVirtualizedPreview: false,
      isDisplayMathSelection: true,
      selectedVisibleText: 'x',
      normalizedNeedle: 'x',
      occurrence: 0,
      firstBlockLines: { startLine: 1, endLine: 3 },
      lastBlockLines: { startLine: 1, endLine: 3 },
      isSingleBlock: true,
      outerFirstLines: { startLine: 1, endLine: 3 },
      outerLastLines: { startLine: 1, endLine: 3 },
      virtualFirstLines: null,
      virtualLastLines: null,
      isCodeBlock: false,
      mdBlockStartLine: 1,
      mdBlockEndLine: 3,
      domBeforeNormalized: '',
      domFirstBlockNormalized: 'x+1',
      domLastBlockNormalized: null
    })
    expect(verifiedDisplayMath?.range).toEqual({ startLine: 1, startCol: 1, endLine: 3, endCol: 3 })
    expect(verifiedDisplayMath?.selectedRawText).toBe('$$\nx + 1\n$$')
    expect(verifiedDisplayMath?.selectedVisibleText).toBeNull()

    // Stale/broad display-math bounds (pointing to L5 prose or spanning L1..L5) must refuse.
    for (const stale of [
      { startLine: 5, endLine: 5 },
      { startLine: 1, endLine: 5 }
    ]) {
      expect(
        resolveMarkdownPreviewSourceCoordinates({
          content: mathAndProse,
          isVirtualizedPreview: false,
          isDisplayMathSelection: true,
          selectedVisibleText: 'x',
          normalizedNeedle: 'x',
          occurrence: 0,
          firstBlockLines: stale,
          lastBlockLines: stale,
          isSingleBlock: true,
          outerFirstLines: stale,
          outerLastLines: stale,
          virtualFirstLines: null,
          virtualLastLines: null,
          isCodeBlock: false,
          mdBlockStartLine: stale.startLine,
          mdBlockEndLine: stale.endLine,
          domBeforeNormalized: '',
          domFirstBlockNormalized: 'x+1',
          domLastBlockNormalized: null
        })
      ).toBeNull()
    }

    // Ordinary repeated prose `x` after display math resolves to exact L5 columns.
    const proseSecondX = resolveMarkdownPreviewSourceCoordinates({
      content: mathAndProse,
      isVirtualizedPreview: false,
      selectedVisibleText: 'x',
      normalizedNeedle: 'x',
      occurrence: 1,
      firstBlockLines: { startLine: 5, endLine: 5 },
      lastBlockLines: { startLine: 5, endLine: 5 },
      isSingleBlock: true,
      outerFirstLines: { startLine: 5, endLine: 5 },
      outerLastLines: { startLine: 5, endLine: 5 },
      virtualFirstLines: null,
      virtualLastLines: null,
      isCodeBlock: false,
      mdBlockStartLine: 5,
      mdBlockEndLine: 5,
      domBeforeNormalized: 'other x',
      domFirstBlockNormalized: 'other x x x x',
      domLastBlockNormalized: null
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

      // Without verified source, must refuse rather than falling back to canonical `# Title\n\nBody` (line 3).
      expect(
        readRichMarkdownInlineChatSelection({
          editor,
          root,
          relativePath: 'docs/guide.md',
          worktreeId: 'wt-1',
          markdownSource: null
        })
      ).toBeNull()

      // With verified Setext source, `Body` maps to exact line 4 (not canonical line 3).
      const setextCaptured = readRichMarkdownInlineChatSelection({
        editor,
        root,
        relativePath: 'docs/guide.md',
        worktreeId: 'wt-1',
        markdownSource: 'Title\n=====\n\nBody'
      })
      expect(setextCaptured?.range).toEqual({ startLine: 4, startCol: 1, endLine: 4, endCol: 5 })
      expect(setextCaptured?.selectedRawText).toBe('Body')

      // With YAML frontmatter + Setext heading, `Body` maps to exact line 7.
      const frontmatterCaptured = readRichMarkdownInlineChatSelection({
        editor,
        root,
        relativePath: 'docs/guide.md',
        worktreeId: 'wt-1',
        markdownSource: fullWithFrontmatter
      })
      expect(frontmatterCaptured?.range).toEqual({
        startLine: 7,
        startCol: 1,
        endLine: 7,
        endCol: 5
      })
      expect(frontmatterCaptured?.selectedRawText).toBe('Body')

      // Diverged/unaligned source must fail closed instead of guessing coordinates.
      expect(
        readRichMarkdownInlineChatSelection({
          editor,
          root,
          relativePath: 'docs/guide.md',
          worktreeId: 'wt-1',
          markdownSource: 'Title\n=====\n\nCompletely different paragraph'
        })
      ).toBeNull()
    } finally {
      editor.destroy()
      root.remove()
    }
  })

  it('omits dirtyBuffer on read-only sides, refuses missing/oversized dirty text, and keeps compact hunks', () => {
    const range = { startLine: 1, startCol: 1, endLine: 1, endCol: 5 }
    expect(
      buildInlineChatDirtyBufferSafely({
        viewTarget: { kind: 'commit', commitSha: COMMIT_SHA },
        isDiffOriginalSide: false,
        isDirty: true,
        baselineText: 'old',
        liveText: null,
        range
      })
    ).toEqual({ ok: true, dirtyBuffer: undefined })

    expect(
      buildInlineChatDirtyBufferSafely({
        viewTarget: { kind: 'working-tree', headSha: HEAD_SHA },
        isDiffOriginalSide: true,
        isDirty: true,
        baselineText: 'old',
        liveText: null,
        range
      })
    ).toEqual({ ok: true, dirtyBuffer: undefined })

    // Dirty writable source with missing/null liveText must fail closed rather than anchoring to disk.
    expect(
      buildInlineChatDirtyBufferSafely({
        viewTarget: { kind: 'working-tree', headSha: HEAD_SHA },
        isDiffOriginalSide: false,
        isDirty: true,
        baselineText: 'old',
        liveText: null,
        range
      })
    ).toEqual({ ok: false })
    expect(
      buildInlineChatDirtyBufferSafely({
        viewTarget: { kind: 'folder' },
        isDiffOriginalSide: false,
        isDirty: true,
        baselineText: 'old',
        liveText: undefined,
        range
      })
    ).toEqual({ ok: false })

    expect(
      buildInlineChatDirtyBufferSafely({
        viewTarget: { kind: 'working-tree', headSha: HEAD_SHA },
        isDiffOriginalSide: false,
        isDirty: true,
        baselineText: 'old',
        liveText: 'new',
        range
      })
    ).toEqual({ ok: true, dirtyBuffer: { kind: 'full', content: 'new' } })

    // Large dirty files (> 1 MiB) retain compact hunk payloads when baselineText is provided.
    const filler = Array.from({ length: 22_000 }, (_, i) => `line-${i}-${'x'.repeat(45)}`).join(
      '\n'
    )
    const compact = buildInlineChatDirtyBufferSafely({
      viewTarget: { kind: 'working-tree', headSha: HEAD_SHA },
      isDiffOriginalSide: false,
      isDirty: true,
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
      buildInlineChatDirtyBufferSafely({
        viewTarget: { kind: 'working-tree', headSha: HEAD_SHA },
        isDiffOriginalSide: false,
        isDirty: true,
        baselineText: 'old',
        liveText: 'x'.repeat(1024 * 1024 + 32),
        range: { startLine: 1, startCol: 1, endLine: 1, endCol: 10 }
      })
    ).toEqual({ ok: false })
  })
})
