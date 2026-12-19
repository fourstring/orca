import type * as Monaco from 'monaco-editor'
import { describe, expect, it } from 'vitest'
import {
  DiffHunkPositionMapper,
  mapModifiedPositionToOriginal,
  mapOriginalPositionToModified
} from './diff-hunk-position-mapper'

const SAMPLE_HUNKS: Monaco.editor.ILineChange[] = [
  // Hunk 1: Pure insertion of 2 lines (modified 3..4) after original line 2
  {
    originalStartLineNumber: 2,
    originalEndLineNumber: 0,
    modifiedStartLineNumber: 3,
    modifiedEndLineNumber: 4,
    charChanges: undefined
  },
  // Hunk 2: Inline char changes on original line 5 -> modified line 7
  // Original: `fn greet_old(user: &str, dead: i32) -> usize`
  // Modified: `fn greet_modern(user: &str) -> usize`
  //   cc1: `old` [10, 13) replaced by `modern` [10, 16) (+3 cols after col 13)
  //   cc2: `, dead: i32` [24, 35) deleted -> modified [27, 27)
  {
    originalStartLineNumber: 5,
    originalEndLineNumber: 5,
    modifiedStartLineNumber: 7,
    modifiedEndLineNumber: 7,
    charChanges: [
      {
        originalStartLineNumber: 5,
        originalStartColumn: 10,
        originalEndLineNumber: 5,
        originalEndColumn: 13,
        modifiedStartLineNumber: 7,
        modifiedStartColumn: 10,
        modifiedEndLineNumber: 7,
        modifiedEndColumn: 16
      },
      {
        originalStartLineNumber: 5,
        originalStartColumn: 24,
        originalEndLineNumber: 5,
        originalEndColumn: 35,
        modifiedStartLineNumber: 7,
        modifiedStartColumn: 27,
        modifiedEndLineNumber: 7,
        modifiedEndColumn: 27
      }
    ]
  },
  // Hunk 3: Pure deletion of original lines 9..11 (after modified line 10)
  {
    originalStartLineNumber: 9,
    originalEndLineNumber: 11,
    modifiedStartLineNumber: 10,
    modifiedEndLineNumber: 0,
    charChanges: undefined
  }
]

describe('DiffHunkPositionMapper', () => {
  it('maps positions before, between, and after insertion and deletion hunks', () => {
    // Before Hunk 1 (original lines 1..2 -> modified lines 1..2)
    expect(mapOriginalPositionToModified({ lineNumber: 1, column: 4 }, SAMPLE_HUNKS)).toEqual({
      lineNumber: 1,
      column: 4
    })
    expect(mapOriginalPositionToModified({ lineNumber: 2, column: 12 }, SAMPLE_HUNKS)).toEqual({
      lineNumber: 2,
      column: 12
    })

    // Between Hunk 1 (+2 lines) and Hunk 2: original line 4 -> modified line 6
    expect(mapOriginalPositionToModified({ lineNumber: 4, column: 8 }, SAMPLE_HUNKS)).toEqual({
      lineNumber: 6,
      column: 8
    })

    // Purely inserted lines (modified 3..4) have no original counterpart -> null
    expect(mapModifiedPositionToOriginal({ lineNumber: 3, column: 1 }, SAMPLE_HUNKS)).toBeNull()
    expect(mapModifiedPositionToOriginal({ lineNumber: 4, column: 9 }, SAMPLE_HUNKS)).toBeNull()

    // Purely deleted lines (original 9..11) have no workspace counterpart -> null
    expect(mapOriginalPositionToModified({ lineNumber: 9, column: 1 }, SAMPLE_HUNKS)).toBeNull()
    expect(mapOriginalPositionToModified({ lineNumber: 10, column: 5 }, SAMPLE_HUNKS)).toBeNull()
    expect(mapOriginalPositionToModified({ lineNumber: 11, column: 2 }, SAMPLE_HUNKS)).toBeNull()

    // After all hunks (+2 inserted, -3 deleted = net -1): original line 14 -> modified line 13
    expect(mapOriginalPositionToModified({ lineNumber: 14, column: 7 }, SAMPLE_HUNKS)).toEqual({
      lineNumber: 13,
      column: 7
    })
    expect(mapModifiedPositionToOriginal({ lineNumber: 13, column: 7 }, SAMPLE_HUNKS)).toEqual({
      lineNumber: 14,
      column: 7
    })
  })

  it('maps columns across inline char replacements and deletions within a modified hunk', () => {
    // Unchanged prefix `fn greet_` before cc1: col 4 -> line 7, col 4
    expect(mapOriginalPositionToModified({ lineNumber: 5, column: 4 }, SAMPLE_HUNKS)).toEqual({
      lineNumber: 7,
      column: 4
    })

    // Inside replaced span `old` [10, 13) -> `modern` [10, 16)
    expect(mapOriginalPositionToModified({ lineNumber: 5, column: 11 }, SAMPLE_HUNKS)).toEqual({
      lineNumber: 7,
      column: 11
    })

    // Unchanged gap `(user: &str` between cc1 (+3 cols) and cc2: `user` at col 14 -> col 17
    expect(mapOriginalPositionToModified({ lineNumber: 5, column: 14 }, SAMPLE_HUNKS)).toEqual({
      lineNumber: 7,
      column: 17
    })
    expect(mapModifiedPositionToOriginal({ lineNumber: 7, column: 17 }, SAMPLE_HUNKS)).toEqual({
      lineNumber: 5,
      column: 14
    })

    // Strictly inside deleted `, dead: i32` [24, 35) -> null
    expect(mapOriginalPositionToModified({ lineNumber: 5, column: 24 }, SAMPLE_HUNKS)).toBeNull()
    expect(mapOriginalPositionToModified({ lineNumber: 5, column: 28 }, SAMPLE_HUNKS)).toBeNull()

    // Unchanged suffix `) -> usize` after cc2 (+3 - 11 = -8 cols): `usize` at col 40 -> col 32
    expect(mapOriginalPositionToModified({ lineNumber: 5, column: 40 }, SAMPLE_HUNKS)).toEqual({
      lineNumber: 7,
      column: 32
    })
    expect(mapModifiedPositionToOriginal({ lineNumber: 7, column: 32 }, SAMPLE_HUNKS)).toEqual({
      lineNumber: 5,
      column: 40
    })
  })

  it('projects LSP 0-based ranges bidirectionally and returns null while diff is uncomputed', () => {
    const mapper = new DiffHunkPositionMapper({ getLineChanges: () => SAMPLE_HUNKS })

    // `user` token on original line 5 cols [14, 18) -> LSP line 6 chars [16, 20)
    expect(
      mapper.mapRangeToLsp({
        startLineNumber: 5,
        startColumn: 14,
        endLineNumber: 5,
        endColumn: 18
      })
    ).toEqual({
      start: { line: 6, character: 16 },
      end: { line: 6, character: 20 }
    })

    // Inverse LSP range on line 6 chars [16, 20) -> original line 5 cols [14, 18)
    expect(
      mapper.mapRangeFromLsp({
        start: { line: 6, character: 16 },
        end: { line: 6, character: 20 }
      })
    ).toEqual({
      startLineNumber: 5,
      startColumn: 14,
      endLineNumber: 5,
      endColumn: 18
    })

    // Deleted hunk range returns null
    expect(mapper.mapPositionToLsp({ lineNumber: 10, column: 3 })).toBeNull()

    // Uncomputed diff (`getLineChanges() === null`) on differing buffers returns null safely
    const pendingMapper = new DiffHunkPositionMapper({
      getLineChanges: () => null,
      areBuffersIdentical: () => false
    })
    expect(pendingMapper.mapPositionToLsp({ lineNumber: 1, column: 1 })).toBeNull()
  })

  it('adjusts columns across re-indented whitespace-ignored lines and rejects mismatched line text', () => {
    const origLines = ['  let count = old_val;', '  let keep = count + 1;']
    const modLines = ['      let count = modern_val;', '      let keep = count + 1;']
    // Under ignoreTrimWhitespace: true, line 1 has only old_val -> modern_val cc, and line 2 is omitted!
    const whitespaceIgnoredHunks: Monaco.editor.ILineChange[] = [
      {
        originalStartLineNumber: 1,
        originalEndLineNumber: 1,
        modifiedStartLineNumber: 1,
        modifiedEndLineNumber: 1,
        charChanges: [
          {
            originalStartLineNumber: 1,
            originalStartColumn: 15,
            originalEndLineNumber: 1,
            originalEndColumn: 22,
            modifiedStartLineNumber: 1,
            modifiedStartColumn: 19,
            modifiedEndLineNumber: 1,
            modifiedEndColumn: 29
          }
        ]
      }
    ]
    const mapper = new DiffHunkPositionMapper({
      getLineChanges: () => whitespaceIgnoredHunks,
      getOriginalLineContent: (line) => origLines[line - 1] ?? null,
      getModifiedLineContent: (line) => modLines[line - 1] ?? null
    })

    // Line 1 `count` at col 7 (`  let count`, 0-based char 6) shifts +4 indent -> col 11 (0-based char 10)
    expect(mapper.mapPositionToLsp({ lineNumber: 1, column: 7 })).toEqual({
      line: 0,
      character: 10
    })
    // Line 2 `keep` at col 7 (`  let keep`) shifts +4 indent -> col 11 (0-based char 10)
    expect(mapper.mapPositionToLsp({ lineNumber: 2, column: 7 })).toEqual({
      line: 1,
      character: 10
    })
    // Reverse projection maps modified line 2 char 10 (`keep`) back to original line 2 col 7
    expect(
      mapper.mapRangeFromLsp({
        start: { line: 1, character: 10 },
        end: { line: 1, character: 14 }
      })
    ).toEqual({ startLineNumber: 2, startColumn: 7, endLineNumber: 2, endColumn: 11 })

    // Stale/interior-diverged line without charChanges returns null rather than wrong token offset
    const staleMapper = new DiffHunkPositionMapper({
      getLineChanges: () => [],
      getOriginalLineContent: () => 'let a  =  count;',
      getModifiedLineContent: () => 'let a = count;'
    })
    expect(staleMapper.mapPositionToLsp({ lineNumber: 1, column: 11 })).toBeNull()
  })
})
