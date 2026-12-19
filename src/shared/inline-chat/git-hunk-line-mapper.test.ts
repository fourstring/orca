import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  computeConservativeLineDiffHunks,
  GIT_UNIFIED_ZERO_DIFF_ARGS,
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

const HAS_GIT = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0

function runGitUnifiedZeroDiff(tempDir: string, oldText: string, newText: string): string {
  const oldFile = path.join(tempDir, 'old.txt')
  const newFile = path.join(tempDir, 'new.txt')
  writeFileSync(oldFile, oldText, 'utf8')
  writeFileSync(newFile, newText, 'utf8')
  const result = spawnSync(
    'git',
    [
      '-c',
      'core.autocrlf=false',
      ...GIT_UNIFIED_ZERO_DIFF_ARGS,
      '--no-index',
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
  })

  it('handles both-sides-no-newline append/remove and preserves literal bare CR on no-newline lines', () => {
    const bothNoNewlineAppend = [
      '@@ -2 +2,2 @@',
      '-line2',
      '\\ No newline at end of file',
      '+line2\r',
      '+line3',
      '\\ No newline at end of file',
      ''
    ].join('\n')
    expect(parseUnifiedZeroDiffHunks(bothNoNewlineAppend)).toEqual({
      kind: 'text',
      hunks: [{ oldStart: 2, oldCount: 0, newStart: 3, newCount: 1 }]
    })

    const bothNoNewlineRemove = [
      '@@ -2,2 +2 @@',
      '-line2\r',
      '-line3',
      '\\ No newline at end of file',
      '+line2',
      '\\ No newline at end of file',
      ''
    ].join('\n')
    expect(parseUnifiedZeroDiffHunks(bothNoNewlineRemove)).toEqual({
      kind: 'text',
      hunks: [{ oldStart: 3, oldCount: 1, newStart: 2, newCount: 0 }]
    })

    const bareCrNoNewlineVsLf = [
      '@@ -1 +1 @@',
      '-a\r',
      '\\ No newline at end of file',
      '+a',
      ''
    ].join('\n')
    expect(parseUnifiedZeroDiffHunks(bareCrNoNewlineVsLf)).toEqual({
      kind: 'text',
      hunks: [{ oldStart: 1, oldCount: 1, newStart: 1, newCount: 1 }]
    })

    const doubleCrCrlfVsSingleCrNoNewline = [
      '@@ -1 +1 @@',
      '-a\r\r',
      '+a\r',
      '\\ No newline at end of file',
      ''
    ].join('\n')
    expect(parseUnifiedZeroDiffHunks(doubleCrCrlfVsSingleCrNoNewline)).toEqual({
      kind: 'text',
      hunks: []
    })
  })
})

describe('mapLineRangeThroughHunks and reverseMapLineRangeThroughHunks', () => {
  it('handles pure insertion boundaries at oldStart = 0, S - 1, S, and E', () => {
    expect(
      mapLineRangeThroughHunks(rangeOf(1, 2, 2, 9), [
        { oldStart: 0, oldCount: 0, newStart: 1, newCount: 3 }
      ])
    ).toEqual({ kind: 'anchored', range: rangeOf(4, 5, 2, 9) })

    expect(
      mapLineRangeThroughHunks(rangeOf(5, 7, 3, 8), [
        { oldStart: 4, oldCount: 0, newStart: 5, newCount: 2 }
      ])
    ).toEqual({ kind: 'anchored', range: rangeOf(7, 9, 3, 8) })

    const insertAtS: InlineChatLineDiffHunk[] = [
      { oldStart: 5, oldCount: 0, newStart: 6, newCount: 2 }
    ]
    expect(mapLineRangeThroughHunks(rangeOf(5, 7), insertAtS)).toEqual({ kind: 'unanchored' })
    expect(mapLineRangeThroughHunks(rangeOf(5, 5, 2, 6), insertAtS)).toEqual({
      kind: 'anchored',
      range: rangeOf(5, 5, 2, 6)
    })

    expect(
      mapLineRangeThroughHunks(rangeOf(5, 7, 1, 10), [
        { oldStart: 7, oldCount: 0, newStart: 8, newCount: 4 }
      ])
    ).toEqual({ kind: 'anchored', range: rangeOf(5, 7, 1, 10) })
  })

  it('handles modification/deletion overlaps, cumulative offsets, and malformed hunks pushing mapped start < 1', () => {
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

    const overlappingMalformedDeletions: InlineChatLineDiffHunk[] = [
      { oldStart: 1, oldCount: 2, newStart: 0, newCount: 0 },
      { oldStart: 1, oldCount: 2, newStart: 0, newCount: 0 }
    ]
    expect(mapLineRangeThroughHunks(rangeOf(4, 5), overlappingMalformedDeletions)).toEqual({
      kind: 'unanchored'
    })
    expect(mapLineRangeThroughHunks(rangeOf(3, 4), overlappingMalformedDeletions)).toEqual({
      kind: 'unanchored'
    })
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
    expect(mapLineRangeBetweenTexts('a\nx\nx\nb\n', 'a\nx\nx\nx\nb\n', rangeOf(1, 1))).toEqual({
      kind: 'anchored',
      range: rangeOf(1, 1)
    })
    expect(mapLineRangeBetweenTexts('a\nx\nx\nb\n', 'a\nx\nx\nx\nb\n', rangeOf(2, 2))).toEqual({
      kind: 'unanchored'
    })
    expect(mapLineRangeBetweenTexts('a\nx\nx\nb\n', 'a\nx\nx\nx\nb\n', rangeOf(3, 3))).toEqual({
      kind: 'unanchored'
    })
    expect(mapLineRangeBetweenTexts('a\nx\nx\nb\n', 'a\nx\nx\nx\nb\n', rangeOf(4, 4))).toEqual({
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

  it('preserves untouched prefix/suffix anchors on large edits, copy-pastes, over-budget cores, and timeouts', () => {
    const tenKOld = Array.from({ length: 10_000 }, (_, i) => `line_${i}`)
    const tenKNew = tenKOld.slice()
    tenKNew[5000] = 'line_5000_edited'
    const tenKHunks = computeConservativeLineDiffHunks(
      `${tenKOld.join('\n')}\n`,
      `${tenKNew.join('\n')}\n`
    )
    expect(tenKHunks).toEqual([{ oldStart: 5001, oldCount: 1, newStart: 5001, newCount: 1 }])

    const fiveKOld = Array.from({ length: 5000 }, (_, i) => `code_${i}`)
    const fiveKNew = [
      ...fiveKOld.slice(0, 4500),
      ...fiveKOld.slice(100, 400),
      ...fiveKOld.slice(4500)
    ]
    const pasteHunks = computeConservativeLineDiffHunks(
      `${fiveKOld.join('\n')}\n`,
      `${fiveKNew.join('\n')}\n`
    )
    expect(pasteHunks).toEqual([{ oldStart: 4500, oldCount: 0, newStart: 4501, newCount: 300 }])
    expect(mapLineRangeThroughHunks(rangeOf(1000, 1005), pasteHunks)).toEqual({
      kind: 'anchored',
      range: rangeOf(1000, 1005)
    })
    expect(mapLineRangeThroughHunks(rangeOf(4600, 4605), pasteHunks)).toEqual({
      kind: 'anchored',
      range: rangeOf(4900, 4905)
    })

    // Over-budget core (>250 shared-line edits) surrounded by untouched prefix/suffix
    const budgetOld = ['prefix_1', 'prefix_2']
    const budgetNew = ['prefix_1', 'prefix_2']
    for (let i = 0; i < 160; i += 1) {
      budgetOld.push(`a_${i}`, `b_${i}`)
      budgetNew.push(`b_${i}`, `a_${i}`)
    }
    budgetOld.push('suffix_1', 'suffix_2')
    budgetNew.push('suffix_1', 'suffix_2')
    const budgetHunks = computeConservativeLineDiffHunks(
      `${budgetOld.join('\n')}\n`,
      `${budgetNew.join('\n')}\n`
    )
    expect(budgetHunks).toEqual([{ oldStart: 3, oldCount: 320, newStart: 3, newCount: 320 }])

    // Immediate wall-clock timeout unanchors only the changed core, preserving untouched prefix/suffix
    const timeoutOld = 'keep_top\ncore_a\ncore_b\nkeep_bot\n'
    const timeoutNew = 'keep_top\ncore_b\ncore_a\nkeep_bot\n'
    const timeoutHunks = computeConservativeLineDiffHunks(timeoutOld, timeoutNew, { timeoutMs: 0 })
    expect(timeoutHunks).toEqual([{ oldStart: 2, oldCount: 2, newStart: 2, newCount: 2 }])

    // 20k blank-line run must back off linearly while preserving flanking unique anchors
    const blank20kOld = `top\n${'\n'.repeat(20_000)}bot\n`
    const blank20kNew = `top\n${'\n'.repeat(20_001)}bot\n`
    expect(computeConservativeLineDiffHunks(blank20kOld, blank20kNew, { timeoutMs: 50 })).toEqual([
      { oldStart: 2, oldCount: 20_000, newStart: 2, newCount: 20_001 }
    ])
    // Expired deadline during huge back-off falls back conservatively to unanchoring the whole file
    expect(computeConservativeLineDiffHunks(blank20kOld, blank20kNew, { timeoutMs: 0 })).toEqual([
      { oldStart: 1, oldCount: 20_002, newStart: 1, newCount: 20_003 }
    ])
  })
})

type DifferentialCorpusEntry = {
  name: string
  oldText: string
  newText: string
  expectedAnchoredSample?: { oldRange: InlineChatLineRange; newRange: InlineChatLineRange }
  expectedUnanchoredOldRange?: InlineChatLineRange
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

  // Counterexample A: dynamic mlim = xdl_bogosqrt(nrec) (= 16 for ~113 lines) discards X (count 23)
  // while keeping Y (count 6 < 16), so Git deletes+reinserts A1..A2 instead of anchoring them.
  const cxAOld: string[] = []
  const cxANew: string[] = []
  for (let i = 0; i < 20; i += 1) {
    cxAOld.push(`PX_${i}`, 'X')
    cxANew.push(`PX_${i}`, 'X')
  }
  for (let i = 0; i < 4; i += 1) {
    cxAOld.push(`PY_${i}`, 'Y')
    cxANew.push(`PY_${i}`, 'Y')
  }
  for (let i = 0; i < 40; i += 1) {
    cxAOld.push(`PAD_${i}`)
    cxANew.push(`PAD_${i}`)
  }
  cxAOld.push(
    'A1',
    'A2',
    ...Array.from({ length: 8 }, (_, i) => `z${i + 1}`),
    ...Array<string>(3).fill('X'),
    ...Array.from({ length: 8 }, (_, i) => `z${i + 9}`),
    'B',
    'z17',
    'Y',
    'Y'
  )
  cxANew.push('B', 'Y', 'Y', 'A1', 'A2', 'X', 'X', 'X')

  // Counterexample B: both X and Y exceed mlim (= 16), but Git discards only dense-zero X*6 and
  // keeps sparse-zero Y*5 (rdis=1), so Git marks A1..A5 unanchored.
  const cxBOld: string[] = []
  const cxBNew: string[] = []
  for (let i = 0; i < 25; i += 1) {
    cxBOld.push(`PX_${i}`, 'X')
    cxBNew.push(`PX_${i}`, 'X')
  }
  for (let i = 0; i < 25; i += 1) {
    cxBOld.push(`PY_${i}`, 'Y')
    cxBNew.push(`PY_${i}`, 'Y')
  }
  const aBlock = Array.from({ length: 5 }, (_, i) => `A${i + 1}`)
  const xSix = Array<string>(6).fill('X')
  const yFive = Array<string>(5).fill('Y')
  cxBOld.push(
    ...aBlock,
    ...Array.from({ length: 12 }, (_, i) => `za${i}`),
    ...xSix,
    ...Array.from({ length: 12 }, (_, i) => `zb${i}`),
    'B1',
    'B2',
    'zc0',
    ...yFive
  )
  cxBNew.push('B1', 'B2', ...yFive, ...aBlock, ...xSix)

  const entries: DifferentialCorpusEntry[] = [
    {
      name: 'counterexample-A dynamic bogosqrt mlim partial discard',
      oldText: `${cxAOld.join('\n')}\n`,
      newText: `${cxANew.join('\n')}\n`,
      expectedAnchoredSample: { oldRange: rangeOf(1, 88), newRange: rangeOf(1, 88) },
      expectedUnanchoredOldRange: rangeOf(89, 90)
    },
    {
      name: 'counterexample-B dense-zero vs sparse-zero partial discard',
      oldText: `${cxBOld.join('\n')}\n`,
      newText: `${cxBNew.join('\n')}\n`,
      expectedAnchoredSample: { oldRange: rangeOf(1, 99), newRange: rangeOf(1, 99) },
      expectedUnanchoredOldRange: rangeOf(101, 105)
    },
    {
      name: 'small file nrec=15 bogosqrt mlim=4 discard',
      oldText: 'U0\nDUP\nU1\nDUP\nU2\nDUP\nO1\nO2\nO3\nO4\nDUP\nO5\nO6\nO7\nO8\n',
      newText: 'U0\nDUP\nU1\nDUP\nU2\nDUP\nN1\nN2\nN3\nN4\nDUP\nN5\nN6\nN7\nN8\n',
      expectedAnchoredSample: { oldRange: rangeOf(1, 6), newRange: rangeOf(1, 6) },
      expectedUnanchoredOldRange: rangeOf(11, 11)
    },
    {
      name: 'xdl_change_compact suffix slide deletion',
      oldText: 'a\nx\nb\nc\nb\nd\n',
      newText: 'z\nx\nb\nd\n',
      expectedAnchoredSample: { oldRange: rangeOf(2, 2), newRange: rangeOf(2, 2) },
      expectedUnanchoredOldRange: rangeOf(5, 5)
    },
    {
      name: 'xdl_change_compact multi-step rotating suffix slide deletion',
      oldText: 'a\nx\nb\nc\nb\nc\nd\n',
      newText: 'z\nx\nb\nc\nd\n',
      expectedAnchoredSample: { oldRange: rangeOf(7, 7), newRange: rangeOf(5, 5) },
      expectedUnanchoredOldRange: rangeOf(6, 6)
    },
    {
      name: 'xdl_change_compact suffix slide insertion',
      oldText: 'a\nx\nb\nd\n',
      newText: 'z\nx\nb\nc\nb\nd\n',
      expectedAnchoredSample: { oldRange: rangeOf(4, 4), newRange: rangeOf(6, 6) }
    },
    {
      name: 'repeated duplicate insertions before/inside/after run',
      oldText: 'head\nx\nx\nmid\ny\ny\ntail\n',
      newText: 'intro\nhead\nx\nx\nx\nmid\ny\ntail\n',
      expectedAnchoredSample: { oldRange: rangeOf(4, 4), newRange: rangeOf(6, 6) }
    },
    {
      name: 'moved multi-line functions with untouched preamble and footer',
      oldText:
        'import { a } from "a"\n\nfunction first() {\n  return 1\n}\n\nfunction second() {\n  return 2\n}\n\nexport const done = true\n',
      newText:
        'import { a } from "a"\n\nfunction second() {\n  return 2\n}\n\nfunction first() {\n  return 1\n}\n\nexport const done = true\n',
      expectedAnchoredSample: { oldRange: rangeOf(11, 11), newRange: rangeOf(11, 11) }
    },
    {
      name: 'blank-line-heavy Markdown with edited middle section',
      oldText:
        '# Title\n\nIntro paragraph.\n\n## Section A\n\nOld sentence one.\n\nOld sentence two.\n\n## Section B\n\nStable closing note.\n',
      newText:
        '# Title\n\nIntro paragraph.\n\nAdded lead.\n\n## Section A\n\nRewritten sentence.\n\n## Section B\n\nStable closing note.\n',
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
      name: 'both sides no trailing newline append and remove',
      oldText: 'l1\nl2',
      newText: 'l1\nl2\nl3',
      expectedAnchoredSample: { oldRange: rangeOf(1, 2), newRange: rangeOf(1, 2) }
    },
    {
      name: 'EOF no-newline trailing removal',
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
      name: 'double CR CRLF vs single bare CR no-newline',
      oldText: 'top\r\nedge\r\r\n',
      newText: 'top\nedge\r',
      expectedAnchoredSample: { oldRange: rangeOf(1, 2), newRange: rangeOf(1, 2) }
    },
    {
      name: 'identical files, empty-to-nonempty, and nonempty-to-empty',
      oldText: 'same1\nsame2\n',
      newText: 'same1\nsame2\n',
      expectedAnchoredSample: { oldRange: rangeOf(1, 2), newRange: rangeOf(1, 2) }
    },
    { name: 'empty to non-empty', oldText: '', newText: 'line1\nline2\n' },
    { name: 'non-empty to empty', oldText: 'line1\nline2\n', newText: '' }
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
  it('matches real git Myers on every forward and reverse JS-anchored range across the corpus', () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'orca-git-hunk-mapper-'))
    try {
      const corpus = buildDifferentialCorpus()
      let totalJsForwardAnchored = 0
      let totalJsReverseAnchored = 0

      for (const entry of corpus) {
        const oldLines = splitNormalizedLines(entry.oldText)
        const newLines = splitNormalizedLines(entry.newText)
        const jsHunks = computeConservativeLineDiffHunks(entry.oldText, entry.newText)
        const gitDiff = runGitUnifiedZeroDiff(tempDir, entry.oldText, entry.newText)
        const parsedGit = parseUnifiedZeroDiffHunks(gitDiff)
        expect(parsedGit.kind, entry.name).toBe('text')
        if (parsedGit.kind !== 'text') {
          continue
        }

        if (entry.expectedAnchoredSample) {
          expect(
            mapLineRangeBetweenTexts(
              entry.oldText,
              entry.newText,
              entry.expectedAnchoredSample.oldRange
            ),
            `non-trivial anchor for ${entry.name}`
          ).toEqual({ kind: 'anchored', range: entry.expectedAnchoredSample.newRange })
        }
        if (entry.expectedUnanchoredOldRange) {
          expect(
            mapLineRangeBetweenTexts(
              entry.oldText,
              entry.newText,
              entry.expectedUnanchoredOldRange
            ),
            `conservative unanchor for ${entry.name}`
          ).toEqual({ kind: 'unanchored' })
        }

        for (let startLine = 1; startLine <= oldLines.length; startLine += 1) {
          for (let endLine = startLine; endLine <= oldLines.length; endLine += 1) {
            const query = rangeOf(startLine, endLine, 2, 7)
            const jsResult = mapLineRangeThroughHunks(query, jsHunks)
            if (jsResult.kind !== 'anchored') {
              continue
            }
            totalJsForwardAnchored += 1
            expect(
              mapLineRangeThroughHunks(query, parsedGit.hunks),
              `forward soundness violation in ${entry.name} for [${startLine}..${endLine}]`
            ).toEqual(jsResult)
          }
        }

        for (let startLine = 1; startLine <= newLines.length; startLine += 1) {
          for (let endLine = startLine; endLine <= newLines.length; endLine += 1) {
            const query = rangeOf(startLine, endLine, 2, 7)
            const jsReverse = reverseMapLineRangeThroughHunks(query, jsHunks)
            if (jsReverse.kind !== 'anchored') {
              continue
            }
            totalJsReverseAnchored += 1
            expect(
              reverseMapLineRangeThroughHunks(query, parsedGit.hunks),
              `reverse soundness violation in ${entry.name} for [${startLine}..${endLine}]`
            ).toEqual(jsReverse)
          }
        }
      }

      expect(totalJsForwardAnchored).toBeGreaterThan(0)
      expect(totalJsReverseAnchored).toBeGreaterThan(0)
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})
