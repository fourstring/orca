import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  reverseMapLineRangeThroughHunks,
  splitNormalizedLines
} from '../../../../shared/inline-chat/git-hunk-line-mapper'
import type {
  InlineChatAnchorKind,
  InlineChatLineRange,
  ResolvedInlineAnchor,
  ResolveInlineChatsForFileResult
} from '../../../../shared/inline-chat/inline-chat-types'
import {
  InlineChatDirtyBufferPayloadSchema,
  MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES
} from '../../../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import {
  buildInlineChatDirtyBufferPayload,
  projectInlineChatAnchorsForBuffer,
  resolveInlineChatDiffBaselineText,
  resolveInlineChatFileBaselineText
} from './inline-chat-buffer-projection'
import { mergeInlineChatDiffSideResolutions } from './inline-chat-diff-limit-registry'
import {
  computeBrowserSelectedLinesFingerprint,
  sha256HexUtf8
} from './inline-chat-fingerprint-relocation'

const COMMIT_SHA = 'a'.repeat(40)

function makeAnchor(params: {
  id: string
  anchorKind: InlineChatAnchorKind
  baselineText: string
  range: InlineChatLineRange
  currentRange?: InlineChatLineRange
  unanchoredReason?:
    | 'modified-in-commit'
    | 'deleted-in-commit'
    | 'modified-in-working-tree'
    | 'commit-missing'
    | 'uncommitted-modified'
    | 'folder-content-changed'
}): ResolvedInlineAnchor {
  const lines = splitNormalizedLines(params.baselineText)
  const fp = computeBrowserSelectedLinesFingerprint(
    lines,
    params.range.startLine,
    params.range.endLine
  )
  if (!fp) {
    throw new Error(`Invalid test anchor range ${params.range.startLine}-${params.range.endLine}`)
  }
  const activeRange = params.currentRange ?? params.range
  return {
    anchorId: params.id,
    anchorKind: params.anchorKind,
    uncommittedSource: params.anchorKind === 'uncommitted' ? 'working-tree' : null,
    originCommitSha: params.anchorKind === 'commit' ? COMMIT_SHA : null,
    originCommitSubject: params.anchorKind === 'commit' ? 'initial commit' : null,
    originCommitTimestamp: params.anchorKind === 'commit' ? 1_700_000_000 : null,
    baseCommitSha: params.anchorKind === 'uncommitted' ? COMMIT_SHA : null,
    anchorFilePath: 'src/example.ts',
    originalRange: params.range,
    selectedRawText: fp.selectedLines.join('\n'),
    selectedVisibleText: null,
    visibleTextOccurrence: null,
    mdBlockStartLine: null,
    mdBlockEndLine: null,
    ...(params.anchorKind !== 'commit'
      ? {
          selectedLinesSha256: fp.selectedLinesSha256,
          contextBefore: fp.contextBefore,
          contextAfter: fp.contextAfter
        }
      : {}),
    isFromHistoricalCommit: false,
    isAncestorCommit: true,
    resolution: params.unanchoredReason
      ? { kind: 'unanchored', reason: params.unanchoredReason }
      : {
          kind: 'anchored',
          currentStartLine: activeRange.startLine,
          currentStartCol: activeRange.startCol,
          currentEndLine: activeRange.endLine,
          currentEndCol: activeRange.endCol
        },
    threads: []
  }
}

function makeResolution(
  anchored: ResolvedInlineAnchor[],
  unanchored: ResolvedInlineAnchor[] = []
): ResolveInlineChatsForFileResult {
  return {
    repoIdentity: {
      kind: 'git',
      repoCommonDirKey: '/repo/.git',
      remoteKeys: ['git-remote:github.com/org/repo']
    },
    anchored,
    unanchored,
    hasHiddenNonAncestorUnanchored: false,
    renameLimitExceeded: false,
    renameLookupTimedOut: false
  }
}

describe('inline-chat-buffer-projection', () => {
  it('matches node:crypto SHA-256 across ASCII, CJK, and emoji UTF-8 payloads', () => {
    const samples = ['', 'const value = 42', 'line1\n中文注释 🚀\nend', 'a'.repeat(1000)]
    for (const sample of samples) {
      const expected = createHash('sha256').update(sample, 'utf8').digest('hex')
      expect(sha256HexUtf8(sample)).toBe(expected)
    }
  })

  describe('edit -> undo identity invariant', () => {
    it('shifts commit anchors on outer edits, unanchors on intersecting/deleted edits, and restores exact coordinates on undo', () => {
      const baseline = [
        'line 1',
        'line 2',
        'function compute(x: number) {',
        '  const doubled = x * 2',
        '  return doubled + 1',
        '}',
        'line 7'
      ].join('\n')
      const originalRange: InlineChatLineRange = {
        startLine: 4,
        startCol: 3,
        endLine: 5,
        endCol: 21
      }
      const anchor = makeAnchor({
        id: 'anchor-commit',
        anchorKind: 'commit',
        baselineText: baseline,
        range: originalRange
      })
      const baseResolution = makeResolution([anchor])

      // Insert 2 lines above and append 1 line below -> shifts by +2, preserving half-open columns.
      const shiftedText = ['// banner 1', '// banner 2', baseline, '// footer'].join('\n')
      const shifted = projectInlineChatAnchorsForBuffer({
        resolution: baseResolution,
        baselineText: baseline,
        liveText: shiftedText
      })
      expect(shifted.unanchored).toHaveLength(0)
      expect(shifted.anchored).toHaveLength(1)
      expect(shifted.anchored[0].resolution).toEqual({
        kind: 'anchored',
        currentStartLine: 6,
        currentStartCol: 3,
        currentEndLine: 7,
        currentEndCol: 21
      })

      // Edit inside the anchor while keeping the 2 inserted header lines -> transitions to unanchored.
      const editedInside = shiftedText.replace('const doubled = x * 2', 'const doubled = x * 3')
      const afterIntersectingEdit = projectInlineChatAnchorsForBuffer({
        resolution: baseResolution,
        baselineText: baseline,
        liveText: editedInside
      })
      expect(afterIntersectingEdit.anchored).toHaveLength(0)
      expect(afterIntersectingEdit.unanchored).toHaveLength(1)
      expect(afterIntersectingEdit.unanchored[0].resolution).toEqual({
        kind: 'unanchored',
        reason: 'modified-in-working-tree'
      })

      // Partial undo (undo inside edit, keep 2 header lines) -> restores exact shifted coordinates.
      const afterPartialUndo = projectInlineChatAnchorsForBuffer({
        resolution: baseResolution,
        baselineText: baseline,
        liveText: shiftedText
      })
      expect(afterPartialUndo.anchored[0].resolution).toEqual({
        kind: 'anchored',
        currentStartLine: 6,
        currentStartCol: 3,
        currentEndLine: 7,
        currentEndCol: 21
      })

      // Delete the anchored lines completely -> transitions to unanchored.
      const deletedAnchor = [
        'line 1',
        'line 2',
        'function compute(x: number) {',
        '}',
        'line 7'
      ].join('\n')
      const afterDelete = projectInlineChatAnchorsForBuffer({
        resolution: baseResolution,
        baselineText: baseline,
        liveText: deletedAnchor
      })
      expect(afterDelete.anchored).toHaveLength(0)
      expect(afterDelete.unanchored[0].resolution).toEqual({
        kind: 'unanchored',
        reason: 'modified-in-working-tree'
      })

      // Full undo back to baseline -> restores exact original coordinates and object identity.
      const afterFullUndo = projectInlineChatAnchorsForBuffer({
        resolution: baseResolution,
        baselineText: baseline,
        liveText: baseline
      })
      expect(afterFullUndo).toBe(baseResolution)
      expect(afterFullUndo.anchored[0].resolution).toEqual({
        kind: 'anchored',
        currentStartLine: 4,
        currentStartCol: 3,
        currentEndLine: 5,
        currentEndCol: 21
      })
    })

    it('preserves exact coordinates across CRLF / lone-CR buffers and edit -> undo for uncommitted and folder anchors', () => {
      const crlfBaseline = [
        'alpha\r',
        'beta\rmid',
        '  const target = "hello"',
        '  return target',
        'omega'
      ].join('\r\n')
      const range: InlineChatLineRange = { startLine: 3, startCol: 3, endLine: 4, endCol: 16 }
      const uncommitted = makeAnchor({
        id: 'anchor-uncommitted',
        anchorKind: 'uncommitted',
        baselineText: crlfBaseline,
        range
      })
      const folder = makeAnchor({
        id: 'anchor-folder',
        anchorKind: 'folder',
        baselineText: crlfBaseline,
        range
      })
      const baseResolution = makeResolution([uncommitted, folder])

      // LF copy of the exact CRLF baseline must keep coordinates identical without drift.
      const lfEquivalent = crlfBaseline.replaceAll('\r\n', '\n')
      const onLf = projectInlineChatAnchorsForBuffer({
        resolution: baseResolution,
        baselineText: crlfBaseline,
        liveText: lfEquivalent
      })
      expect(onLf.anchored).toHaveLength(2)
      expect(onLf.anchored[0].resolution).toEqual({
        kind: 'anchored',
        currentStartLine: 3,
        currentStartCol: 3,
        currentEndLine: 4,
        currentEndCol: 16
      })

      // Mutate anchor lines -> uncommitted and folder both become unanchored with distinct reasons.
      const mutated = crlfBaseline.replace('const target = "hello"', 'const target = "changed"')
      const whileMutated = projectInlineChatAnchorsForBuffer({
        resolution: baseResolution,
        baselineText: crlfBaseline,
        liveText: mutated
      })
      expect(whileMutated.anchored).toHaveLength(0)
      expect(whileMutated.unanchored.map((item) => item.resolution)).toEqual([
        { kind: 'unanchored', reason: 'uncommitted-modified' },
        { kind: 'unanchored', reason: 'folder-content-changed' }
      ])

      // Undo back to exact CRLF baseline -> restores original ranges identically.
      const afterUndo = projectInlineChatAnchorsForBuffer({
        resolution: baseResolution,
        baselineText: crlfBaseline,
        liveText: crlfBaseline
      })
      expect(afterUndo.anchored).toHaveLength(2)
      expect(afterUndo.anchored[0].resolution).toEqual({
        kind: 'anchored',
        currentStartLine: 3,
        currentStartCol: 3,
        currentEndLine: 4,
        currentEndCol: 16
      })
      expect(afterUndo.anchored[1].resolution).toEqual({
        kind: 'anchored',
        currentStartLine: 3,
        currentStartCol: 3,
        currentEndLine: 4,
        currentEndCol: 16
      })
    })
  })

  describe('repeated-line disambiguation and anti-teleportation', () => {
    it('never teleports an uncommitted or folder anchor to another identical line when its own block is edited or deleted into the same line number', () => {
      const baseline = [
        'function first() {',
        '  return null',
        '}',
        'function second() {',
        '  return null',
        '}'
      ].join('\n')
      const range: InlineChatLineRange = { startLine: 2, startCol: 3, endLine: 2, endCol: 14 }
      const uncommitted = makeAnchor({
        id: 'u-first',
        anchorKind: 'uncommitted',
        baselineText: baseline,
        range
      })
      const folder = makeAnchor({
        id: 'f-first',
        anchorKind: 'folder',
        baselineText: baseline,
        range
      })
      const baseResolution = makeResolution([uncommitted, folder])

      // Case 1: Edit first()'s `return null` -> second()'s `return null` still exists, must NOT teleport.
      const editedFirst = [
        'function first() {',
        '  return 42',
        '}',
        'function second() {',
        '  return null',
        '}'
      ].join('\n')
      const afterEdit = projectInlineChatAnchorsForBuffer({
        resolution: baseResolution,
        baselineText: baseline,
        liveText: editedFirst
      })
      expect(afterEdit.anchored).toHaveLength(0)
      expect(afterEdit.unanchored.map((item) => item.resolution)).toEqual([
        { kind: 'unanchored', reason: 'uncommitted-modified' },
        { kind: 'unanchored', reason: 'folder-content-changed' }
      ])

      // Case 2: Delete first() completely so second()'s `return null` shifts into exact line 2!
      // Anti-teleport invariant: mismatched contextBefore (`function second() {` vs `function first() {`)
      // MUST NOT allow teleporting onto second()'s `return null` even though startLine === 2.
      const deletedFirst = ['function second() {', '  return null', '}'].join('\n')
      const afterDeleteShift = projectInlineChatAnchorsForBuffer({
        resolution: baseResolution,
        baselineText: baseline,
        liveText: deletedFirst
      })
      expect(afterDeleteShift.anchored).toHaveLength(0)
      expect(afterDeleteShift.unanchored.map((item) => item.resolution)).toEqual([
        { kind: 'unanchored', reason: 'uncommitted-modified' },
        { kind: 'unanchored', reason: 'folder-content-changed' }
      ])
    })

    it('relocates an uncommitted/folder anchor across repeated lines ONLY when before and after context match uniquely, and unanchors when ambiguous', () => {
      const alphaBlock = [
        'const headerA = 1',
        'const guardA = 2',
        'function alpha() {',
        '  return null',
        '}',
        'const tailA1 = 1',
        'const tailA2 = 2'
      ]
      const betaBlock = [
        'const sep = 0',
        'const headerB = 1',
        'const guardB = 2',
        'function beta() {',
        '  return null',
        '}',
        'const tailB1 = 1',
        'const tailB2 = 2',
        'const tailB3 = 3',
        'const tailB4 = 4',
        'const tailB5 = 5'
      ]
      const baseline = [...alphaBlock, ...betaBlock].join('\n')
      const range: InlineChatLineRange = { startLine: 4, startCol: 3, endLine: 4, endCol: 14 }
      const uncommittedAlpha = makeAnchor({
        id: 'u-alpha',
        anchorKind: 'uncommitted',
        baselineText: baseline,
        range
      })
      const uncommittedBeta = makeAnchor({
        id: 'u-beta',
        anchorKind: 'uncommitted',
        baselineText: baseline,
        range: { startLine: 12, startCol: 3, endLine: 12, endCol: 14 }
      })
      const baseResolution = makeResolution([uncommittedAlpha, uncommittedBeta])

      // Move the entire alpha block (with intact 3-line before/after context) below beta.
      const movedBelowBeta = [...betaBlock, 'const divider = 99', ...alphaBlock].join('\n')
      const relocated = projectInlineChatAnchorsForBuffer({
        resolution: baseResolution,
        baselineText: baseline,
        liveText: movedBelowBeta
      })
      expect(relocated.unanchored).toHaveLength(0)
      expect(relocated.anchored).toHaveLength(2)
      expect(relocated.anchored[0].resolution).toEqual({
        kind: 'anchored',
        currentStartLine: 16,
        currentStartCol: 3,
        currentEndLine: 16,
        currentEndCol: 14
      })
      expect(relocated.anchored[1].resolution).toEqual({
        kind: 'anchored',
        currentStartLine: 5,
        currentStartCol: 3,
        currentEndLine: 5,
        currentEndCol: 14
      })

      // Cut alpha from above sep+beta and paste two identical copies of alpha below ->
      // alpha's identical context is ambiguous (MUST unanchor), while beta stays anchored at line 5.
      const duplicatedAmbiguous = [
        ...betaBlock,
        'const divider1 = 99',
        ...alphaBlock,
        'const divider2 = 100',
        ...alphaBlock
      ].join('\n')
      const ambiguous = projectInlineChatAnchorsForBuffer({
        resolution: baseResolution,
        baselineText: baseline,
        liveText: duplicatedAmbiguous
      })
      expect(ambiguous.anchored).toHaveLength(1)
      expect(ambiguous.anchored[0].anchorId).toBe('u-beta')
      expect(ambiguous.anchored[0].resolution).toEqual({
        kind: 'anchored',
        currentStartLine: 5,
        currentStartCol: 3,
        currentEndLine: 5,
        currentEndCol: 14
      })
      expect(ambiguous.unanchored).toHaveLength(1)
      expect(ambiguous.unanchored[0].anchorId).toBe('u-alpha')
      expect(ambiguous.unanchored[0].resolution).toEqual({
        kind: 'unanchored',
        reason: 'uncommitted-modified'
      })
    })

    it('refuses context-mismatched rewrites around a unique line and keeps identical blocks anchored without flicker on unrelated edits', () => {
      // 1) Context-mismatched rewrite around a unique selection line must transition to unanchored.
      const uniqueBaseline = [
        'const before1 = "old-a"',
        'const before2 = "old-b"',
        'function oldOwner() {',
        '  const uniqueMarker = 987654321',
        '}',
        'const after1 = "old-c"',
        'const after2 = "old-d"'
      ].join('\n')
      const uniqueAnchor = makeAnchor({
        id: 'u-unique',
        anchorKind: 'uncommitted',
        baselineText: uniqueBaseline,
        range: { startLine: 4, startCol: 3, endLine: 4, endCol: 33 }
      })
      const rewrittenContext = [
        'const before1 = "new-a"',
        'const before2 = "new-b"',
        'function newOwner() {',
        '  const uniqueMarker = 987654321',
        '}',
        'const after1 = "new-c"',
        'const after2 = "new-d"'
      ].join('\n')
      const afterRewrite = projectInlineChatAnchorsForBuffer({
        resolution: makeResolution([uniqueAnchor]),
        baselineText: uniqueBaseline,
        liveText: rewrittenContext
      })
      expect(afterRewrite.anchored).toHaveLength(0)
      expect(afterRewrite.unanchored).toHaveLength(1)
      expect(afterRewrite.unanchored[0].resolution).toEqual({
        kind: 'unanchored',
        reason: 'uncommitted-modified'
      })

      // 2) Two completely identical blocks (identical selection + identical 3-line before/after context):
      // an unrelated insertion above both must keep block #1 anchored via O(1) hunk+context verification.
      const block = [
        'const ctxBefore1 = 1',
        'const ctxBefore2 = 2',
        'function dupBlock() {',
        '  return null',
        '}',
        'const ctxAfter1 = 1',
        'const ctxAfter2 = 2'
      ]
      const identicalBaseline = [...block, '// divider', ...block].join('\n')
      const blockOneAnchor = makeAnchor({
        id: 'u-dup-1',
        anchorKind: 'uncommitted',
        baselineText: identicalBaseline,
        range: { startLine: 4, startCol: 3, endLine: 4, endCol: 14 }
      })
      const withUnrelatedHeader = ['// banner 1', '// banner 2', identicalBaseline].join('\n')
      const shiftedIdentical = projectInlineChatAnchorsForBuffer({
        resolution: makeResolution([blockOneAnchor]),
        baselineText: identicalBaseline,
        liveText: withUnrelatedHeader
      })
      expect(shiftedIdentical.unanchored).toHaveLength(0)
      expect(shiftedIdentical.anchored).toHaveLength(1)
      expect(shiftedIdentical.anchored[0].resolution).toEqual({
        kind: 'anchored',
        currentStartLine: 6,
        currentStartCol: 3,
        currentEndLine: 6,
        currentEndCol: 14
      })
    })
  })

  describe('unsaved uncommitted anchor recovery and orphaned non-resurrection', () => {
    it('recovers newly created unsaved Git uncommitted anchors from server unanchored snapshots without resurrecting orphaned-on-disk anchors', () => {
      const diskBaseline = [
        'export function existing() {',
        '  return 1',
        '}',
        '',
        'export function orphanedBlock() {',
        '  const tombstoned = true',
        '  return tombstoned',
        '}'
      ].join('\n')

      // Live buffer adds a new unsaved function (not on disk yet) and inserts a header comment at line 1.
      const liveWithUnsavedDraft = [
        '// unsaved header',
        'export function existing() {',
        '  return 1',
        '}',
        '',
        'export function newlyTyped() {',
        '  const draftValue = "unsaved"',
        '  return draftValue',
        '}',
        '',
        'export function orphanedBlock() {',
        '  const tombstoned = true',
        '  return tombstoned',
        '}'
      ].join('\n')

      // Anchor 1: Created on unsaved draft lines -> server resolveForFile read disk and returned unanchored.
      const unsavedDraftAnchor = makeAnchor({
        id: 'u-unsaved-draft',
        anchorKind: 'uncommitted',
        baselineText: liveWithUnsavedDraft,
        range: { startLine: 7, startCol: 3, endLine: 8, endCol: 20 },
        unanchoredReason: 'uncommitted-modified'
      })

      // Anchor 2: Server tombstoned it as `orphaned` even though its exact lines sit on disk.
      const orphanedOnDiskAnchor = makeAnchor({
        id: 'u-orphaned-disk',
        anchorKind: 'uncommitted',
        baselineText: diskBaseline,
        range: { startLine: 6, startCol: 3, endLine: 7, endCol: 20 },
        unanchoredReason: 'uncommitted-modified'
      })

      const serverResolution = makeResolution([], [unsavedDraftAnchor, orphanedOnDiskAnchor])
      const projected = projectInlineChatAnchorsForBuffer({
        resolution: serverResolution,
        baselineText: diskBaseline,
        liveText: liveWithUnsavedDraft
      })

      // Unsaved Git anchor MUST recover to anchored at its live coordinates; orphaned-on-disk anchor MUST stay unanchored.
      expect(projected.anchored.map((item) => item.anchorId)).toEqual(['u-unsaved-draft'])
      expect(projected.anchored[0].resolution).toEqual({
        kind: 'anchored',
        currentStartLine: 7,
        currentStartCol: 3,
        currentEndLine: 8,
        currentEndCol: 20
      })
      expect(projected.unanchored.map((item) => item.anchorId)).toEqual(['u-orphaned-disk'])
      expect(projected.unanchored[0].resolution).toEqual({
        kind: 'unanchored',
        reason: 'uncommitted-modified'
      })

      // Editing inside the unsaved draft lines drops the recovered anchor back to unanchored.
      const editedDraft = liveWithUnsavedDraft.replace(
        'const draftValue = "unsaved"',
        'const draftValue = "edited"'
      )
      const afterDraftEdit = projectInlineChatAnchorsForBuffer({
        resolution: serverResolution,
        baselineText: diskBaseline,
        liveText: editedDraft
      })
      expect(afterDraftEdit.anchored).toHaveLength(0)
      expect(afterDraftEdit.unanchored.map((item) => item.anchorId)).toEqual([
        'u-unsaved-draft',
        'u-orphaned-disk'
      ])
    })
  })

  describe('dirty payload builder contract', () => {
    it('returns undefined for clean buffers, full payload up to 1 MiB, and schema-valid compact hunks above 1 MiB', () => {
      const range: InlineChatLineRange = { startLine: 1, startCol: 1, endLine: 1, endCol: 5 }

      expect(
        buildInlineChatDirtyBufferPayload({
          baselineText: 'same\ncontent\n',
          liveText: 'same\ncontent\n',
          range
        })
      ).toBeUndefined()

      expect(
        buildInlineChatDirtyBufferPayload({
          baselineText: 'same\ncontent\n',
          liveText: undefined,
          range
        })
      ).toBeUndefined()

      // Exact 1 MiB UTF-8 payload -> `{ kind: 'full' }`
      const exactLimitText = 'a'.repeat(MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES)
      const fullPayload = buildInlineChatDirtyBufferPayload({
        baselineText: 'short',
        liveText: exactLimitText,
        range
      })
      expect(fullPayload).toEqual({ kind: 'full', content: exactLimitText })
      expect(InlineChatDirtyBufferPayloadSchema.safeParse(fullPayload).success).toBe(true)

      // Oversized > 1 MiB multi-line file with insertion above the selected range -> `{ kind: 'hunks' }`
      const lineBody = 'x'.repeat(100)
      const baselineLines = Array.from({ length: 11_000 }, (_, i) => `L${i + 1}:${lineBody}`)
      const baselineLarge = `${baselineLines.join('\n')}\n`
      const liveLines = ['// inserted-1', '// inserted-2', ...baselineLines]
      const liveLarge = `${liveLines.join('\n')}\n`
      const selectedRangeInLive: InlineChatLineRange = {
        startLine: 5003,
        startCol: 1,
        endLine: 5005,
        endCol: 10
      }

      const hunksPayload = buildInlineChatDirtyBufferPayload({
        baselineText: baselineLarge,
        liveText: liveLarge,
        range: selectedRangeInLive
      })
      expect(hunksPayload?.kind).toBe('hunks')
      expect(InlineChatDirtyBufferPayloadSchema.safeParse(hunksPayload).success).toBe(true)
      if (hunksPayload?.kind !== 'hunks') {
        throw new Error('Expected compact hunks payload')
      }
      expect(hunksPayload.selectedLines).toEqual([
        `L5001:${lineBody}`,
        `L5002:${lineBody}`,
        `L5003:${lineBody}`
      ])
      expect(hunksPayload.contextBefore).toBe(
        [`L4998:${lineBody}`, `L4999:${lineBody}`, `L5000:${lineBody}`].join('\n')
      )
      expect(hunksPayload.contextAfter).toBe(
        [`L5004:${lineBody}`, `L5005:${lineBody}`, `L5006:${lineBody}`].join('\n')
      )
      expect(hunksPayload.hunks).toEqual([{ oldStart: 0, oldCount: 0, newStart: 1, newCount: 2 }])

      // Verify server-side reverse mapping recovers exact baseline line range [5001..5003].
      expect(reverseMapLineRangeThroughHunks(selectedRangeInLive, hunksPayload.hunks)).toEqual({
        kind: 'anchored',
        range: { startLine: 5001, startCol: 1, endLine: 5003, endCol: 10 }
      })
    })
  })

  describe('editable diff diffContents projection and dual-side merge', () => {
    it('projects anchors against diffContents modified baseline across edits and undo, and skips binary baselines', () => {
      const diffContent = {
        originalContent: 'const a = 1\nconst b = 2\n',
        modifiedContent: 'const a = 1\nconst b = 20\nconst c = 30\n',
        originalIsBinary: false,
        modifiedIsBinary: false
      }
      const baseline = resolveInlineChatDiffBaselineText(diffContent, 'modified')
      expect(baseline).toBe(diffContent.modifiedContent)
      expect(
        resolveInlineChatDiffBaselineText({ ...diffContent, modifiedIsBinary: true }, 'modified')
      ).toBeNull()
      expect(resolveInlineChatFileBaselineText({ content: 'ok', isBinary: false })).toBe('ok')
      expect(resolveInlineChatFileBaselineText({ content: 'bin', isBinary: true })).toBeNull()

      const anchor = makeAnchor({
        id: 'diff-mod-anchor',
        anchorKind: 'commit',
        baselineText: diffContent.modifiedContent,
        range: { startLine: 3, startCol: 1, endLine: 3, endCol: 13 }
      })
      const baseResolution = makeResolution([anchor])

      const liveWithInsert = '// top\nconst a = 1\nconst b = 20\nconst c = 30\n'
      const shifted = projectInlineChatAnchorsForBuffer({
        resolution: baseResolution,
        baselineText: baseline,
        liveText: liveWithInsert
      })
      expect(shifted.anchored[0].resolution).toEqual({
        kind: 'anchored',
        currentStartLine: 4,
        currentStartCol: 1,
        currentEndLine: 4,
        currentEndCol: 13
      })

      const liveWithEdit = '// top\nconst a = 1\nconst b = 20\nconst c = 999\n'
      const degraded = projectInlineChatAnchorsForBuffer({
        resolution: baseResolution,
        baselineText: baseline,
        liveText: liveWithEdit
      })
      expect(degraded.anchored).toHaveLength(0)
      expect(degraded.unanchored[0].resolution).toEqual({
        kind: 'unanchored',
        reason: 'modified-in-working-tree'
      })

      const undone = projectInlineChatAnchorsForBuffer({
        resolution: baseResolution,
        baselineText: baseline,
        liveText: diffContent.modifiedContent
      })
      expect(undone).toBe(baseResolution)
      expect(undone.anchored[0].resolution).toEqual({
        kind: 'anchored',
        currentStartLine: 3,
        currentStartCol: 1,
        currentEndLine: 3,
        currentEndCol: 13
      })
    })

    it('deduplicates dual-side unstaged diff anchors without leaking single-side anchored items into unanchored', () => {
      const sampleText = 'line 1\nline 2\nline 3\nline 4\n'
      const sharedBoth = makeAnchor({
        id: 'shared-both',
        anchorKind: 'commit',
        baselineText: sampleText,
        range: { startLine: 1, startCol: 1, endLine: 1, endCol: 7 }
      })
      const workingTreeOnlyAnchored = makeAnchor({
        id: 'wt-uncommitted',
        anchorKind: 'uncommitted',
        baselineText: sampleText,
        range: { startLine: 2, startCol: 1, endLine: 2, endCol: 7 }
      })
      const workingTreeUnanchoredOnIndex = makeAnchor({
        id: 'wt-uncommitted',
        anchorKind: 'uncommitted',
        baselineText: sampleText,
        range: { startLine: 2, startCol: 1, endLine: 2, endCol: 7 },
        unanchoredReason: 'uncommitted-modified'
      })
      const deletedOnRightAnchoredOnLeft = makeAnchor({
        id: 'deleted-line',
        anchorKind: 'commit',
        baselineText: sampleText,
        range: { startLine: 3, startCol: 1, endLine: 3, endCol: 7 }
      })
      const deletedOnRightUnanchored = makeAnchor({
        id: 'deleted-line',
        anchorKind: 'commit',
        baselineText: sampleText,
        range: { startLine: 3, startCol: 1, endLine: 3, endCol: 7 },
        unanchoredReason: 'modified-in-working-tree'
      })
      const unanchoredBothRight = makeAnchor({
        id: 'stale-both',
        anchorKind: 'commit',
        baselineText: sampleText,
        range: { startLine: 4, startCol: 1, endLine: 4, endCol: 7 },
        unanchoredReason: 'modified-in-commit'
      })
      const unanchoredBothLeft = makeAnchor({
        id: 'stale-both',
        anchorKind: 'commit',
        baselineText: sampleText,
        range: { startLine: 4, startCol: 1, endLine: 4, endCol: 7 },
        unanchoredReason: 'modified-in-commit'
      })

      const merged = mergeInlineChatDiffSideResolutions({
        original: makeResolution(
          [sharedBoth, deletedOnRightAnchoredOnLeft],
          [workingTreeUnanchoredOnIndex, unanchoredBothLeft]
        ),
        modified: makeResolution(
          [sharedBoth, workingTreeOnlyAnchored],
          [deletedOnRightUnanchored, unanchoredBothRight]
        )
      })

      expect(
        merged.modifiedAnchored.map((item) => [item.anchor.anchorId, item.anchoredSides])
      ).toEqual([
        ['shared-both', ['modified', 'original']],
        ['wt-uncommitted', ['modified']]
      ])
      expect(
        merged.originalOnlyAnchored.map((item) => [item.anchor.anchorId, item.anchoredSides])
      ).toEqual([['deleted-line', ['original']]])
      expect(merged.anchored.map((item) => item.anchor.anchorId)).toEqual([
        'shared-both',
        'wt-uncommitted',
        'deleted-line'
      ])
      expect(merged.unanchored.map((item) => [item.anchor.anchorId, item.primarySide])).toEqual([
        ['stale-both', 'modified']
      ])
    })
  })
})
