// @vitest-environment happy-dom

import { Editor } from '@tiptap/react'
import * as monaco from 'monaco-editor/esm/vs/editor/editor.api.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import { useRef, useState } from 'react'
import { composeWorktreeId } from '../../../../../shared/worktree/id'
import { InlineChatCreateParams } from '../../../../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import { useAppStore } from '@/store/index'
import { makeOpenFile } from '@/store/slices/editor/types/open-file.test-fixture'
import { makeWorktree } from '@/store/slices/worktrees/worktree.test-fixture'
import * as fixtures from '@/components/inline-chat/inline-chat-drawer-data.test-fixture'
import { useSectionDraftSources } from '@/components/inline-chat/InlineChatSectionDrawer'
import { resolveEditorPanelInlineChatDrawerTarget } from '@/components/inline-chat/inline-chat-file-drawer-targets'
import { buildInlineChatRevealAnchorRequest } from '@/components/inline-chat/inline-chat-reveal-contract'
import { revealInlineChatAnchorViaRegisteredSurface } from '@/components/inline-chat/inline-chat-surface-registry'
import { useInlineChatDrawerController } from '@/components/inline-chat/use-inline-chat-drawer-controller'
import { useInlineChatProjectionSource } from '@/components/inline-chat/use-inline-chat-floating-projection'
import { submitInlineChat } from '@/components/inline-chat/inline-chat-send'
import * as submitSel from '@/components/inline-chat/inline-chat-submit-selection'
import { useSectionNavigation } from '../combined-diff/scroll-viewport/combined-diff-section-list'
import * as contentSync from '../model-lifetime/buffer-text/monaco-content-sync'
import { useMonacoContentSyncBridge } from '../model-lifetime/buffer-text/use-monaco-content-sync-bridge'
import { usePendingSectionReveal } from '../diff/sections/diff-section-item-props'
import { useCombinedDiffSectionSelection } from '../diff/sections/use-combined-diff-section-selection'
import * as diffProps from '../diff/monaco-view/diff-viewer-props'
import * as contentTypes from '../loading/editor-panel-content-types'
import { resolveMarkdownVisibleSelectionToSourceRange } from '@/components/inline-chat/markdown/markdown-inline-anchor-mapper'
import { extractFrontMatter } from '../markdown/source-scanning/markdown-frontmatter'
import { createRichMarkdownEditorCodec } from '../rich-markdown/document/rich-markdown-source-transport'
import { encodeRawMarkdownHtmlForRichEditor } from '../rich-markdown/raw-source/raw-markdown-html'
import { createRichMarkdownExtensions } from '../rich-markdown/schema/rich-markdown-extensions'
import { countNormalizedVisibleOccurrencesBefore } from './inline-chat-markdown-occurrence'
import { resolveMarkdownPreviewSourceCoordinates } from './inline-chat-markdown-preview-source-alignment'
import { installMonacoInlineChatActionBinding } from './inline-chat-monaco-action-binding'
import * as monacoReader from './inline-chat-monaco-selection-reader'
import { readRichMarkdownInlineChatSelection } from './inline-chat-rich-markdown-selection-reader'
import * as opener from './inline-chat-selection-opener'

const N = null
const [HEAD_SHA, COMMIT_SHA] = ['1', '3'].map((c) => c.repeat(40))
const rng = (a: number, b: number, c: number, d: number) => ({
  startLine: a,
  startCol: b,
  endLine: c,
  endCol: d
})

vi.mock('../diff/sections/DiffSectionItem', () => ({}))

describe('combined diff reveal lifecycle', () => {
  const [sectionKey, fileId, viewStateId] = ['staged:app.ts', 'tab', 'pane']
  const rA = { anchor: fixtures.FIXTURE_ANCHORED_COMMIT, fileId, viewStateId, sectionKey }
  const rB = { filePath: '/repo/app.ts', relativePath: 'app.ts', side: 'original' as const }
  const rC = {
    surfaceKind: 'monaco-diff-original' as const,
    viewTarget: { kind: 'commit' as const, commitSha: HEAD_SHA }
  }
  const request = buildInlineChatRevealAnchorRequest({ ...rA, ...rB, ...rC })

  it.each([true, false])(
    'retains offscreen original across collapse and unresolved layout, then returns the effective result (%s)',
    async (sideBySide) => {
      const r1 = { key: sectionKey, path: 'app.ts', status: 'modified', dirty: false }
      const r2 = { originalContent: '', modifiedContent: '', loading: false }
      const row = { ...r1, ...r2, diffResult: N, largeDiffRenderLimit: N }
      const positions: number[] = []
      const init: { mounted: boolean; layout: boolean | null } = { mounted: false, layout: N }
      const hook = renderHook(
        ({ mounted, layout }) => {
          const [collapsed, setCollapsed] = useState(true)
          const sc = { scrollToIndex: (i: number) => positions.push(i) }
          const un = () => setCollapsed(false)
          const rows = [{ ...row, collapsed }]
          const nav = useSectionNavigation(rows, sc, un, true, fileId, viewStateId)
          const rNo = { handled: false as const, reason: 'requires-side-by-side' as const }
          const onRev = () => (layout ? { handled: true as const } : rNo)
          const ed = mounted ? { getModel: () => row } : N
          usePendingSectionReveal(nav, sectionKey, ed, layout, undefined, false, onRev)
          return { pending: nav.pending, collapsed }
        },
        { initialProps: init }
      )
      try {
        let outcome: ReturnType<typeof revealInlineChatAnchorViaRegisteredSurface> | undefined
        act(() => void (outcome = revealInlineChatAnchorViaRegisteredSurface(request)))
        expect(hook.result.current).toMatchObject({ pending: request, collapsed: false })
        expect(positions).toEqual([0])
        hook.rerender({ mounted: true, layout: N })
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
    const [viewport, node] = [document.createElement('div'), document.createElement('div')]
    viewport.dataset.combinedDiffViewport = ''
    viewport.append(node)
    document.body.append(viewport)
    let [measured, ready, unfolded, visible, focused] = [200, false, false, false, false]
    Object.defineProperty(viewport, 'clientHeight', { value: 500 })
    Object.defineProperty(node, 'clientHeight', { get: () => measured })
    node.getBoundingClientRect = () =>
      DOMRect.fromRect({ y: -viewport.scrollTop, height: measured })
    let model = { getLineCount: () => 100 }
    const p1 = { getContentHeight: () => 4000, getScrollTop: () => 0 }
    const p2 = { getTopForLineNumber: () => 2000, setSelection: () => void (unfolded = true) }
    const p3 = { revealLineInCenter: () => {}, focus: () => void (focused = true) }
    const p4 = { getContainerDomNode: () => node, getModel: () => model }
    const vr = () => (visible ? [{ startLineNumber: 10, endLineNumber: 30 }] : [])
    const pane = { ...p1, ...p2, ...p3, ...p4, getVisibleRanges: vr }
    const [gP, gL] = [() => pane, () => (ready ? [] : N)]
    const diff = { getLineChanges: gL, getOriginalEditor: gP, getModifiedEditor: gP }
    const rev = (r = request, sbs = true) => diffProps.revealDiffInlineChatAnchor(diff, r, sbs)
    try {
      const canceled = { handled: false, reason: 'unavailable' }
      const reqSbs = { handled: false, reason: 'requires-side-by-side' }
      const pendingModified = () => rev({ ...request, side: 'modified' }, false)
      const first = pendingModified()
      await expect(rev(request, false)).resolves.toEqual(reqSbs)
      await expect(first).resolves.toEqual(canceled)
      const second = pendingModified()
      const oob = { ...request, range: { ...request.range, endLine: 470 } }
      await expect(rev(oob)).resolves.toEqual(canceled)
      await expect(second).resolves.toEqual(canceled)
      const [superseded, active] = [rev(), rev()]
      await expect(superseded).resolves.toEqual(canceled)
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
      const swapped = rev()
      model = { getLineCount: () => 100 }
      vi.advanceTimersToNextFrame()
      await expect(swapped).resolves.toEqual(canceled)
      const timedOut = rev()
      vi.advanceTimersByTime(5100)
      await expect(timedOut).resolves.toEqual(canceled)
      viewport.remove()
      await expect(rev()).resolves.toEqual(canceled)
    } finally {
      viewport.remove()
      vi.useRealTimers()
    }
  })
})

type PrimarySel = monacoReader.MonacoPrimarySelectionLike
const sel = (sL: number, sC: number, eL: number, eC: number): PrimarySel => {
  const s = { startLineNumber: sL, startColumn: sC, endLineNumber: eL, endColumn: eC }
  return { ...s, isEmpty: () => false }
}

function rangeTextFromLines(lines: readonly string[], r: Omit<PrimarySel, 'isEmpty'>): string {
  const { startLineNumber: sL, startColumn: sC, endLineNumber: eL, endColumn: eC } = r
  return sL === eL
    ? (lines[sL - 1] ?? '').slice(sC - 1, eC - 1)
    : Array.from({ length: eL - sL + 1 }, (_, i) => {
        const line = lines[sL + i - 1] ?? ''
        return i === 0 ? line.slice(sC - 1) : sL + i === eL ? line.slice(0, eC - 1) : line
      }).join('\n')
}

function makeMonacoEditor(
  lines: readonly string[],
  primary: PrimarySel | null,
  languageId = 'typescript'
) {
  const fullText = lines.join('\n')
  const secondary = sel(lines.length, 1, lines.length, (lines.at(-1)?.length ?? 0) + 1)
  const m1 = {
    getLineCount: () => lines.length,
    getLineMaxColumn: (n: number) => (lines[n - 1]?.length ?? 0) + 1
  }
  const m2 = {
    getValueLengthInRange: (r: Omit<PrimarySel, 'isEmpty'>) => rangeTextFromLines(lines, r).length
  }
  const m3 = { getValueInRange: (r: Omit<PrimarySel, 'isEmpty'>) => rangeTextFromLines(lines, r) }
  const m4 = { getLanguageId: () => languageId, getValue: () => fullText }
  const model = { ...m1, ...m2, ...m3, ...m4, getValueLength: () => fullText.length }
  const getPos = (p: { lineNumber: number; column: number }) => ({
    top: (p.lineNumber - 1) * 20,
    left: (p.column - 1) * 8,
    height: 20
  })
  const getDom = () => ({ getBoundingClientRect: () => ({ left: 100, top: 200 }) })
  const getSels = () => (primary ? [primary, secondary] : [secondary])
  // Secondary cursor must NEVER be read or concatenated by the Inline Chat reader.
  const e1 = { getModel: () => model, getSelection: () => primary, getSelections: getSels }
  return { ...e1, getContainerDomNode: getDom, getScrolledVisiblePosition: getPos }
}

type PreviewCoordsArg = Parameters<typeof resolveMarkdownPreviewSourceCoordinates>[0]
const pb1 = { isVirtualizedPreview: false, isSingleBlock: true, isCodeBlock: false }
const pb2 = { firstBlockLines: N, lastBlockLines: N, outerFirstLines: N, outerLastLines: N }
const pb3 = { virtualFirstLines: N, virtualLastLines: N, mdBlockStartLine: N, mdBlockEndLine: N }
const pb = { ...pb1, ...pb2, ...pb3, domLastBlockNormalized: N }
type PcA = [string, string, number, string, string | null, Partial<PreviewCoordsArg>?]
const pc = (...[content, t, occ, domB, domF, extra = {}]: PcA) => {
  const a = { content, selectedVisibleText: t, normalizedNeedle: t, occurrence: occ }
  const d = { domBeforeNormalized: domB, domFirstBlockNormalized: domF }
  return resolveMarkdownPreviewSourceCoordinates({ ...pb, ...a, ...d, ...extra })
}

describe('inline-chat primary selection coordinate and dirty-buffer invariants', () => {
  const read = (
    e: monacoReader.MonacoPrimarySelectionEditorLike,
    relativePath: string,
    extra: { worktreeId?: string; languageId?: string } = {}
  ) => monacoReader.readMonacoPrimaryInlineChatSelection(e, { relativePath, ...extra })

  it('reads only the primary Monaco selection and never concatenates secondary cursors', () => {
    const editor = makeMonacoEditor(
      ['const alpha = 1', 'const beta = 2', 'return alpha + beta'],
      sel(1, 7, 1, 12)
    )
    const captured = read(editor, 'src/math.ts', { worktreeId: 'wt-1' })
    expect(captured).not.toBeNull()
    expect(captured?.range).toEqual(rng(1, 7, 1, 12))
    expect(captured?.selectedRawText).toBe('alpha')
    expect(captured?.anchorRect).toEqual({ left: 148, top: 200, width: 40, height: 20 })
  })

  it('normalizes Monaco whole-line drag ending at (L+1, col 1) to (L, lineLength + 1) and rejects whitespace-only', () => {
    const editor = makeMonacoEditor(['first line', 'second line', '   \t  '], sel(1, 1, 2, 1))
    const captured = read(editor, 'src/a.ts')
    expect(captured?.range).toEqual(rng(1, 1, 1, 11))
    expect(captured?.selectedRawText).toBe('first line')
    // Collapsed after trailing-newline normalization (EOL of line 1 to col 1 of line 2).
    const eolRange = { startLineNumber: 1, startColumn: 11, endLineNumber: 2, endColumn: 1 }
    const normRange = monacoReader.normalizeMonacoPrimarySelectionRange
    expect(normRange(eolRange, 3, (line) => (line === 1 ? 11 : 12))).toBeNull()
    // Whitespace-only selection is rejected.
    expect(read(makeMonacoEditor(['first', '   \t  '], sel(2, 1, 2, 7)), 'src/a.ts')).toBeNull()
  })

  it('projects Markdown source selections to round-trippable dual-anchor visible metadata', () => {
    const lines = ['# Title', '', 'Hello **world**, hello **world** again.']
    const captured = read(makeMonacoEditor(lines, sel(3, 24, 3, 33), 'markdown'), 'docs/guide.md', {
      languageId: 'markdown'
    })
    expect(captured?.range).toEqual(rng(3, 24, 3, 33))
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
    expect(roundTripped?.range).toEqual(rng(3, 26, 3, 31))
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
    const hasFast = monacoReader.hasFastMonacoPrimaryInlineChatSelection
    const hasValid = monacoReader.hasValidMonacoPrimaryInlineChatSelection
    const oversized = one('a'.repeat(1024 * 1024 + 16))
    expect(hasFast(oversized)).toBe(false)
    expect(hasValid(oversized)).toBe(false)
    expect(read(oversized, 'src/big.ts')).toBeNull()
    // 400k CJK chars = 400k UTF-16 code units (passes char cap) but 1.2 MB UTF-8 (> 1 MiB limit).
    const cjk = one('汉'.repeat(400_000))
    expect(hasValid(cjk)).toBe(false)
    expect(read(cjk, 'src/cjk.ts')).toBeNull()
    // 300k CJK chars = 900 KB UTF-8 (within 1 MiB limit) and 400k ASCII chars remain valid.
    expect(hasValid(one('汉'.repeat(300_000)))).toBe(true)
    expect(hasValid(one('a'.repeat(400_000)))).toBe(true)
    // ASCII and Unicode (U+3000 ideographic space) whitespace-only selections reject consistently.
    const hugeWs = one(' '.repeat(10_000))
    expect(hasValid(hugeWs)).toBe(false)
    expect(read(hugeWs, 'src/ws.ts')).toBeNull()
    const ideographicWs = one('\u3000\u3000\u3000')
    expect(hasFast(ideographicWs)).toBe(false)
    expect(hasValid(ideographicWs)).toBe(false)
    expect(read(ideographicWs, 'src/ws.ts')).toBeNull()
    // Mixed valid CJK with surrounding U+3000 ideographic spaces stays valid and captures exact range.
    const mixedCjk = one('\u3000汉\u3000')
    expect(hasFast(mixedCjk)).toBe(true)
    expect(hasValid(mixedCjk)).toBe(true)
    const capturedMixedCjk = read(mixedCjk, 'src/cjk.ts')
    expect(capturedMixedCjk?.range).toEqual(rng(1, 1, 1, 4))
    expect(capturedMixedCjk?.selectedRawText).toBe('\u3000汉\u3000')
  })

  it('verifies Preview DOM-to-source alignment, rejects context-dependent ref slices, and preserves valid Markdown shapes', () => {
    const span = (startLine: number, endLine = startLine) => ({ startLine, endLine })
    const block = (s: number, e = s, outer = span(s, e)) => {
      const [sp, o] = [span(s, e), { outerFirstLines: outer, outerLastLines: outer }]
      const b = { firstBlockLines: sp, lastBlockLines: sp, mdBlockStartLine: s, mdBlockEndLine: e }
      return { ...b, ...o }
    }
    // 1. Large virtualized doc with external ref def: isolated slice must refuse rather than anchoring hidden `[source]` cols 7-13.
    const fillerLine = 'Lorem ipsum dolor sit amet consectetur adipiscing elit 1234567890.\n\n'
    const hugeRefDoc = `[See][source] then source\n\n${fillerLine.repeat(15_100)}[source]: https://example.org\n`
    const b1 = block(1)
    expect(hugeRefDoc.length).toBeGreaterThan(1_025_000)
    const vB1 = { ...b1, isVirtualizedPreview: true }
    expect(pc(hugeRefDoc, 'source', 0, 'See then', 'See then source', vB1)).toBeNull()
    // 2. Ordinary small doc with external ref def resolves final visible `source` to exact cols 20-26.
    const smallDoc = '[See][source] then source\n\n[source]: https://example.org\n'
    const smallRef = pc(smallDoc, 'source', 0, 'See then', 'See then source', b1)
    expect(smallRef?.range).toEqual(rng(1, 20, 1, 26))
    expect(smallRef?.selectedRawText).toBe('source')
    // 3. Callout body (`> [!NOTE]\n> Another Note in body`) with frontmatter + repeated inline link text stay exact.
    const callout =
      '---\ntitle: Demo\n---\n\n> [!NOTE]\n> Another Note in body\n\n[See](https://example.org) repeat and repeat\n'
    const cBlk = block(6, 6, span(5, 6))
    expect(pc(callout, 'Note', 0, 'Another', 'Another Note in body', cBlk)?.range).toEqual(
      rng(6, 11, 6, 15)
    )
    const rBlk = { ...block(8), isVirtualizedPreview: true }
    const repeated = pc(callout, 'repeat', 1, 'See repeat and', 'See repeat and repeat', rBlk)
    expect(repeated?.range).toEqual(rng(8, 39, 8, 45))
    expect(repeated?.visibleTextOccurrence).toBe(1)
    // 4. Unbounded small-doc lookups fail closed instead of falling back to unrelated prose;
    //    verified display-math bounds resolve strictly to the math block and refuse stale/broad bounds.
    const mathAndProse = '$$\nx + 1\n$$\n\nother x x x x\n'
    expect(pc(mathAndProse, 'x', 2, 'x+1 x + 1', N, { isSingleBlock: false })).toBeNull()
    const dm = (s: number, e = s) =>
      pc(mathAndProse, 'x', 0, '', 'x+1', { isDisplayMathSelection: true, ...block(s, e) })
    const verifiedMath = dm(1, 3)
    expect(verifiedMath?.range).toEqual(rng(1, 1, 3, 3))
    expect(verifiedMath?.selectedRawText).toBe('$$\nx + 1\n$$')
    expect(verifiedMath?.selectedVisibleText).toBeNull()
    // Stale/broad display-math bounds (pointing to L5 prose or spanning L1..L5) must refuse.
    for (const stale of [span(5), span(1, 5)]) {
      expect(dm(stale.startLine, stale.endLine)).toBeNull()
    }
    // Ordinary repeated prose `x` after display math resolves to exact L5 columns.
    const proseSecondX = pc(mathAndProse, 'x', 1, 'other x', 'other x x x x', block(5))
    expect(proseSecondX?.range).toEqual(rng(5, 9, 5, 10))
    expect(proseSecondX?.selectedRawText).toBe('x')
  })

  it('maps Rich Markdown Setext headings with frontmatter via verified source and refuses lossy/unverifiable coordinates', () => {
    const codec = createRichMarkdownEditorCodec()
    const fullWithFrontmatter = '---\ntitle: Demo\n---\nTitle\n=====\n\nBody'
    const bodyOnly = extractFrontMatter(fullWithFrontmatter)?.body ?? fullWithFrontmatter
    const root = document.createElement('div')
    document.body.appendChild(root)
    const exts = createRichMarkdownExtensions({ codec })
    const e1 = { element: root, extensions: exts, contentType: 'markdown' as const }
    const editor = new Editor({
      ...e1,
      content: encodeRawMarkdownHtmlForRichEditor(bodyOnly, codec)
    })
    try {
      let [bodyFrom, bodyTo] = [-1, -1]
      editor.state.doc.descendants((node, pos) => {
        if (node.isText && node.text === 'Body') {
          ;[bodyFrom, bodyTo] = [pos, pos + node.text.length]
          return false
        }
        return true
      })
      expect(bodyFrom).toBeGreaterThan(0)
      editor.commands.setTextSelection({ from: bodyFrom, to: bodyTo })
      const readRich = (markdownSource: string | null) => {
        const a = { editor, root, relativePath: 'docs/guide.md', worktreeId: 'wt-1' }
        return readRichMarkdownInlineChatSelection({ ...a, markdownSource })
      }
      // Without verified source, must refuse rather than falling back to canonical `# Title\n\nBody` (line 3).
      expect(readRich(null)).toBeNull()
      // With verified Setext source, `Body` maps to exact line 4 (not canonical line 3).
      const setext = readRich('Title\n=====\n\nBody')
      expect(setext?.range).toEqual(rng(4, 1, 4, 5))
      expect(setext?.selectedRawText).toBe('Body')
      // With YAML frontmatter + Setext heading, `Body` maps to exact line 7.
      const fm = readRich(fullWithFrontmatter)
      expect(fm?.range).toEqual(rng(7, 1, 7, 5))
      expect(fm?.selectedRawText).toBe('Body')
      // Diverged/unaligned source must fail closed instead of guessing coordinates.
      expect(readRich('Title\n=====\n\nCompletely different paragraph')).toBeNull()
    } finally {
      editor.destroy()
      root.remove()
    }
  })

  it('omits dirtyBuffer on read-only sides, refuses missing/oversized dirty text, and keeps compact hunks', () => {
    const db1 = {
      viewTarget: { kind: 'working-tree' as const, headSha: HEAD_SHA },
      isDiffOriginalSide: false
    }
    const db2 = { isDirty: true, baselineText: 'old', liveText: null, range: rng(1, 1, 1, 5) }
    const dirtyBuf = (o: Partial<Parameters<typeof opener.buildInlineChatDirtyBufferSafely>[0]>) =>
      opener.buildInlineChatDirtyBufferSafely({ ...db1, ...db2, ...o })
    const empty = { ok: true, dirtyBuffer: undefined }
    expect(dirtyBuf({ viewTarget: { kind: 'commit', commitSha: COMMIT_SHA } })).toEqual(empty)
    expect(dirtyBuf({ isDiffOriginalSide: true })).toEqual(empty)
    // Dirty writable source with missing/null liveText must fail closed rather than anchoring to disk.
    expect(dirtyBuf({})).toEqual({ ok: false })
    expect(dirtyBuf({ viewTarget: { kind: 'folder' }, liveText: undefined })).toEqual({ ok: false })
    const fullRes = { ok: true, dirtyBuffer: { kind: 'full', content: 'new' } }
    expect(dirtyBuf({ liveText: 'new' })).toEqual(fullRes)
    // Large dirty files (> 1 MiB) retain compact hunk payloads when baselineText is provided.
    const filler = Array.from({ length: 22_000 }, (_, i) => `line-${i}-${'x'.repeat(45)}`).join(
      '\n'
    )
    const cArg = { baselineText: `header\n${filler}`, liveText: `header-edited\n${filler}` }
    const compact = dirtyBuf({ ...cArg, range: rng(1, 1, 1, 14) })
    expect(compact.ok).toBe(true)
    if (compact.ok) {
      expect(compact.dirtyBuffer?.kind).toBe('hunks')
    }
    // > 1 MiB single selected line triggers buildInlineChatDirtyBufferPayload throw; must refuse ({ ok: false }).
    const tooWide = { liveText: 'x'.repeat(1024 * 1024 + 32), range: rng(1, 1, 1, 10) }
    expect(dirtyBuf(tooWide)).toEqual({ ok: false })
  })
})

describe('real Monaco bare-CR inline-chat proof invariants', () => {
  const initial = useAppStore.getState()
  const [repoId, repoPath, rel, indexOid] = ['repo', '/repo', 'new.ts', 'c'.repeat(40)]
  const [lang, wtId] = ['typescript', composeWorktreeId(repoId, repoPath)]
  const models: monaco.editor.ITextModel[] = []
  const bF1 = { id: 'combined', worktreeId: wtId, mode: 'diff' as const, filePath: repoPath }
  const baseFile = makeOpenFile({ ...bF1, relativePath: '', diffSource: 'combined-uncommitted' })
  const mkModel = (t: string) => {
    const m = monaco.editor.createModel(t, lang)
    return (models.push(m), m)
  }
  const noop = () => ({ dispose: () => {} })
  const bH1 = { saveViewState: () => N, restoreViewState: () => {}, addAction: noop }
  const bH2 = { onDidFocusEditorText: noop, onDidFocusEditorWidget: noop }
  const bH3 = { getContainerDomNode: () => document.createElement('div') }
  const bH4 = { getScrolledVisiblePosition: () => ({ top: 1, left: 1, height: 18 }) }
  const baseHost = { ...bH1, ...bH2, ...bH3, ...bH4 }
  type M = monaco.editor.ITextModel
  const mkHost = (m: M, getSelection: () => monaco.Selection, onAvail: (v: boolean) => void) => {
    const createContextKey = <T extends monaco.editor.ContextKeyValue>(_k: string, _v: T) => ({
      set: (n: T | undefined) => void onAvail(Boolean(n))
    })
    const mOps = { getModel: () => m, getValue: () => m.getValue(), getSelection }
    const eOps = { pushUndoStop: () => (m.pushStackElement(), true) }
    const sub = { onDidChangeModelContent: (cb: () => void) => m.onDidChangeContent(cb) }
    return { ...baseHost, ...mOps, ...eOps, ...sub, createContextKey }
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: editor double delegates all model ops to a real Monaco ITextModel.
  const asEd = (h: object) => h as unknown as monaco.editor.IStandaloneCodeEditor
  const seed = (f: ReturnType<typeof makeOpenFile>, fn: (req: unknown) => Promise<never>) => {
    const wt = makeWorktree({ id: wtId, repoId, path: repoPath, hostId: 'local', head: HEAD_SHA })
    const nav = { activeWorktreeId: wtId, activeTabType: 'editor' as const, activeFileId: f.id }
    const view = { activeView: 'terminal' as const, openFiles: [f] }
    const repo = { id: repoId, path: repoPath, displayName: 'repo', addedAt: 0, badgeColor: '#000' }
    const caps = { local: { supported: true, supportsIndexProof: true } }
    const h1 = { resolveInlineChatFile: () => new Promise<never>(() => {}), createInlineChat: fn }
    const hooks = { ...h1, ensureInlineChatRepoSubscribed: () => () => {}, reanchorInlineChat: fn }
    const sA = { ...nav, ...view, ...hooks, repos: [repo], worktreesByRepo: { [repoId]: [wt] } }
    useAppStore.setState({ ...sA, inlineChatCapabilitiesByHost: caps })
  }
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
      const activeFile =
        scope === 'combined'
          ? baseFile
          : { ...baseFile, filePath: '/repo/new.ts', relativePath: rel, diffSource: area }
      seed(activeFile, async (req) => {
        sent.push(req)
        throw new Error('unexpected')
      })
      const st = { path: rel, indexOid, added: 1, removed: 1, status: 'modified' as const }
      const entries = (['staged', 'unstaged'] as const).map((a) => ({ ...st, area: a }))
      useAppStore
        .getState()
        .setGitStatus(wtId, { head: HEAD_SHA, conflictOperation: 'unknown', entries })
      const bins = { originalIsBinary: false as const, modifiedIsBinary: false as const }
      const [oTxt, mTxt] = [original ? rawBody : 'foo first\n', original ? 'bar\n' : rawBody]
      const dA = { kind: 'text' as const, originalContent: oTxt, modifiedContent: mTxt, ...bins }
      const diff = { ...dA, headSha: HEAD_SHA, indexOid }
      const side = original ? ('original' as const) : ('modified' as const)
      const state = useAppStore.getState()
      let drawer
      if (scope === 'combined') {
        const entry = { area, path: rel, status: 'modified' as const }
        const src = contentTypes.captureCombinedSectionSource(state, baseFile, entry)
        const f = { dirty: false, collapsed: false, loading: false, largeDiffRenderLimit: N }
        const diffResult = contentTypes.stampCombinedDiffResult(diff, src, src)
        const row = { ...entry, ...diff, ...f, key: `${area}:${rel}`, diffResult }
        const o1 = { fileId: baseFile.id, viewStateId: baseFile.id, visible: true }
        const opt = { ...o1, sideBySide: true, isLargeDiffLimited: false }
        drawer = renderHook(() => {
          const d = useCombinedDiffSectionSelection({ current: N }, N, row, lang, wtId, opt)!
          useSectionDraftSources(d)
          return d
        }).result.current
      } else {
        const gitStatusEntries = state.gitStatusByWorktree[wtId]
        const sf = { isSingleDiff: true, isChangesMode: false, isDiffSurface: true }
        const sf2 = { isMarkdown: false, sideBySide: true, state, gitStatusEntries }
        const diffContent = { ...diff, loadedHeadSha: HEAD_SHA }
        const sf3 = { activeFile, diffContent, viewerDiffLimitState: 'unrestricted' as const }
        const t = resolveEditorPanelInlineChatDrawerTarget({ ...sf, ...sf2, ...sf3 })!
        drawer = { ...t, indexOid, viewStateId: baseFile.id }
        renderHook(() => useInlineChatProjectionSource(drawer))
      }
      const disabled = original
        ? !drawer.originalViewTarget || drawer.originalTargetStale
        : drawer.primaryTargetStale
      expect(disabled).toBe(true)
      const model = mkModel(rawBody)
      let available = false
      const gS = () => new monaco.Selection(line, 1, line, 4)
      const editor = mkHost(model, gS, (v) => (available = v))
      const viewTarget = original ? drawer.originalViewTarget : drawer.primaryViewTarget
      const d1 = { relativePath: rel, modelOwnerKey: baseFile.id, worktreeId: wtId }
      const d2 = { viewStateId: drawer.viewStateId, fileRepoHeadSha: HEAD_SHA }
      const d3 = { effectiveSideBySide: true, baseDisabled: false }
      const [oSt, mSt] = [drawer.originalTargetStale, drawer.primaryTargetStale]
      const d4 = { originalDisabled: oSt, modifiedDisabled: mSt, baselineText: mSt ? N : rawBody }
      const c1 = { fileId: drawer.fileId, section: drawer.section, viewTarget }
      const cA = { combinedSectionArea: area, liveText: original ? undefined : drawer.liveText }
      const c2 = { ...cA, baselineText: original ? rawBody : drawer.baselineText, disabled }
      const c3 = { ...c1, ...c2, isDirty: !original && drawer.sectionDirty }
      const dMeta = diffProps.buildDiffViewerInlineChatSelectionMeta({ ...d1, ...d2, ...d3, ...d4 })
      const inlineChat =
        scope === 'single' ? dMeta[original ? 'originalInlineChat' : 'modifiedInlineChat'] : c3
      const mBase = { relativePath: drawer.filePath, languageId: lang, side, worktreeId: wtId }
      const mExtra = { viewStateId: drawer.viewStateId, sectionKey: drawer.sectionKey }
      const [eLay, noOp] = ['side-by-side' as const, () => {}]
      const gMeta = () => ({ ...mBase, ...mExtra, effectiveDiffLayout: eLay, inlineChat })
      const bCfg = { editor, dismissOffer: noOp, getMeta: gMeta }
      const binding = installMonacoInlineChatActionBinding(bCfg)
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
        const rItem = fixtures.FIXTURE_UNANCHORED_ITEMS[0]
        const outcome = await act(async () => ctrl.current.handleReanchorAnchor(rItem))
        expect(outcome.outcome).toBe(original ? 'no-selection' : 'forbidden')
        const captured = monacoReader.readMonacoPrimaryInlineChatSelection(editor, mBase)!
        const cB = { fileId: drawer.fileId, section: drawer.section, viewTarget }
        const pA = { viewStateId: drawer.viewStateId, selection: captured }
        const expT = model.getValue(undefined, true)
        const pB = { ...pA, context: { ...cB, baselineText: rawBody }, expectedBufferText: expT }
        const res = opener.resolveVerifiedInlineChatSelectionPayload(pB)
        expect(res).toBeNull()
        expect(sent).toEqual([])
      } finally {
        binding.dispose()
      }
    }
  )

  it('prevents MonacoEditor double-BOM mount/update corruption and keeps clean, dirty, double-BOM, and Markdown BOM inline chat sound', async () => {
    const [bomBody, dblBom] = ['\uFEFFheader\nfoo other\n', '\uFEFF\uFEFFfoo bar\n']
    const bomSha = '6f8efea66b21fd36ee7c2df6c4d3c64bb02bdfdcda060574aa2a3312050b9a9d'
    const dblSha = '54e20815bbb06af79c814550590d56f464d8327106a7ff02ff29f2671ec1e7d3'
    const [model, dblModel] = [mkModel(bomBody), mkModel(dblBom)]
    const [s2, s1] = [new monaco.Selection(2, 1, 2, 4), new monaco.Selection(1, 2, 1, 5)]
    const no = () => {}
    let [selection, avail, edits, content] = [s2, false, 0, bomBody]
    model.onDidChangeContent(() => void (edits += 1))
    const onAv = (v: boolean) => void (avail = v)
    const [host, dblHost] = [mkHost(model, () => selection, onAv), mkHost(dblModel, () => s1, no)]
    const [ed, dEd] = [asEd(host), asEd(dblHost)]
    const mSync = contentSync.syncContentOnMount(ed, bomBody, 'undoable', model.getValue())
    const dSync = contentSync.syncContentOnMount(dEd, dblBom, 'undoable', dblModel.getValue())
    const mSnap = [mSync, edits, model.getValue(), model.getValue(undefined, true)]
    expect(mSnap).toEqual([false, 0, 'header\nfoo other\n', bomBody])
    const dSnap = [dSync, dblModel.getValue(), dblModel.getValue(undefined, true)]
    expect(dSnap).toEqual([false, '\uFEFFfoo bar\n', dblBom])
    contentSync.syncContentUpdate(ed, '\uFEFFheader\nfoo v2\n', 'undoable')
    const uSnap = [model.getLineContent(1), model.getValue(), model.getValue(undefined, true)]
    expect(uSnap).toEqual(['header', 'header\nfoo v2\n', '\uFEFFheader\nfoo v2\n'])
    contentSync.syncContentUpdate(ed, bomBody, 'undoable')
    const id = 'edit-bom'
    const e1 = { id, worktreeId: wtId, mode: 'edit' as const, filePath: '/repo/new.ts' }
    const editFile = makeOpenFile({ ...e1, relativePath: rel })
    const [sent, emitted]: [unknown[], string[]] = [[], []]
    seed(editFile, async (req) => {
      sent.push(InlineChatCreateParams.parse(JSON.parse(JSON.stringify(req))))
      throw new Error('stop')
    })
    const wt = { kind: 'working-tree' as const, headSha: HEAD_SHA }
    const bElig = { isDiffOriginalSide: false, viewTarget: wt, isDirty: false, liveText: undefined }
    const mElig = { ...bElig, baselineText: bomBody, surfaceKind: 'monaco-file' as const }
    const pKind = 'markdown-preview' as const
    const pElig = { ...bElig, baselineText: '\uFEFF# T\n', surfaceKind: pKind }
    const mOk = opener.isInlineChatBufferCompatibleWithSource(bomBody, mElig)
    const pOk = opener.isInlineChatBufferCompatibleWithSource('\uFEFF# T\n', pElig)
    expect([mOk, pOk]).toEqual([false, true])
    const ef1 = { isSingleDiff: false, isChangesMode: false, isDiffSurface: false }
    const ef2 = { isMarkdown: false, sideBySide: false, state: useAppStore.getState() }
    const ef3 = { gitStatusEntries: undefined, activeFile: editFile }
    const fc = { content: bomBody, isBinary: false }
    const t = resolveEditorPanelInlineChatDrawerTarget({ ...ef1, ...ef2, ...ef3, fileContent: fc })!
    const drawer = { ...t, viewStateId: id }
    const onContentChange = (next: string) => {
      emitted.push(next)
      content = next
      useAppStore.getState().setEditorDraft(id, next)
      useAppStore.getState().markFileDirty(id, true)
    }
    const bridge = renderHook(
      ({ text }) => {
        useInlineChatProjectionSource(drawer)
        const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(ed)
        const contentRef = useRef(text)
        const contentSyncModeRef = useRef<contentSync.MonacoContentSyncMode>('undoable')
        contentRef.current = text
        const p1 = { editorRef, mountedEditor: ed, content: text, contentRef, contentSyncModeRef }
        const p2 = { modelKey: model.uri.toString(), fileId: id, onContentChange }
        return useMonacoContentSyncBridge({ ...p1, ...p2 })
      },
      { initialProps: { text: content } }
    )
    const meta = { relativePath: rel, languageId: lang, worktreeId: wtId, viewStateId: id }
    const getMeta = () => ({ ...meta, inlineChat: { fileId: id, baselineText: bomBody } })
    const binding = installMonacoInlineChatActionBinding({
      editor: host,
      dismissOffer: no,
      getMeta
    })
    const prompt = { agent: 'codex' as const, permission: 'ask' as const, paths: [], text: 'x' }
    const openSend = async (sL: number, sC: number, eL: number, eC: number) => {
      selection = new monaco.Selection(sL, sC, eL, eC)
      binding.syncAvailability({ exact: true })
      let ok = false
      act(() => void (ok = binding.trigger()))
      const draft = useAppStore.getState().inlineChatFloatingWindow
      const ready = draft?.mode === 'draft' && submitSel.canSubmitInlineChatDraft(draft)
      expect([avail, ok, ready]).toEqual([true, true, true])
      if (draft?.mode === 'draft') {
        await act(async () => submitInlineChat(draft, prompt))
      }
      act(() => useAppStore.getState().closeInlineChatFloatingWindow())
    }
    try {
      await openSend(2, 1, 2, 4)
      expect(sent[0]).toMatchObject({ expectedContentSha256: bomSha, selectedRawText: 'foo' })
      act(() => model.applyEdits([{ range: new monaco.Range(2, 5, 2, 10), text: 'typed' }]))
      bridge.rerender({ text: content })
      expect(emitted).toEqual(['header\nfoo typed\n'])
      const dirty = { kind: 'full', content: 'header\nfoo typed\n' }
      for (const [sL, sC, eL, eC, raw] of [
        [2, 1, 2, 4, 'foo'],
        [1, 1, 1, 7, 'header']
      ] as const) {
        await openSend(sL, sC, eL, eC)
        expect(sent.at(-1)).toMatchObject({ selectedRawText: raw, dirtyBuffer: dirty })
      }
      const filler = `${'x'.repeat(1050)}\n`.repeat(1000)
      const h1 = {
        viewTarget: wt,
        isDiffOriginalSide: false,
        isDirty: true,
        range: rng(2, 1, 2, 4)
      }
      const h2 = { baselineText: `${bomBody}${filler}`, liveText: `header\nfoo typed\n${filler}` }
      const hunks = opener.buildInlineChatDirtyBufferSafely({ ...h1, ...h2 })
      const hDb = hunks.ok && hunks.dirtyBuffer?.kind === 'hunks' && hunks.dirtyBuffer
      expect(hDb && hDb.selectedLines[0]).toBe('foo typed')
      const readM = (m: M, s: monaco.Selection, side?: 'original') =>
        monacoReader.readMonacoPrimaryInlineChatSelection(
          mkHost(m, () => s, no),
          side ? { ...meta, side } : meta
        )!
      type Ctx = opener.OpenInlineChatFromSelectionArgs['context']
      const payM = (m: M, selection: monacoReader.CapturedInlineChatSelection, context: Ctx) => {
        const b1 = { viewStateId: id, selection, context, expectedBufferText: m.getValue() }
        const expectedBufferWithBomText = m.getValue(undefined, true)
        return opener.resolveVerifiedInlineChatSelectionPayload({
          ...b1,
          expectedBufferWithBomText
        })
      }
      const dblSel = readM(dblModel, s1, 'original')
      const cA = { fileId: id, surfaceKind: 'monaco-diff-original' as const, baselineText: dblBom }
      const context = { ...cA, viewTarget: { kind: 'commit' as const, commitSha: HEAD_SHA } }
      expect(await payM(dblModel, dblSel, context)?.contentDigest).toBe(dblSha)
      // R8-F1: non-BOM/empty -> BOM reload/remount keeps line 1 clean and proves BOM SHA on line 2.
      const bomV2 = '\uFEFFheader\nfoo v2\n'
      const v2Sha = '40579b22badada49d8b64f909ad28dc1fb15ecd902cb04a086c468793fa4eccf'
      const [mUpd, mMnt, mEmp] = ['header\nfoo other\n', 'header\nfoo other\n', ''].map(mkModel)
      const [hU, hM, hE] = [mUpd, mMnt, mEmp].map((m) => asEd(mkHost(m, () => s2, no)))
      contentSync.syncContentUpdate(hU, bomV2, 'undoable')
      const mntChg = contentSync.syncContentOnMount(hM, bomBody, 'undoable', mMnt.getValue())
      contentSync.syncContentUpdate(hE, bomBody, 'undoable')
      const f1Act = [mUpd.getValue(), mntChg, ...[mUpd, mMnt, mEmp].map((m) => m.getLineContent(1))]
      const f1Exp = ['header\nfoo v2\n', false, 'header', 'header', 'header']
      expect(f1Act).toEqual(f1Exp)
      const st = useAppStore.getState()
      act(() => (st.clearEditorDraft(id), st.markFileDirty(id, false)))
      const v2Pay = payM(mUpd, readM(mUpd, s2), { fileId: id, baselineText: bomV2 })
      expect(await v2Pay?.contentDigest).toBe(v2Sha)
      // R8-F2: dirty double-BOM tab-switch remount preserves literal U+FEFF at 1:1 and Inline Chat.
      const mDbl = mkModel('\uFEFF\uFEFFheader\nfoo other\n')
      mDbl.applyEdits([{ range: new monaco.Range(2, 5, 2, 10), text: 'typed' }])
      const eBuf = mDbl.getValue()
      const dEd2 = asEd(mkHost(mDbl, () => s2, no))
      const dChg = contentSync.syncContentOnMount(dEd2, eBuf, 'undoable-draft', eBuf)
      const dExp = [false, '\uFEFFheader', '\uFEFFheader\nfoo typed\n']
      expect([dChg, mDbl.getLineContent(1), eBuf]).toEqual(dExp)
      act(() => (st.setEditorDraft(id, eBuf), st.markFileDirty(id, true)))
      const dblCtx = { fileId: id, baselineText: '\uFEFF\uFEFFheader\nfoo other\n' }
      const dFull = { kind: 'full', content: eBuf }
      expect(payM(mDbl, readM(mDbl, s2), dblCtx)?.dirtyBuffer).toEqual(dFull)
      // R9-F1: split-pane bridge undoable-draft (double-BOM & inserted U+FEFF), defaultValue, mode-flip & Scenario Z Discard.
      type SyncM = contentSync.MonacoContentSyncMode
      const m2B = mkModel('\uFEFF\uFEFFheader\nfoo other\n')
      const ed2B = asEd(mkHost(m2B, () => s2, no))
      const init2B: { text: string; mode: SyncM } = {
        text: '\uFEFF\uFEFFheader\nfoo other\n',
        mode: 'undoable'
      }
      const br2B = renderHook(
        ({ text, mode }: { text: string; mode: SyncM }) => {
          const [edR, cR, mR] = [useRef<typeof ed2B | null>(ed2B), useRef(text), useRef(mode)]
          cR.current = text
          mR.current = mode
          const b1 = { editorRef: edR, mountedEditor: ed2B, content: text, contentRef: cR }
          const b2 = { contentSyncModeRef: mR, modelKey: m2B.uri.toString(), fileId: id }
          return useMonacoContentSyncBridge({ ...b1, ...b2, onContentChange: no })
        },
        { initialProps: init2B }
      )
      const dCompat = (m: M, live: string, base: string) => {
        const el = { ...mElig, isDirty: true, liveText: live, baselineText: base }
        return opener.isInlineChatBufferCompatibleWithSource(m.getValue(), el)
      }
      br2B.rerender({ text: eBuf, mode: 'undoable-draft' })
      const c2B = dCompat(m2B, eBuf, '\uFEFF\uFEFFheader\nfoo other\n')
      expect([m2B.getLineContent(1), m2B.getValue(), c2B]).toEqual(['\uFEFFheader', eBuf, true])
      br2B.unmount()
      const m2BI = mkModel('header\nfoo other\n')
      const ed2BI = asEd(mkHost(m2BI, () => s2, no))
      contentSync.syncContentUpdate(ed2BI, bomBody, 'undoable-draft')
      const biAct = [
        m2BI.getLineContent(1),
        m2BI.getValue(),
        dCompat(m2BI, bomBody, 'header\nfoo other\n')
      ]
      expect(biAct).toEqual(['\uFEFFheader', bomBody, true])
      // Scenario Z Discard: raw disk BOM ('undoable') removes bogus literal U+FEFF on update & remount.
      contentSync.syncContentUpdate(ed2BI, bomBody, 'undoable')
      const mZ = mkModel(contentSync.encodeMonacoModelInitialContent(bomBody, true))
      const zEd = asEd(mkHost(mZ, () => s2, no))
      const zChg = contentSync.syncContentOnMount(zEd, bomBody, 'undoable', mZ.getValue())
      const mFirst = mkModel(contentSync.encodeMonacoModelInitialContent(eBuf, true))
      const mFlip = mkModel(bomBody)
      const [fEd, fK, okT] = [asEd(mkHost(mFlip, () => s2, no)), mFlip.uri.toString(), () => true]
      const pmR: { current: SyncM } = { current: 'undoable' }
      const [lsR, apR] = [{ current: bomBody }, { current: false }]
      const doFlip = (m: SyncM) =>
        contentSync.syncContentOnModeChange(fEd, fK, bomBody, m, pmR, okT, lsR, apR)
      doFlip('undoable-draft')
      const flipDraft = mFlip.getValue()
      doFlip('undoable')
      const zA = [m2BI.getLineContent(1), m2BI.getValue(), zChg, mZ.getLineContent(1)]
      const zB = [mFirst.getValue(), flipDraft, mFlip.getValue()]
      const zE1 = ['header', 'header\nfoo other\n', true, 'header']
      const zE2 = [eBuf, bomBody, 'header\nfoo other\n']
      expect([...zA, ...zB]).toEqual([...zE1, ...zE2])
      // R8-F4: dirty double-BOM & literal U+FEFF line-1 1:2-1:5 capture + submit (full & >1 MiB hunks).
      const [f4B, bigB] = ['\uFEFF\uFEFFfoo bar\nline2\n', `\uFEFF\uFEFFfoo bar\nline2\n${filler}`]
      const [mF4, mIns, mBig] = [f4B, 'foo bar\nline2\n', bigB].map(mkModel)
      mF4.applyEdits([{ range: new monaco.Range(2, 1, 2, 6), text: 'line2-edit' }])
      mIns.applyEdits([{ range: new monaco.Range(1, 1, 1, 1), text: '\uFEFF' }])
      mBig.applyEdits([{ range: new monaco.Range(2, 1, 2, 6), text: 'line2-edit' }])
      const sk = 'monaco-diff-modified' as const
      const prf = { viewStateId: id, pairingRevision: 1, baselineKey: 'k1' }
      const sBase = { ...prf, key: id, absolutePath: '/repo/new.ts', surfaceKind: sk }
      const chkL1 = (m: M, base: string) => {
        const live = m.getValue()
        act(() => (st.setEditorDraft(id, live), st.closeInlineChatFloatingWindow()))
        const s = readM(m, s1)
        const p = payM(m, s, { fileId: id, baselineText: base })!
        act(() => opener.openVerifiedInlineChatSelection(p, id))
        const w = useAppStore.getState().inlineChatFloatingWindow
        const dA = { range: s.range, selectedRawText: 'foo', dirtyBuffer: p.dirtyBuffer }
        const dS = { ...dA, viewTarget: wt, section: undefined, proof: prf, surfaceKind: sk }
        const src = { ...sBase, baselineText: base }
        const okD = submitSel.matchesInlineChatDraftSource(dS, src, {
          isDirty: true,
          liveText: live
        })
        return [
          p.dirtyBuffer,
          w?.mode === 'draft' && submitSel.canSubmitInlineChatDraft(w),
          okD
        ] as const
      }
      expect(chkL1(mF4, f4B)).toEqual([{ kind: 'full', content: mF4.getValue() }, true, true])
      const insExp = [{ kind: 'full', content: mIns.getValue() }, true, true]
      expect(chkL1(mIns, 'foo bar\nline2\n')).toEqual(insExp)
      const [bigDb, bigSub, bigDiff] = chkL1(mBig, bigB)
      const bigL = bigDb?.kind === 'hunks' && bigDb.selectedLines
      expect([bigL, bigSub, bigDiff]).toEqual([['\uFEFFfoo bar'], true, true])
    } finally {
      binding.dispose()
    }
  })
})
