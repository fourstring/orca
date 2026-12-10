import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  computeConservativeLineDiffHunks,
  invertLineDiffHunks,
  mapLineRangeBetweenTexts,
  mapLineRangeThroughHunks,
  parseUnifiedZeroDiffHunks,
  reverseMapLineRangeBetweenTexts,
  reverseMapLineRangeThroughHunks,
  splitNormalizedLines
} from './git-hunk-line-mapper'
import type { InlineChatLineDiffHunk, InlineChatLineRange } from './inline-chat-types'

function rangeOf(
  startLine: number,
  endLine: number,
  startCol = 1,
  endCol = 5
): InlineChatLineRange {
  return { startLine, startCol, endLine, endCol }
}

function checkGitAvailable(): boolean {
  const result = spawnSync('git', ['--version'], { encoding: 'utf8' })
  return result.status === 0
}

const HAS_GIT = checkGitAvailable()

function runGitUnifiedZeroDiff(tempDir: string, oldText: string, newText: string): string {
  const oldFile = path.join(tempDir, 'old.txt')
  const newFile = path.join(tempDir, 'new.txt')
  writeFileSync(oldFile, oldText, 'utf8')
  writeFileSync(newFile, newText, 'utf8')
  const result = spawnSync(
    'git',
    [
      '-c',
      'core.quotePath=false',
      '-c',
      'core.autocrlf=false',
      'diff',
      '-U0',
      '--no-index',
      '--text',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      '--diff-algorithm=myers',
      '--no-indent-heuristic',
      '--ignore-cr-at-eol',
      '--',
      oldFile,
      newFile
    ],
    { encoding: 'utf8' }
  )
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`git diff --no-index failed (${result.status}): ${result.stderr}`)
  }
  return result.stdout
}

describe('splitNormalizedLines', () => {
  it('normalizes trailing EOF newlines and CRLF without splitting lone interior CR', () => {
    expect(splitNormalizedLines('')).toEqual([])
    expect(splitNormalizedLines('\n')).toEqual([''])
    expect(splitNormalizedLines('\r\n')).toEqual([''])
    expect(splitNormalizedLines('a')).toEqual(['a'])
    expect(splitNormalizedLines('a\n')).toEqual(['a'])
    expect(splitNormalizedLines('a\r\n')).toEqual(['a'])
    expect(splitNormalizedLines('a\r\nb\r\n')).toEqual(['a', 'b'])
    expect(splitNormalizedLines('a\n\n')).toEqual(['a', ''])
    expect(splitNormalizedLines('a\r\n\n')).toEqual(['a', ''])
    expect(splitNormalizedLines('a\r\r\n')).toEqual(['a\r'])
    expect(splitNormalizedLines('a\rb\nc\rd\n')).toEqual(['a\rb', 'c\rd'])
    expect(splitNormalizedLines('a\r')).toEqual(['a'])
  })
})

describe('parseUnifiedZeroDiffHunks', () => {
  it('returns empty hunks for empty diff output and binary-diff for binary diffs', () => {
    expect(parseUnifiedZeroDiffHunks('')).toEqual({ kind: 'text', hunks: [] })
    expect(
      parseUnifiedZeroDiffHunks(
        [
          'diff --git a/image.png b/image.png',
          'index 1111111..2222222 100644',
          'Binary files a/image.png and b/image.png differ',
          ''
        ].join('\n')
      )
    ).toEqual({ kind: 'binary-diff' })
    expect(
      parseUnifiedZeroDiffHunks(
        ['diff --git a/blob.bin b/blob.bin', 'GIT binary patch', 'literal 4', ''].join('\n')
      )
    ).toEqual({ kind: 'binary-diff' })
  })

  it('does not confuse literal diff-like content lines inside a hunk for headers or binary markers', () => {
    const diff = [
      'diff --git a/notes.txt b/notes.txt',
      '--- a/notes.txt',
      '+++ b/notes.txt',
      '@@ -1,0 +2,2 @@',
      '+Binary files a/x and b/x differ',
      '+@@ -99,1 +99,1 @@',
      ''
    ].join('\n')
    expect(parseUnifiedZeroDiffHunks(diff)).toEqual({
      kind: 'text',
      hunks: [{ oldStart: 1, oldCount: 0, newStart: 2, newCount: 2 }]
    })
  })

  it('normalizes EOF no-trailing-newline append, remove, and newline-only hunks without miscounting marker lines', () => {
    const appendAfterNoNewline = [
      'diff --git a/f.ts b/f.ts',
      '--- a/f.ts',
      '+++ b/f.ts',
      '@@ -2,1 +2,4 @@',
      '-lastLine',
      '\\ No newline at end of file',
      '+lastLine\r',
      '+added1\r',
      '+added2\r',
      '+added3\r',
      ''
    ].join('\n')
    expect(parseUnifiedZeroDiffHunks(appendAfterNoNewline)).toEqual({
      kind: 'text',
      hunks: [{ oldStart: 2, oldCount: 0, newStart: 3, newCount: 3 }]
    })

    const removeToNoNewline = [
      'diff --git a/f.ts b/f.ts',
      '--- a/f.ts',
      '+++ b/f.ts',
      '@@ -2,3 +2 @@',
      '-lastLine',
      '-gone1',
      '-gone2',
      '+lastLine',
      '\\ No newline at end of file',
      ''
    ].join('\n')
    expect(parseUnifiedZeroDiffHunks(removeToNoNewline)).toEqual({
      kind: 'text',
      hunks: [{ oldStart: 3, oldCount: 2, newStart: 2, newCount: 0 }]
    })

    const newlineOnlyAdded = [
      'diff --git a/f.ts b/f.ts',
      '--- a/f.ts',
      '+++ b/f.ts',
      '@@ -5 +5 @@',
      '-same',
      '\\ No newline at end of file',
      '+same',
      ''
    ].join('\n')
    expect(parseUnifiedZeroDiffHunks(newlineOnlyAdded)).toEqual({ kind: 'text', hunks: [] })

    const modifiedLastLine = [
      'diff --git a/f.ts b/f.ts',
      '--- a/f.ts',
      '+++ b/f.ts',
      '@@ -5 +5 @@',
      '-oldText',
      '\\ No newline at end of file',
      '+newText',
      ''
    ].join('\n')
    expect(parseUnifiedZeroDiffHunks(modifiedLastLine)).toEqual({
      kind: 'text',
      hunks: [{ oldStart: 5, oldCount: 1, newStart: 5, newCount: 1 }]
    })

    const bothNoNewlineDifferentCr = [
      'diff --git a/f.ts b/f.ts',
      '--- a/f.ts',
      '+++ b/f.ts',
      '@@ -1 +1 @@',
      '-a\r',
      '\\ No newline at end of file',
      '+a',
      '\\ No newline at end of file',
      ''
    ].join('\n')
    expect(parseUnifiedZeroDiffHunks(bothNoNewlineDifferentCr)).toEqual({
      kind: 'text',
      hunks: [{ oldStart: 1, oldCount: 1, newStart: 1, newCount: 1 }]
    })
  })
})

describe('mapLineRangeThroughHunks and reverseMapLineRangeThroughHunks', () => {
  it('handles pure insertion boundaries at oldStart = 0, S - 1, S, and E', () => {
    const startOfFileInsert: InlineChatLineDiffHunk[] = [
      { oldStart: 0, oldCount: 0, newStart: 1, newCount: 3 }
    ]
    expect(mapLineRangeThroughHunks(rangeOf(1, 2, 2, 9), startOfFileInsert)).toEqual({
      kind: 'anchored',
      range: rangeOf(4, 5, 2, 9)
    })

    const insertAtSMinus1: InlineChatLineDiffHunk[] = [
      { oldStart: 4, oldCount: 0, newStart: 5, newCount: 2 }
    ]
    expect(mapLineRangeThroughHunks(rangeOf(5, 7, 3, 8), insertAtSMinus1)).toEqual({
      kind: 'anchored',
      range: rangeOf(7, 9, 3, 8)
    })

    const insertAtS: InlineChatLineDiffHunk[] = [
      { oldStart: 5, oldCount: 0, newStart: 6, newCount: 2 }
    ]
    expect(mapLineRangeThroughHunks(rangeOf(5, 7), insertAtS)).toEqual({ kind: 'unanchored' })
    expect(mapLineRangeThroughHunks(rangeOf(5, 5, 2, 6), insertAtS)).toEqual({
      kind: 'anchored',
      range: rangeOf(5, 5, 2, 6)
    })

    const insertAtE: InlineChatLineDiffHunk[] = [
      { oldStart: 7, oldCount: 0, newStart: 8, newCount: 4 }
    ]
    expect(mapLineRangeThroughHunks(rangeOf(5, 7, 1, 10), insertAtE)).toEqual({
      kind: 'anchored',
      range: rangeOf(5, 7, 1, 10)
    })
  })

  it('handles modification/deletion overlaps and cumulative multi-hunk offsets', () => {
    const hunks: InlineChatLineDiffHunk[] = [
      { oldStart: 1, oldCount: 2, newStart: 0, newCount: 0 },
      { oldStart: 4, oldCount: 0, newStart: 3, newCount: 5 },
      { oldStart: 6, oldCount: 1, newStart: 9, newCount: 2 },
      { oldStart: 15, oldCount: 3, newStart: 19, newCount: 1 }
    ]
    // Net offset before line 8: -2 + 5 + 1 = +4
    expect(mapLineRangeThroughHunks(rangeOf(8, 12, 4, 15), hunks)).toEqual({
      kind: 'anchored',
      range: rangeOf(12, 16, 4, 15)
    })
    expect(mapLineRangeThroughHunks(rangeOf(6, 8), hunks)).toEqual({ kind: 'unanchored' })
    expect(mapLineRangeThroughHunks(rangeOf(12, 15), hunks)).toEqual({ kind: 'unanchored' })
    expect(mapLineRangeThroughHunks(rangeOf(14, 18), hunks)).toEqual({ kind: 'unanchored' })
    expect(mapLineRangeThroughHunks(rangeOf(16, 16), hunks)).toEqual({ kind: 'unanchored' })
    expect(mapLineRangeThroughHunks(rangeOf(0, 1), hunks)).toEqual({ kind: 'unanchored' })
    expect(mapLineRangeThroughHunks(rangeOf(5, 3), hunks)).toEqual({ kind: 'unanchored' })
  })

  it('satisfies exact forward/reverse bijection for new-to-old classification', () => {
    const hunks: InlineChatLineDiffHunk[] = [
      { oldStart: 0, oldCount: 0, newStart: 1, newCount: 2 },
      { oldStart: 3, oldCount: 1, newStart: 4, newCount: 0 },
      { oldStart: 6, oldCount: 2, newStart: 7, newCount: 3 }
    ]
    expect(invertLineDiffHunks(hunks)).toEqual([
      { oldStart: 1, oldCount: 2, newStart: 0, newCount: 0 },
      { oldStart: 4, oldCount: 0, newStart: 3, newCount: 1 },
      { oldStart: 7, oldCount: 3, newStart: 6, newCount: 2 }
    ])

    // Selecting across deleted old line 3 (new lines 4..5) must not map back to HEAD.
    expect(reverseMapLineRangeThroughHunks(rangeOf(4, 5), hunks)).toEqual({ kind: 'unanchored' })
    expect(reverseMapLineRangeThroughHunks(rangeOf(4, 4, 2, 7), hunks)).toEqual({
      kind: 'anchored',
      range: rangeOf(2, 2, 2, 7)
    })
    expect(reverseMapLineRangeThroughHunks(rangeOf(5, 5, 2, 7), hunks)).toEqual({
      kind: 'anchored',
      range: rangeOf(4, 4, 2, 7)
    })
    expect(reverseMapLineRangeThroughHunks(rangeOf(1, 2), hunks)).toEqual({ kind: 'unanchored' })
    expect(reverseMapLineRangeThroughHunks(rangeOf(10, 11), hunks)).toEqual({
      kind: 'anchored',
      range: rangeOf(8, 9)
    })

    // Exhaustive bijection check over lines 1..12
    for (let s = 1; s <= 12; s += 1) {
      for (let e = s; e <= 12; e += 1) {
        const forward = mapLineRangeThroughHunks(rangeOf(s, e, 2, 9), hunks)
        if (forward.kind === 'anchored') {
          expect(reverseMapLineRangeThroughHunks(forward.range, hunks)).toEqual({
            kind: 'anchored',
            range: rangeOf(s, e, 2, 9)
          })
        }
      }
    }
  })

  it('maps unmodified working-tree selections back to HEAD and rejects new/edited lines', () => {
    const head = 'a\nb\nc\nd\n'
    const working = 'added\na\nb\nc-mod\nd\n'
    expect(reverseMapLineRangeBetweenTexts(head, working, rangeOf(1, 1))).toEqual({
      kind: 'unanchored'
    })
    expect(reverseMapLineRangeBetweenTexts(head, working, rangeOf(2, 3, 1, 2))).toEqual({
      kind: 'anchored',
      range: rangeOf(1, 2, 1, 2)
    })
    expect(reverseMapLineRangeBetweenTexts(head, working, rangeOf(4, 4))).toEqual({
      kind: 'unanchored'
    })
    expect(reverseMapLineRangeBetweenTexts(head, working, rangeOf(5, 5))).toEqual({
      kind: 'anchored',
      range: rangeOf(4, 4)
    })
    expect(reverseMapLineRangeBetweenTexts(head, working, rangeOf(6, 6))).toEqual({
      kind: 'unanchored'
    })
  })
})

describe('computeConservativeLineDiffHunks', () => {
  it('conservatively unanchors ambiguous duplicate/swapped lines while anchoring unambiguous context', () => {
    const dupOld = 'a\nx\nx\nb\n'
    const dupNew = 'a\nx\nx\nx\nb\n'
    expect(mapLineRangeBetweenTexts(dupOld, dupNew, rangeOf(1, 1))).toEqual({
      kind: 'anchored',
      range: rangeOf(1, 1)
    })
    expect(mapLineRangeBetweenTexts(dupOld, dupNew, rangeOf(2, 2))).toEqual({ kind: 'unanchored' })
    expect(mapLineRangeBetweenTexts(dupOld, dupNew, rangeOf(3, 3))).toEqual({ kind: 'unanchored' })
    expect(mapLineRangeBetweenTexts(dupOld, dupNew, rangeOf(4, 4))).toEqual({
      kind: 'anchored',
      range: rangeOf(5, 5)
    })

    const swapOld = 'header\nalpha\nbeta\nfooter\n'
    const swapNew = 'header\nbeta\nalpha\nfooter\n'
    expect(mapLineRangeBetweenTexts(swapOld, swapNew, rangeOf(1, 1))).toEqual({
      kind: 'anchored',
      range: rangeOf(1, 1)
    })
    expect(mapLineRangeBetweenTexts(swapOld, swapNew, rangeOf(2, 2))).toEqual({
      kind: 'unanchored'
    })
    expect(mapLineRangeBetweenTexts(swapOld, swapNew, rangeOf(3, 3))).toEqual({
      kind: 'unanchored'
    })
    expect(mapLineRangeBetweenTexts(swapOld, swapNew, rangeOf(4, 4))).toEqual({
      kind: 'anchored',
      range: rangeOf(4, 4)
    })
  })

  it('degrades conservatively to a whole-file hunk when shared-line edit distance exceeds the exact budget', () => {
    const oldLines: string[] = []
    const newLines: string[] = []
    for (let i = 0; i < 160; i += 1) {
      oldLines.push(`a_${i}`, `b_${i}`)
      newLines.push(`b_${i}`, `a_${i}`)
    }
    const hunks = computeConservativeLineDiffHunks(
      `${oldLines.join('\n')}\n`,
      `${newLines.join('\n')}\n`
    )
    expect(hunks).toEqual([
      { oldStart: 1, oldCount: oldLines.length, newStart: 1, newCount: newLines.length }
    ])
  })
})

type DifferentialCorpusEntry = {
  name: string
  oldText: string
  newText: string
  expectedAnchoredSample?: { oldRange: InlineChatLineRange; newRange: InlineChatLineRange }
}

function buildDifferentialCorpus(): DifferentialCorpusEntry[] {
  const repeatedFunctionsOld: string[] = []
  const repeatedFunctionsNew: string[] = []
  for (let i = 0; i < 12; i += 1) {
    repeatedFunctionsOld.push(`export function fn${i}() {`, `  return ${i}`, '}', '')
    repeatedFunctionsNew.push(`export function fn${i}() {`, `  return ${i}`, '}', '')
  }
  repeatedFunctionsOld.push('const target = 1')
  repeatedFunctionsNew.push('const target = 2')

  const xdlIslandOld: string[] = []
  const xdlIslandNew: string[] = []
  for (let i = 0; i < 15; i += 1) {
    xdlIslandOld.push(`unique_${i}`, '}')
    xdlIslandNew.push(`unique_${i}`, '}')
  }
  xdlIslandOld.push(
    'startMarker',
    'o1',
    'o2',
    'o3',
    'o4',
    'o5',
    '}',
    'o6',
    'o7',
    'o8',
    'o9',
    'o10',
    'endMarker'
  )
  xdlIslandNew.push(
    'startMarker',
    'n1',
    'n2',
    'n3',
    'n4',
    'n5',
    '}',
    'n6',
    'n7',
    'n8',
    'n9',
    'n10',
    'endMarker'
  )

  const xdlDeleteIslandOld = [...xdlIslandOld]
  const xdlDeleteIslandNew = [...xdlIslandOld.slice(0, 31), '}', 'endMarker']

  const xdlTieBreakOld = [...xdlIslandOld.slice(0, -1), 'repeatAnchor', 'endMarker']
  const xdlTieBreakNew = [
    ...xdlIslandNew.slice(0, 31),
    'repeatAnchor',
    ...xdlIslandNew.slice(31, -1),
    'repeatAnchor',
    'endMarker'
  ]

  const entries: DifferentialCorpusEntry[] = [
    {
      name: 'repeated duplicate insertions before/inside/after run',
      oldText: 'head\nx\nx\nmid\ny\ny\ntail\n',
      newText: 'intro\nhead\nx\nx\nx\nmid\ny\ntail\n',
      expectedAnchoredSample: { oldRange: rangeOf(4, 4), newRange: rangeOf(6, 6) }
    },
    {
      name: 'moved multi-line functions with untouched preamble and footer',
      oldText: [
        'import { a } from "a"',
        '',
        'function first() {',
        '  return 1',
        '}',
        '',
        'function second() {',
        '  return 2',
        '}',
        '',
        'export const done = true',
        ''
      ].join('\n'),
      newText: [
        'import { a } from "a"',
        '',
        'function second() {',
        '  return 2',
        '}',
        '',
        'function first() {',
        '  return 1',
        '}',
        '',
        'export const done = true',
        ''
      ].join('\n'),
      expectedAnchoredSample: { oldRange: rangeOf(11, 11), newRange: rangeOf(11, 11) }
    },
    {
      name: 'blank-line-heavy Markdown with edited middle section',
      oldText: [
        '# Title',
        '',
        'Intro paragraph.',
        '',
        '## Section A',
        '',
        'Old sentence one.',
        '',
        'Old sentence two.',
        '',
        '## Section B',
        '',
        'Stable closing note.',
        ''
      ].join('\n'),
      newText: [
        '# Title',
        '',
        'Intro paragraph.',
        '',
        'Added lead.',
        '',
        '## Section A',
        '',
        'Rewritten sentence.',
        '',
        '## Section B',
        '',
        'Stable closing note.',
        ''
      ].join('\n'),
      expectedAnchoredSample: { oldRange: rangeOf(11, 13), newRange: rangeOf(11, 13) }
    },
    {
      name: 'function ending with high-frequency closing brace before an edited line',
      oldText: `${repeatedFunctionsOld.join('\n')}\n`,
      newText: `${repeatedFunctionsNew.join('\n')}\n`,
      expectedAnchoredSample: { oldRange: rangeOf(45, 47), newRange: rangeOf(45, 47) }
    },
    {
      name: 'xdl_cleanup_records high-frequency island between 5-line edits',
      oldText: `${xdlIslandOld.join('\n')}\n`,
      newText: `${xdlIslandNew.join('\n')}\n`,
      expectedAnchoredSample: { oldRange: rangeOf(1, 30), newRange: rangeOf(1, 30) }
    },
    {
      name: 'xdl_cleanup_records high-frequency island between deletions',
      oldText: `${xdlDeleteIslandOld.join('\n')}\n`,
      newText: `${xdlDeleteIslandNew.join('\n')}\n`,
      expectedAnchoredSample: { oldRange: rangeOf(43, 43), newRange: rangeOf(33, 33) }
    },
    {
      name: 'xdl_cleanup_records adversarial tie-break interaction with repeated anchor',
      oldText: `${xdlTieBreakOld.join('\n')}\n`,
      newText: `${xdlTieBreakNew.join('\n')}\n`,
      expectedAnchoredSample: { oldRange: rangeOf(44, 44), newRange: rangeOf(45, 45) }
    },
    {
      name: 'CRLF vs LF with lone interior CR and EOF no-newline append',
      oldText: 'alpha\r\nbeta\rgamma\r\nomega',
      newText: 'prefix\nalpha\nbeta\rgamma\nomega\nappended\n',
      expectedAnchoredSample: { oldRange: rangeOf(2, 3), newRange: rangeOf(3, 4) }
    },
    {
      name: 'EOF no-newline trailing removal and lone CR at EOF',
      oldText: 'first\nsecond\r\nthird\nfourth\n',
      newText: 'first\nsecond',
      expectedAnchoredSample: { oldRange: rangeOf(1, 2), newRange: rangeOf(1, 2) }
    },
    {
      name: 'bare trailing CR at EOF without LF vs LF-terminated line',
      oldText: 'keep\nedge\r',
      newText: 'keep\ninserted\nedge\n',
      expectedAnchoredSample: { oldRange: rangeOf(1, 1), newRange: rangeOf(1, 1) }
    },
    {
      name: 'double CR before LF vs single CRLF',
      oldText: 'top\r\nweird\r\r\nbottom\r\n',
      newText: 'top\r\nweird\r\nbottom\r\n',
      expectedAnchoredSample: { oldRange: rangeOf(3, 3), newRange: rangeOf(3, 3) }
    },
    {
      name: 'identical files',
      oldText: 'same1\nsame2\n',
      newText: 'same1\nsame2\n',
      expectedAnchoredSample: { oldRange: rangeOf(1, 2), newRange: rangeOf(1, 2) }
    },
    {
      name: 'empty file to non-empty file',
      oldText: '',
      newText: 'line1\nline2\n'
    },
    {
      name: 'non-empty file to empty file',
      oldText: 'line1\nline2\n',
      newText: ''
    },
    {
      name: 'EOF trailing newline added without changing content',
      oldText: 'first\nlast',
      newText: 'first\nlast\n',
      expectedAnchoredSample: { oldRange: rangeOf(2, 2), newRange: rangeOf(2, 2) }
    }
  ]

  let seed = 20261211
  const nextRand = (): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return seed / 0x80000000
  }
  const alphabet = ['', 'a', 'b', 'c', 'd', 'e']
  for (let index = 0; index < 60; index += 1) {
    const oldLen = 2 + Math.floor(nextRand() * 14)
    const newLen = 2 + Math.floor(nextRand() * 14)
    const oldArr = Array.from(
      { length: oldLen },
      () => alphabet[Math.floor(nextRand() * alphabet.length)]
    )
    const newArr = Array.from(
      { length: newLen },
      () => alphabet[Math.floor(nextRand() * alphabet.length)]
    )
    const oldTrailing = index % 5 === 0 ? '' : index % 3 === 0 ? '\r\n' : '\n'
    const newTrailing = index % 7 === 0 ? '' : index % 2 === 0 ? '\r\n' : '\n'
    const oldSep = index % 3 === 0 ? '\r\n' : '\n'
    const newSep = index % 2 === 0 ? '\r\n' : '\n'
    entries.push({
      name: `seeded-ambiguous-${index}`,
      oldText: `${oldArr.join(oldSep)}${oldTrailing}`,
      newText: `${newArr.join(newSep)}${newTrailing}`
    })
  }
  return entries
}

describe.skipIf(!HAS_GIT)('real git diff -U0 differential one-way soundness', () => {
  it('matches real git Myers on every JS-anchored range across all corpus pairs and ranges', () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'orca-git-hunk-mapper-'))
    try {
      const corpus = buildDifferentialCorpus()
      let totalRangesChecked = 0
      let totalJsAnchored = 0

      for (const entry of corpus) {
        const oldLines = splitNormalizedLines(entry.oldText)
        const jsHunks = computeConservativeLineDiffHunks(entry.oldText, entry.newText)
        const gitDiff = runGitUnifiedZeroDiff(tempDir, entry.oldText, entry.newText)
        const parsedGit = parseUnifiedZeroDiffHunks(gitDiff)
        expect(parsedGit.kind, entry.name).toBe('text')
        if (parsedGit.kind !== 'text') {
          continue
        }

        if (entry.expectedAnchoredSample) {
          const sampleResult = mapLineRangeBetweenTexts(
            entry.oldText,
            entry.newText,
            entry.expectedAnchoredSample.oldRange
          )
          expect(sampleResult, `non-trivial anchor for ${entry.name}`).toEqual({
            kind: 'anchored',
            range: entry.expectedAnchoredSample.newRange
          })
        }

        for (let startLine = 1; startLine <= oldLines.length; startLine += 1) {
          for (let endLine = startLine; endLine <= oldLines.length; endLine += 1) {
            totalRangesChecked += 1
            const query = rangeOf(startLine, endLine, 2, 7)
            const jsResult = mapLineRangeThroughHunks(query, jsHunks)
            if (jsResult.kind !== 'anchored') {
              continue
            }
            totalJsAnchored += 1
            const gitResult = mapLineRangeThroughHunks(query, parsedGit.hunks)
            expect(
              gitResult,
              `soundness violation in ${entry.name} for [${startLine}..${endLine}]`
            ).toEqual(jsResult)
          }
        }
      }

      expect(corpus.length).toBe(75)
      expect(totalRangesChecked).toBeGreaterThan(5000)
      expect(totalJsAnchored).toBeGreaterThan(2000)
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})
