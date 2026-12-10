import { Editor } from '@tiptap/core'
import { describe, expect, it } from 'vitest'
import type { InlineChatLineRange } from '../../../../../shared/inline-chat/inline-chat-types'
import { createRichMarkdownEditorCodec } from '../../editor/rich-markdown/document/rich-markdown-source-transport'
import { encodeRawMarkdownHtmlForRichEditor } from '../../editor/rich-markdown/raw-source/raw-markdown-html'
import { createRichMarkdownExtensions } from '../../editor/rich-markdown/schema/rich-markdown-extensions'
import {
  alignMarkdownBlocksWithProseMirror,
  extractMarkdownSourceBlocks,
  parseMarkdownSourceDocument,
  projectSourceRangeToMarkdownAnchor,
  readProseMirrorTopLevelBlockDescriptors,
  resolveMarkdownVisibleSelectionToSourceRange,
  type ProseMirrorBlockDescriptor
} from './markdown-inline-anchor-mapper'

function lineRange(
  startLine: number,
  startCol: number,
  endLine: number,
  endCol: number
): InlineChatLineRange {
  return { startLine, startCol, endLine, endCol }
}

function alignWithRealRichEditor(markdown: string) {
  const codec = createRichMarkdownEditorCodec()
  const editor = new Editor({
    element: null,
    extensions: createRichMarkdownExtensions({ codec }),
    content: encodeRawMarkdownHtmlForRichEditor(markdown, codec),
    contentType: 'markdown'
  })
  try {
    const sourceBlocks = extractMarkdownSourceBlocks(markdown)
    const pmBlocks = readProseMirrorTopLevelBlockDescriptors(editor)
    return {
      sourceBlocks,
      pmBlocks,
      alignment: alignMarkdownBlocksWithProseMirror(sourceBlocks, pmBlocks)
    }
  } finally {
    editor.destroy()
  }
}

function assertRoundTrip(
  source: string,
  range: InlineChatLineRange,
  expectedVisibleText: string,
  expectedOccurrence = 0,
  expectedBlockLines?: readonly [number, number]
): void {
  const projected = projectSourceRangeToMarkdownAnchor(source, range)
  expect(projected).not.toBeNull()
  expect(projected!.requiresBlockBorderFallback).toBe(false)
  expect(projected!.selectedVisibleText).toBe(expectedVisibleText)
  expect(projected!.visibleTextOccurrence).toBe(expectedOccurrence)
  if (expectedBlockLines) {
    expect([projected!.mdBlockStartLine, projected!.mdBlockEndLine]).toEqual(expectedBlockLines)
  }

  const resolved = resolveMarkdownVisibleSelectionToSourceRange(source, {
    selectedVisibleText: projected!.selectedVisibleText!,
    visibleTextOccurrence: projected!.visibleTextOccurrence,
    mdBlockStartLine: projected!.mdBlockStartLine,
    mdBlockEndLine: projected!.mdBlockEndLine
  })
  expect(resolved).not.toBeNull()
  expect(resolved!.range).toEqual(range)
  expect(resolved!.mdBlockStartLine).toBe(projected!.mdBlockStartLine)
  expect(resolved!.mdBlockEndLine).toBe(projected!.mdBlockEndLine)
}

describe('markdown-inline-anchor-mapper', () => {
  describe('non-rendered top-level node filtering & line-number accuracy', () => {
    it('excludes YAML frontmatter, reference definitions, and single/multi-line HTML comments while preserving exact 1-based line numbers', () => {
      const source = [
        '---',
        'title: Inline Chat Spec',
        'tags:',
        '  - markdown',
        '---',
        '',
        '<!-- Single-line HTML comment -->',
        '',
        '[spec]: https://example.com/spec "Spec"',
        '',
        '<!--',
        'Multi-line',
        'HTML comment',
        '-->',
        '',
        '# Heading After Non-Rendered Nodes',
        '',
        'See the [specification][spec] for details.',
        '',
        '<!-- Trailing comment -->'
      ].join('\n')

      const blocks = extractMarkdownSourceBlocks(source)
      expect(
        blocks.map((block) => ({
          kind: block.kind,
          startLine: block.startLine,
          endLine: block.endLine,
          visibleText: block.visibleText
        }))
      ).toEqual([
        {
          kind: 'heading',
          startLine: 16,
          endLine: 16,
          visibleText: 'Heading After Non-Rendered Nodes'
        },
        {
          kind: 'paragraph',
          startLine: 18,
          endLine: 18,
          visibleText: 'See the specification for details.'
        }
      ])

      // Selecting inside frontmatter, comments, or reference definitions yields no rendered anchor.
      expect(projectSourceRangeToMarkdownAnchor(source, lineRange(2, 1, 2, 10))).toBeNull()
      expect(projectSourceRangeToMarkdownAnchor(source, lineRange(7, 1, 7, 20))).toBeNull()
      expect(projectSourceRangeToMarkdownAnchor(source, lineRange(9, 1, 9, 20))).toBeNull()
      expect(projectSourceRangeToMarkdownAnchor(source, lineRange(12, 1, 13, 13))).toBeNull()

      assertRoundTrip(
        source,
        lineRange(16, 3, 16, 35),
        'Heading After Non-Rendered Nodes',
        0,
        [16, 16]
      )
      assertRoundTrip(source, lineRange(18, 10, 18, 23), 'specification', 0, [18, 18])
    })

    it('preserves exact 1-based line numbers and columns on CRLF files and normalizes whole-line Monaco selections', () => {
      const source = '---\r\ntitle: CRLF\r\n---\r\n\r\nAlpha beta gamma.\r\nSecond line here.\r\n'
      const blocks = extractMarkdownSourceBlocks(source)
      expect(blocks).toHaveLength(1)
      expect([blocks[0].startLine, blocks[0].endLine]).toEqual([5, 6])

      assertRoundTrip(source, lineRange(5, 7, 5, 11), 'beta', 0, [5, 6])

      // Monaco whole-line selection of line 5 ends at (6, 1) and normalizes to (5, 18).
      const wholeLine = projectSourceRangeToMarkdownAnchor(source, lineRange(5, 1, 6, 1))
      expect(wholeLine).not.toBeNull()
      expect(wholeLine!.normalizedSourceRange).toEqual(lineRange(5, 1, 5, 18))
      expect(wholeLine!.selectedVisibleText).toBe('Alpha beta gamma.')
    })
  })

  describe('hard line breaks and setext headings', () => {
    it('round-trips two-space hard breaks, backslash hard breaks, and remarkLineBreaks soft breaks', () => {
      const source = [
        'Two spaces first  ',
        'Two spaces second',
        '',
        'Backslash first\\',
        'Backslash second',
        '',
        'Soft break first',
        'Soft break second'
      ].join('\n')

      const blocks = extractMarkdownSourceBlocks(source)
      expect(blocks.map((block) => [block.startLine, block.endLine])).toEqual([
        [1, 2],
        [4, 5],
        [7, 8]
      ])

      assertRoundTrip(source, lineRange(1, 1, 1, 17), 'Two spaces first', 0, [1, 2])
      assertRoundTrip(source, lineRange(2, 1, 2, 18), 'Two spaces second', 0, [1, 2])
      assertRoundTrip(source, lineRange(1, 12, 2, 11), 'first\nTwo spaces', 0, [1, 2])
      assertRoundTrip(
        source,
        lineRange(4, 1, 5, 17),
        'Backslash first\nBackslash second',
        0,
        [4, 5]
      )
      assertRoundTrip(source, lineRange(7, 6, 8, 11), 'break first\nSoft break', 0, [7, 8])
    })

    it('maps single-line and multi-line setext headings to exact 1-based line spans and round-trips cleanly', () => {
      const source = [
        'Release Title',
        '=============',
        '',
        'Section One',
        'Details',
        '-----------',
        '',
        'Body prose.'
      ].join('\n')

      const blocks = extractMarkdownSourceBlocks(source)
      expect(
        blocks.map((block) => ({
          kind: block.kind,
          level: block.headingLevel,
          startLine: block.startLine,
          endLine: block.endLine,
          visibleText: block.visibleText
        }))
      ).toEqual([
        { kind: 'heading', level: 1, startLine: 1, endLine: 2, visibleText: 'Release Title' },
        {
          kind: 'heading',
          level: 2,
          startLine: 4,
          endLine: 6,
          visibleText: 'Section One\nDetails'
        },
        {
          kind: 'paragraph',
          level: undefined,
          startLine: 8,
          endLine: 8,
          visibleText: 'Body prose.'
        }
      ])

      assertRoundTrip(source, lineRange(1, 1, 1, 14), 'Release Title', 0, [1, 2])
      assertRoundTrip(source, lineRange(4, 1, 5, 8), 'Section One\nDetails', 0, [4, 6])

      // Selecting only the setext underline syntax falls back cleanly to block-border highlighting.
      const underlineOnly = projectSourceRangeToMarkdownAnchor(source, lineRange(2, 1, 2, 14))
      expect(underlineOnly).toMatchObject({
        requiresBlockBorderFallback: true,
        fallbackReason: 'syntax-only',
        mdBlockStartLine: 1,
        mdBlockEndLine: 2
      })
    })
  })

  describe('GitHub callouts, CJK remark-cjk-friendly paragraphs, and [[doc]] links', () => {
    it('round-trips GitHub callout bodies (> [!NOTE], > [!WARNING]) and flags header-only selections', () => {
      const source = [
        '> [!NOTE]',
        '> First callout line',
        '> Second **bold** line',
        '',
        '> [!WARNING]',
        '>',
        '> Careful after blank line.'
      ].join('\n')

      const blocks = extractMarkdownSourceBlocks(source)
      expect(blocks).toHaveLength(2)
      expect(blocks[0]).toMatchObject({
        kind: 'blockquote',
        calloutKind: 'note',
        startLine: 1,
        endLine: 3,
        visibleText: 'First callout line\nSecond bold line'
      })
      expect(blocks[1]).toMatchObject({
        calloutKind: 'warning',
        startLine: 5,
        endLine: 7,
        visibleText: 'Careful after blank line.'
      })

      assertRoundTrip(source, lineRange(2, 3, 2, 21), 'First callout line', 0, [1, 3])
      assertRoundTrip(source, lineRange(3, 12, 3, 16), 'bold', 0, [1, 3])
      assertRoundTrip(source, lineRange(2, 9, 3, 23), 'callout line\nSecond bold line', 0, [1, 3])
      assertRoundTrip(source, lineRange(7, 3, 7, 28), 'Careful after blank line.', 0, [5, 7])

      const headerProjection = projectSourceRangeToMarkdownAnchor(source, lineRange(1, 1, 1, 10))
      expect(headerProjection).toMatchObject({
        requiresBlockBorderFallback: true,
        fallbackReason: 'callout-header',
        mdBlockStartLine: 1,
        mdBlockEndLine: 3
      })
    })

    it('round-trips CJK paragraphs parsed with remark-cjk-friendly and autolink prose boundary', () => {
      const source = [
        '这是**「重要」**内容，以及*（补充说明）*和~~删除线~~。',
        '',
        '参考链接 https://example.com/guide。'
      ].join('\n')

      const blocks = extractMarkdownSourceBlocks(source)
      expect(blocks).toHaveLength(2)
      expect(blocks[0].visibleText).toBe('这是「重要」内容，以及（补充说明）和删除线。')
      expect(blocks[1].visibleText).toBe('参考链接 https://example.com/guide。')

      assertRoundTrip(source, lineRange(1, 5, 1, 9), '「重要」', 0, [1, 1])
      assertRoundTrip(source, lineRange(1, 1, 1, 13), '这是「重要」内容', 0, [1, 1])
      assertRoundTrip(source, lineRange(1, 17, 1, 23), '（补充说明）', 0, [1, 1])
      assertRoundTrip(source, lineRange(3, 6, 3, 31), 'https://example.com/guide', 0, [3, 3])
    })

    it('round-trips [[doc]] and [[target|alias]] links via remarkMarkdownDocLinks', () => {
      const source = '阅读 [[specs/architecture]] 和 [[specs/api|API 指南]] 了解更多。'
      const blocks = extractMarkdownSourceBlocks(source)
      expect(blocks).toHaveLength(1)
      expect(blocks[0].visibleText).toBe('阅读 specs/architecture 和 API 指南 了解更多。')

      assertRoundTrip(source, lineRange(1, 4, 1, 26), 'specs/architecture', 0, [1, 1])
      assertRoundTrip(source, lineRange(1, 29, 1, 49), 'API 指南', 0, [1, 1])
      assertRoundTrip(
        source,
        lineRange(1, 1, 1, 55),
        '阅读 specs/architecture 和 API 指南 了解更多。',
        0,
        [1, 1]
      )
    })

    it('round-trips fenced code blocks, lists, blockquotes, tables, escapes, entities, and multi-block spans', () => {
      const source = [
        'Use \\*stars\\* &amp; `inlineCode`.',
        '',
        '```ts',
        'const alpha = 1',
        'const beta = 2',
        '```',
        '',
        '- Item one',
        '- Item **two**',
        '',
        '> Quoted line one',
        '> Quoted line two',
        '',
        '| Name | Score |',
        '| --- | --- |',
        '| Alice | 98 |'
      ].join('\n')

      assertRoundTrip(source, lineRange(1, 5, 1, 20), '*stars* &', 0, [1, 1])
      assertRoundTrip(source, lineRange(1, 22, 1, 32), 'inlineCode', 0, [1, 1])
      assertRoundTrip(source, lineRange(5, 1, 5, 15), 'const beta = 2', 0, [3, 6])
      assertRoundTrip(source, lineRange(9, 3, 9, 13), 'Item two', 0, [8, 9])
      assertRoundTrip(
        source,
        lineRange(11, 3, 12, 18),
        'Quoted line one\nQuoted line two',
        0,
        [11, 12]
      )
      assertRoundTrip(source, lineRange(16, 3, 16, 8), 'Alice', 0, [14, 16])
      assertRoundTrip(source, lineRange(9, 3, 11, 9), 'Item two\nQuoted', 0, [8, 12])
    })
  })

  describe('repeated visible-text occurrence disambiguation', () => {
    it('records 0-based visibleTextOccurrence for repeated phrases and resolves back to the exact occurrence', () => {
      const source = 'The cat sat on the **cat** mat beside the cat.'
      assertRoundTrip(source, lineRange(1, 5, 1, 8), 'cat', 0)
      assertRoundTrip(source, lineRange(1, 22, 1, 25), 'cat', 1)
      assertRoundTrip(source, lineRange(1, 43, 1, 46), 'cat', 2)
    })

    it('disambiguates repeated list items at both list scope and narrowed Preview <li> line scope', () => {
      const source = ['- repeat', '- repeat', '', 'Other paragraph with repeat.'].join('\n')

      assertRoundTrip(source, lineRange(2, 3, 2, 9), 'repeat', 1, [1, 2])

      // Narrowed Preview <li> scope (lines 2..2): occurrence 0 resolves to line 2 AND returns
      // canonical occurrence 1 within the returned enclosing list [1..2] so it round-trips.
      const liResolved = resolveMarkdownVisibleSelectionToSourceRange(source, {
        selectedVisibleText: 'repeat',
        visibleTextOccurrence: 0,
        mdBlockStartLine: 2,
        mdBlockEndLine: 2
      })
      expect(liResolved).not.toBeNull()
      expect(liResolved!.range).toEqual(lineRange(2, 3, 2, 9))
      expect(liResolved!.mdBlockStartLine).toBe(1)
      expect(liResolved!.mdBlockEndLine).toBe(2)
      expect(liResolved!.visibleTextOccurrence).toBe(1)
      expect(liResolved!.matchedExactScope).toBe(true)

      const roundTrippedFromLi = resolveMarkdownVisibleSelectionToSourceRange(source, {
        selectedVisibleText: 'repeat',
        visibleTextOccurrence: liResolved!.visibleTextOccurrence,
        mdBlockStartLine: liResolved!.mdBlockStartLine,
        mdBlockEndLine: liResolved!.mdBlockEndLine
      })
      expect(roundTrippedFromLi?.range).toEqual(lineRange(2, 3, 2, 9))

      // Document-wide lookup returns canonical occurrence 0 relative to its enclosing block [4..4].
      const docWide = resolveMarkdownVisibleSelectionToSourceRange(source, {
        selectedVisibleText: 'repeat',
        visibleTextOccurrence: 2
      })
      expect(docWide).not.toBeNull()
      expect(docWide!.range).toEqual(lineRange(4, 22, 4, 28))
      expect([docWide!.mdBlockStartLine, docWide!.mdBlockEndLine]).toEqual([4, 4])
      expect(docWide!.visibleTextOccurrence).toBe(0)
      expect(
        resolveMarkdownVisibleSelectionToSourceRange(source, {
          selectedVisibleText: 'repeat',
          visibleTextOccurrence: docWide!.visibleTextOccurrence,
          mdBlockStartLine: docWide!.mdBlockStartLine,
          mdBlockEndLine: docWide!.mdBlockEndLine
        })?.range
      ).toEqual(lineRange(4, 22, 4, 28))

      // Narrowed sub-block miss returns null by default (never silently escaping with matchedExactScope: true).
      const distinctList = ['- alpha', '- beta'].join('\n')
      expect(
        resolveMarkdownVisibleSelectionToSourceRange(distinctList, {
          selectedVisibleText: 'alpha',
          visibleTextOccurrence: 0,
          mdBlockStartLine: 2,
          mdBlockEndLine: 2
        })
      ).toBeNull()
      const explicitFallback = resolveMarkdownVisibleSelectionToSourceRange(distinctList, {
        selectedVisibleText: 'alpha',
        visibleTextOccurrence: 0,
        mdBlockStartLine: 2,
        mdBlockEndLine: 2,
        allowDocumentFallback: true
      })
      expect(explicitFallback).not.toBeNull()
      expect(explicitFallback!.matchedExactScope).toBe(false)
      expect(explicitFallback!.range).toEqual(lineRange(1, 3, 1, 8))

      // Explicit block scope never silently drifts to an unrelated paragraph when occurrence is missing.
      expect(
        resolveMarkdownVisibleSelectionToSourceRange(source, {
          selectedVisibleText: 'repeat',
          visibleTextOccurrence: 2,
          mdBlockStartLine: 1,
          mdBlockEndLine: 2
        })
      ).toBeNull()
    })
  })

  describe('monotonic ProseMirror block alignment & synthetic trailing paragraph exclusion', () => {
    it('excludes synthetic trailing empty <p> without shifting real blocks and aligns callouts cleanly', () => {
      const source = [
        '---',
        'title: Doc',
        '---',
        '',
        '# Overview',
        '',
        '> [!NOTE]',
        '> Callout body text.',
        '',
        '```ts',
        'export const n = 1',
        '```'
      ].join('\n')

      const sourceBlocks = extractMarkdownSourceBlocks(source)
      expect(sourceBlocks.map((block) => block.kind)).toEqual(['heading', 'blockquote', 'code'])

      const pmBlocks: ProseMirrorBlockDescriptor[] = [
        { kind: 'heading', headingLevel: 1, visibleText: 'Overview' },
        { kind: 'blockquote', visibleText: '[!NOTE]\nCallout body text.' },
        { kind: 'codeBlock', visibleText: 'export const n = 1' },
        { kind: 'paragraph', visibleText: '', isSyntheticTrailingParagraph: true }
      ]

      const alignment = alignMarkdownBlocksWithProseMirror(sourceBlocks, pmBlocks)
      expect(alignment.sourceToPm).toEqual([0, 1, 2])
      expect(alignment.pmToSource).toEqual([0, 1, 2, null])

      // Even without the explicit flag, a trailing empty <p> cannot shift or align to real blocks.
      const implicitTrailing = alignMarkdownBlocksWithProseMirror(sourceBlocks, [
        ...pmBlocks.slice(0, 3),
        { kind: 'paragraph', visibleText: '   ' }
      ])
      expect(implicitTrailing.sourceToPm).toEqual([0, 1, 2])
      expect(implicitTrailing.pmToSource).toEqual([0, 1, 2, null])
    })

    it('preserves strict monotonic alignment on dirty documents with insertions, deletions, and in-place edits', () => {
      const source = [
        '# Title',
        '',
        'Paragraph A.',
        '',
        'Paragraph B.',
        '',
        'Paragraph C.',
        '',
        'Paragraph D.',
        '',
        '- Bullet one',
        '- Bullet two'
      ].join('\n')

      const sourceBlocks = extractMarkdownSourceBlocks(source)
      const dirtyPmBlocks: ProseMirrorBlockDescriptor[] = [
        { kind: 'heading', headingLevel: 1, visibleText: 'Title' },
        { kind: 'paragraph', visibleText: 'Inserted draft paragraph.' },
        { kind: 'paragraph', visibleText: 'Paragraph A.' },
        { kind: 'paragraph', visibleText: 'Paragraph C edited locally.' },
        { kind: 'paragraph', visibleText: 'Paragraph D.' },
        { kind: 'bulletList', visibleText: 'Bullet one\nBullet two' },
        { kind: 'paragraph', visibleText: '', isSyntheticTrailingParagraph: true }
      ]

      const alignment = alignMarkdownBlocksWithProseMirror(sourceBlocks, dirtyPmBlocks)
      expect(alignment.sourceToPm).toEqual([0, 2, null, null, 4, 5])
      expect(alignment.pmToSource).toEqual([0, null, 1, null, 4, 5, null])

      for (let idx = 1; idx < alignment.pairs.length; idx += 1) {
        expect(alignment.pairs[idx].sourceBlockIndex).toBeGreaterThan(
          alignment.pairs[idx - 1].sourceBlockIndex
        )
        expect(alignment.pairs[idx].pmBlockIndex).toBeGreaterThan(
          alignment.pairs[idx - 1].pmBlockIndex
        )
      }
    })

    it('aligns real Orca Rich Markdown Editor nodes (blockMath, inlineMath, image, rawMarkdownHtmlBlock, <details>) 1:1', () => {
      const source = [
        '# Rich Alignment',
        '$$\nE = mc^2\n$$',
        'Energy $a + b$ and ![diagram](img.png) in prose.',
        '![standalone](solo.png)',
        '<div class="custom-box">Raw HTML line</div>',
        '<details><p>Non-editable raw HTML block</p></details>',
        '<details class="orca-details" open>\n<summary>Toggle &amp; Title</summary>\n\nToggle **body** text.\n\n- Toggle item\n\n</details>',
        '> [!NOTE]\n> Callout body.'
      ].join('\n\n')

      const { sourceBlocks, pmBlocks, alignment } = alignWithRealRichEditor(source)
      expect(sourceBlocks.map((block) => block.kind)).toEqual([
        'heading',
        'math',
        'paragraph',
        'paragraph',
        'html',
        'html',
        'html',
        'blockquote'
      ])
      expect(pmBlocks[5].kind).toBe('rawMarkdownHtmlBlock')
      expect(pmBlocks[6].kind).toBe('details')
      expect(alignment.sourceToPm).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
      if (pmBlocks.length > sourceBlocks.length) {
        expect(alignment.pmToSource.at(-1)).toBeNull()
      }
    })

    it('preserves callouts, wildcard lists, and omitted-headingLevel headings in large-rewrite LIS fallback', () => {
      const sourceBlocks = extractMarkdownSourceBlocks(
        [
          'Start anchor.',
          ...Array.from({ length: 130 }, (_, i) => `Old block ${i}.`),
          '> [!WARNING]\n> Unique callout anchor.',
          ...Array.from({ length: 130 }, (_, i) => `Old middle ${i}.`),
          '## Unique Heading Anchor',
          '- Unique list item',
          ...Array.from({ length: 40 }, (_, i) => `Old tail ${i}.`),
          'End anchor.'
        ].join('\n\n')
      )

      const calloutIdx = sourceBlocks.findIndex((block) => block.calloutKind === 'warning')
      const headingIdx = sourceBlocks.findIndex((block) => block.kind === 'heading')
      const listIdx = sourceBlocks.findIndex((block) => block.kind === 'bullet-list')

      const pmBlocks: ProseMirrorBlockDescriptor[] = sourceBlocks.map((block, idx) => {
        if (idx === 0 || idx === sourceBlocks.length - 1) {
          return { kind: 'paragraph', visibleText: block.visibleText }
        }
        if (idx === calloutIdx) {
          return { kind: 'blockquote', visibleText: '[!WARNING]\nUnique callout anchor.' }
        }
        if (idx === headingIdx) {
          return { kind: 'heading', visibleText: 'Unique Heading Anchor' }
        }
        if (idx === listIdx) {
          return { kind: 'list', visibleText: 'Unique list item' }
        }
        return { kind: 'paragraph', visibleText: `Rewritten PM draft ${idx}.` }
      })

      const alignment = alignMarkdownBlocksWithProseMirror(sourceBlocks, pmBlocks)
      expect(alignment.sourceToPm[calloutIdx]).toBe(calloutIdx)
      expect(alignment.sourceToPm[headingIdx]).toBe(headingIdx)
      expect(alignment.sourceToPm[listIdx]).toBe(listIdx)
    })

    it('maps code lines starting with >, list-nested fences, lone interior CR, body [!KIND], ReDoS inputs, callout-body syntax-only, and ParsedMarkdownSourceDocument reuse', () => {
      const codeAndLists = [
        '```sh\n> redirected output\necho ok\n```',
        '- ```ts\n  const inList = 1\n  ```',
        '- Outer\n  - Inner\n\n    ```js\n    const nested = 2\n    ```',
        '> ```txt\n> > quoted gt\n> ```'
      ].join('\n\n')

      assertRoundTrip(codeAndLists, lineRange(2, 1, 2, 20), '> redirected output', 0, [1, 4])
      assertRoundTrip(codeAndLists, lineRange(7, 3, 7, 19), 'const inList = 1', 0, [6, 15])
      assertRoundTrip(codeAndLists, lineRange(14, 5, 14, 21), 'const nested = 2', 0, [6, 15])
      assertRoundTrip(codeAndLists, lineRange(18, 3, 18, 14), '> quoted gt', 0, [17, 19])

      // Lone interior CR must keep exact splitNormalizedLines line numbers (Spec §3.4).
      const loneCrSource = 'First \r line\n\nSecond paragraph\r'
      const loneCrBlocks = extractMarkdownSourceBlocks(loneCrSource)
      expect(loneCrBlocks.map((block) => [block.startLine, block.endLine])).toEqual([
        [1, 1],
        [3, 3]
      ])
      assertRoundTrip(loneCrSource, lineRange(3, 1, 3, 17), 'Second paragraph', 0, [3, 3])
      assertRoundTrip(loneCrSource, lineRange(1, 9, 1, 13), 'line', 0, [1, 1])

      // Callout body starting with literal `[!NOTE]` after a blank line must not be stripped,
      // and syntax-only selection on a callout body line classifies as 'syntax-only' (not 'callout-header').
      const calloutBody = ['> [!NOTE]', '>', '> [!NOTE] is a callout marker.', '> **bold**'].join(
        '\n'
      )
      const calloutBlocks = extractMarkdownSourceBlocks(calloutBody)
      expect(calloutBlocks[0].visibleText).toBe('[!NOTE] is a callout marker.\nbold')
      assertRoundTrip(
        calloutBody,
        lineRange(3, 3, 3, 31),
        '[!NOTE] is a callout marker.',
        0,
        [1, 4]
      )
      expect(projectSourceRangeToMarkdownAnchor(calloutBody, lineRange(4, 3, 4, 5))).toMatchObject({
        requiresBlockBorderFallback: true,
        fallbackReason: 'syntax-only'
      })

      // Multi-char named entity (&fjlig; -> "fj"), deeply quoted callout header, and unclosed HTML comments stay exact and linear.
      const entitySource = `${'a'.repeat(500)} &fjlig; end`
      assertRoundTrip(entitySource, lineRange(1, 502, 1, 513), 'fj end', 0, [1, 1])
      expect(extractMarkdownSourceBlocks(`<div>${'<!--'.repeat(500)}`)).toHaveLength(1)
      expect(extractMarkdownSourceBlocks(`${'> '.repeat(80)}plain`)).toHaveLength(1)

      // ParsedMarkdownSourceDocument reuse and cache return identical object & projections.
      const parsedA = parseMarkdownSourceDocument(calloutBody)
      const parsedB = parseMarkdownSourceDocument(calloutBody)
      expect(parsedB).toBe(parsedA)
      expect(projectSourceRangeToMarkdownAnchor(parsedA, lineRange(3, 3, 3, 31))).toEqual(
        projectSourceRangeToMarkdownAnchor(calloutBody, lineRange(3, 3, 3, 31))
      )
    })

    it('aligns real TipTap HTML/<details> containing decoded < and > and skips multi-line HTML comments before standalone images', () => {
      const encodedHtmlSource =
        '<div class="box">Render &lt;span&gt;text&lt;/span&gt; here</div>\n\n' +
        '<details class="orca-details" open>\n<summary>Check a &lt; b &gt; c</summary>\n\n' +
        'Body paragraph here.\n\n</details>'
      const commentBeforeImage =
        '<!--\nMulti-line\nHTML comment\n-->\n\n![standalone](solo.png)\n\nAfter image.'

      expect(alignWithRealRichEditor(encodedHtmlSource).alignment.sourceToPm).toEqual([0, 1])

      const { alignment: commentAlignment } = alignWithRealRichEditor(commentBeforeImage)
      expect(commentAlignment.sourceToPm).toEqual([1, 2])
      expect(commentAlignment.pmToSource.slice(0, 3)).toEqual([null, 0, 1])
    })

    it('handles tab-indented triple backticks, lone interior CR in code, consecutive multi-unit named entities, blank-line-leading callouts, and fallback nits', () => {
      // CommonMark §4.5: tab-indented triple backticks are an indented code block, not a fence.
      const tabIndentedCode = ['\t```ts', '\tconst x = 1', '\t```'].join('\n')
      assertRoundTrip(tabIndentedCode, lineRange(1, 2, 1, 7), '```ts', 0, [1, 3])
      assertRoundTrip(tabIndentedCode, lineRange(2, 2, 2, 13), 'const x = 1', 0, [1, 3])

      // Lone interior CR inside fenced code keeps exact per-line spans instead of whole-block atoms.
      const loneCrCode = '```txt\nfoo\rbar\nbaz\n```'
      assertRoundTrip(loneCrCode, lineRange(2, 5, 2, 8), 'bar', 0, [1, 4])
      assertRoundTrip(loneCrCode, lineRange(3, 1, 3, 4), 'baz', 0, [1, 4])

      // Consecutive multi-code-unit named entities (&fjlig; -> "fj", &Aopf; -> surrogate pair "𝔸") never split code points.
      const consecutiveEntities = 'Start &fjlig;&amp; mid &Aopf;&amp; end'
      const entityBlocks = extractMarkdownSourceBlocks(consecutiveEntities)
      expect(entityBlocks[0].visibleText).toBe('Start fj& mid 𝔸& end')
      assertRoundTrip(consecutiveEntities, lineRange(1, 7, 1, 14), 'fj', 0, [1, 1])
      assertRoundTrip(consecutiveEntities, lineRange(1, 14, 1, 19), '&', 0, [1, 1])
      assertRoundTrip(consecutiveEntities, lineRange(1, 24, 1, 30), '𝔸', 0, [1, 1])
      assertRoundTrip(consecutiveEntities, lineRange(1, 30, 1, 35), '&', 1, [1, 1])

      // Leading blank quote line before [!NOTE] still strips header and classifies header-line selections as callout-header.
      const blankLeadCallout = ['>', '> [!NOTE]', '> NOTE'].join('\n')
      expect(extractMarkdownSourceBlocks(blankLeadCallout)[0].visibleText).toBe('NOTE')
      assertRoundTrip(blankLeadCallout, lineRange(3, 3, 3, 7), 'NOTE', 0, [1, 3])
      expect(
        projectSourceRangeToMarkdownAnchor(blankLeadCallout, lineRange(2, 1, 2, 10))
      ).toMatchObject({
        requiresBlockBorderFallback: true,
        fallbackReason: 'callout-header'
      })

      // Selection starting on preceding blank line and ending on callout header still classifies as callout-header.
      const precededCallout = ['', '> [!NOTE]', '> Body text.'].join('\n')
      expect(
        projectSourceRangeToMarkdownAnchor(precededCallout, lineRange(1, 1, 2, 10))
      ).toMatchObject({
        requiresBlockBorderFallback: true,
        fallbackReason: 'callout-header'
      })

      // Out-of-bounds blockIndex obeys allowDocumentFallback consistently with missing line scopes.
      expect(
        resolveMarkdownVisibleSelectionToSourceRange(precededCallout, {
          selectedVisibleText: 'Body text.',
          blockIndex: 99
        })
      ).toBeNull()
      const oobFallback = resolveMarkdownVisibleSelectionToSourceRange(precededCallout, {
        selectedVisibleText: 'Body text.',
        blockIndex: 99,
        allowDocumentFallback: true
      })
      expect(oobFallback).not.toBeNull()
      expect(oobFallback!.matchedExactScope).toBe(false)
      expect(oobFallback!.range).toEqual(lineRange(3, 3, 3, 13))
    })
  })

  describe('special rendered blocks (KaTeX math, Mermaid fences, footnotes)', () => {
    it('preserves exact block line bounds and flags block-border fallback for display math, Mermaid, inline math, and footnotes', () => {
      const source = [
        '$$',
        '\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}',
        '$$',
        '',
        '```mermaid',
        'flowchart LR',
        '  A --> B',
        '```',
        '',
        'Energy $E = mc^2$ in prose[^1].',
        '',
        '[^1]: Einstein mass-energy equivalence.'
      ].join('\n')

      const blocks = extractMarkdownSourceBlocks(source)
      expect(
        blocks.map((block) => ({
          kind: block.kind,
          startLine: block.startLine,
          endLine: block.endLine,
          special: block.specialBlockKind,
          isSpecial: block.isSpecialRenderedBlock
        }))
      ).toEqual([
        { kind: 'math', startLine: 1, endLine: 3, special: 'math', isSpecial: true },
        { kind: 'code', startLine: 5, endLine: 8, special: 'mermaid', isSpecial: true },
        { kind: 'paragraph', startLine: 10, endLine: 10, special: null, isSpecial: false },
        {
          kind: 'footnote-definition',
          startLine: 12,
          endLine: 12,
          special: 'footnote',
          isSpecial: true
        }
      ])

      expect(projectSourceRangeToMarkdownAnchor(source, lineRange(2, 1, 2, 15))).toMatchObject({
        mdBlockStartLine: 1,
        mdBlockEndLine: 3,
        selectedVisibleText: null,
        visibleTextOccurrence: null,
        isSpecialRenderedBlock: true,
        specialBlockKind: 'math',
        requiresBlockBorderFallback: true,
        fallbackReason: 'math'
      })
      expect(projectSourceRangeToMarkdownAnchor(source, lineRange(6, 1, 7, 10))).toMatchObject({
        mdBlockStartLine: 5,
        mdBlockEndLine: 8,
        selectedVisibleText: null,
        visibleTextOccurrence: null,
        isSpecialRenderedBlock: true,
        specialBlockKind: 'mermaid',
        requiresBlockBorderFallback: true,
        fallbackReason: 'mermaid'
      })

      assertRoundTrip(source, lineRange(10, 1, 10, 7), 'Energy', 0, [10, 10])

      expect(projectSourceRangeToMarkdownAnchor(source, lineRange(10, 8, 10, 18))).toMatchObject({
        mdBlockStartLine: 10,
        mdBlockEndLine: 10,
        selectedVisibleText: null,
        isSpecialRenderedBlock: true,
        requiresBlockBorderFallback: true,
        fallbackReason: 'inline-math'
      })
      expect(projectSourceRangeToMarkdownAnchor(source, lineRange(12, 1, 12, 20))).toMatchObject({
        mdBlockStartLine: 12,
        mdBlockEndLine: 12,
        selectedVisibleText: null,
        isSpecialRenderedBlock: true,
        specialBlockKind: 'footnote',
        requiresBlockBorderFallback: true,
        fallbackReason: 'footnote'
      })
    })
  })

  describe('adversarial plugin composition and edge cases', () => {
    it('composes GitHub callout + CJK emphasis + [[doc|alias]] + nested list without stripping literal markers in lists', () => {
      const source = [
        '> [!IMPORTANT]',
        '> 请先阅读 [[design|设计文档]] 中的**「核心约束」**。',
        '>',
        '> - 第一条',
        '> - 第二条',
        '',
        '> [!NOTE]',
        '>',
        '> - [!TIP] literal list marker'
      ].join('\n')

      const blocks = extractMarkdownSourceBlocks(source)
      expect(blocks).toHaveLength(2)
      expect(blocks[0].calloutKind).toBe('important')
      expect(blocks[1].calloutKind).toBe('note')
      expect(blocks[1].visibleText).toBe('[!TIP] literal list marker')

      assertRoundTrip(source, lineRange(2, 8, 2, 23), '设计文档', 0, [1, 5])
      assertRoundTrip(source, lineRange(2, 28, 2, 34), '「核心约束」', 0, [1, 5])
      assertRoundTrip(source, lineRange(9, 5, 9, 31), '[!TIP] literal list marker', 0, [7, 9])
    })

    it('handles repeated [[doc]] links, inline code containing [[...]], indented code, task lists, and consecutive HTML entities', () => {
      const source = [
        'Compare `[[not-a-doc]]`, architecture, [[architecture]], and [[architecture]].',
        '',
        '    const indentA = 1',
        '    const indentB = 2',
        '',
        '- [x] Completed item',
        '- [ ] Pending item',
        '',
        'Tags &lt;&gt; &amp; &#x1F680; end.'
      ].join('\n')

      assertRoundTrip(source, lineRange(1, 26, 1, 38), 'architecture', 0, [1, 1])
      assertRoundTrip(source, lineRange(1, 40, 1, 56), 'architecture', 1, [1, 1])
      assertRoundTrip(source, lineRange(1, 62, 1, 78), 'architecture', 2, [1, 1])
      assertRoundTrip(source, lineRange(4, 5, 4, 22), 'const indentB = 2', 0, [3, 4])
      assertRoundTrip(source, lineRange(7, 7, 7, 19), 'Pending item', 0, [6, 7])
      assertRoundTrip(source, lineRange(9, 1, 9, 35), 'Tags <> & 🚀 end.', 0, [9, 9])
    })

    it('handles empty/comment-only documents and preserves strict monotonicity on large rewrites exceeding diff edit budget', () => {
      expect(extractMarkdownSourceBlocks('')).toEqual([])
      expect(extractMarkdownSourceBlocks('---\na: 1\n---\n\n<!-- only comment -->\n')).toEqual([])
      expect(projectSourceRangeToMarkdownAnchor('', lineRange(1, 1, 1, 2))).toBeNull()

      const sourceParagraphs = Array.from({ length: 300 }, (_, i) => `Source block ${i}.`)
      const sourceBlocks = extractMarkdownSourceBlocks(sourceParagraphs.join('\n\n'))

      const pmBlocks: ProseMirrorBlockDescriptor[] = [
        { kind: 'paragraph', visibleText: 'Source block 0.' }
      ]
      for (let i = 1; i < 299; i += 1) {
        pmBlocks.push({
          kind: 'paragraph',
          visibleText:
            i === 50 || i === 150 || i === 250 ? `Source block ${i}.` : `Rewritten draft ${i}.`
        })
      }
      pmBlocks.push({ kind: 'paragraph', visibleText: 'Source block 299.' })

      const alignment = alignMarkdownBlocksWithProseMirror(sourceBlocks, pmBlocks)
      expect(alignment.sourceToPm[0]).toBe(0)
      expect(alignment.sourceToPm[50]).toBe(50)
      expect(alignment.sourceToPm[150]).toBe(150)
      expect(alignment.sourceToPm[250]).toBe(250)
      expect(alignment.sourceToPm[299]).toBe(299)
      expect(alignment.sourceToPm[10]).toBeNull()
      for (let idx = 1; idx < alignment.pairs.length; idx += 1) {
        expect(alignment.pairs[idx].sourceBlockIndex).toBeGreaterThan(
          alignment.pairs[idx - 1].sourceBlockIndex
        )
        expect(alignment.pairs[idx].pmBlockIndex).toBeGreaterThan(
          alignment.pairs[idx - 1].pmBlockIndex
        )
      }
    })
  })
})
