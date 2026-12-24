import type {
  CodeTabViewAnchor,
  CombinedDiffCollapsedState,
  CombinedDiffTabViewAnchor,
  DiffHunkAnchor,
  DiffTabViewAnchor,
  MarkdownTabViewAnchor,
  MonacoFoldRangeAnchor,
  MonacoPaneAnchor,
  MonacoSelectionAnchor,
  TabViewStateAnchor
} from './tab-view-state-handoff-types'

export const TAB_VIEW_STATE_LIMITS = {
  maxEntriesPerRelease: 64,
  maxEntryBytes: 16_384,
  maxTotalBytes: 131_072,
  maxIdLength: 512,
  maxContentKeyLength: 2_048,
  maxContentVersionLength: 128,
  maxSelections: 16,
  maxFoldedRanges: 128,
  maxFallbackKeys: 8,
  maxCollapsedOverrides: 256,
  maxQueryTabs: 128,
  maxLineNumber: 10_000_000,
  maxColumnNumber: 1_000_000,
  maxPixelValue: 10_000_000,
  minDeltaTop: -100_000
} as const

export const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const boundedString = (value: unknown, maxLen: number): string | undefined =>
  typeof value === 'string' && value.length > 0 && value.length <= maxLen ? value : undefined

export const boundedInt = (value: unknown, min: number, max: number): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
    ? value
    : undefined

export const boundedFinite = (value: unknown, min: number, max: number): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
    ? value
    : undefined

function sanitizeSelections(raw: unknown): MonacoSelectionAnchor[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined
  }
  const list: MonacoSelectionAnchor[] = []
  for (const item of raw) {
    if (list.length >= TAB_VIEW_STATE_LIMITS.maxSelections) {
      break
    }
    if (!isPlainRecord(item)) {
      continue
    }
    const selectionStartLineNumber = boundedInt(
      item.selectionStartLineNumber,
      1,
      TAB_VIEW_STATE_LIMITS.maxLineNumber
    )
    const selectionStartColumn = boundedInt(
      item.selectionStartColumn,
      1,
      TAB_VIEW_STATE_LIMITS.maxColumnNumber
    )
    const positionLineNumber = boundedInt(
      item.positionLineNumber,
      1,
      TAB_VIEW_STATE_LIMITS.maxLineNumber
    )
    const positionColumn = boundedInt(item.positionColumn, 1, TAB_VIEW_STATE_LIMITS.maxColumnNumber)
    if (
      selectionStartLineNumber !== undefined &&
      selectionStartColumn !== undefined &&
      positionLineNumber !== undefined &&
      positionColumn !== undefined
    ) {
      list.push({
        selectionStartLineNumber,
        selectionStartColumn,
        positionLineNumber,
        positionColumn
      })
    }
  }
  return list.length > 0 ? list : undefined
}

function sanitizeFoldedRanges(raw: unknown): MonacoFoldRangeAnchor[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined
  }
  const list: MonacoFoldRangeAnchor[] = []
  for (const item of raw) {
    if (list.length >= TAB_VIEW_STATE_LIMITS.maxFoldedRanges) {
      break
    }
    if (!isPlainRecord(item)) {
      continue
    }
    const startLineNumber = boundedInt(item.startLineNumber, 1, TAB_VIEW_STATE_LIMITS.maxLineNumber)
    const endLineNumber = boundedInt(item.endLineNumber, 1, TAB_VIEW_STATE_LIMITS.maxLineNumber)
    if (
      startLineNumber !== undefined &&
      endLineNumber !== undefined &&
      endLineNumber > startLineNumber
    ) {
      list.push({ startLineNumber, endLineNumber })
    }
  }
  return list.length > 0 ? list : undefined
}

function sanitizeMonacoPaneAnchor(raw: unknown): MonacoPaneAnchor | undefined {
  if (!isPlainRecord(raw)) {
    return undefined
  }
  const firstVisibleLine = boundedInt(raw.firstVisibleLine, 1, TAB_VIEW_STATE_LIMITS.maxLineNumber)
  const firstVisibleColumn = boundedInt(
    raw.firstVisibleColumn,
    1,
    TAB_VIEW_STATE_LIMITS.maxColumnNumber
  )
  const firstVisibleDeltaTop = boundedFinite(
    raw.firstVisibleDeltaTop,
    TAB_VIEW_STATE_LIMITS.minDeltaTop,
    TAB_VIEW_STATE_LIMITS.maxPixelValue
  )
  const scrollLeft = boundedFinite(raw.scrollLeft, 0, TAB_VIEW_STATE_LIMITS.maxPixelValue)
  const fallbackScrollTop = boundedFinite(
    raw.fallbackScrollTop,
    0,
    TAB_VIEW_STATE_LIMITS.maxPixelValue
  )
  const lineCount = boundedInt(raw.lineCount, 1, TAB_VIEW_STATE_LIMITS.maxLineNumber)
  const selections = sanitizeSelections(raw.selections)
  const foldedRanges = sanitizeFoldedRanges(raw.foldedRanges)
  if (
    firstVisibleLine === undefined &&
    fallbackScrollTop === undefined &&
    scrollLeft === undefined &&
    selections === undefined &&
    foldedRanges === undefined
  ) {
    return undefined
  }
  return {
    ...(firstVisibleLine !== undefined ? { firstVisibleLine } : {}),
    ...(firstVisibleColumn !== undefined ? { firstVisibleColumn } : {}),
    ...(firstVisibleDeltaTop !== undefined ? { firstVisibleDeltaTop } : {}),
    ...(scrollLeft !== undefined ? { scrollLeft } : {}),
    ...(fallbackScrollTop !== undefined ? { fallbackScrollTop } : {}),
    ...(selections ? { selections } : {}),
    ...(foldedRanges ? { foldedRanges } : {}),
    ...(lineCount !== undefined ? { lineCount } : {})
  }
}

function sanitizeHunkAnchor(raw: unknown): DiffHunkAnchor | undefined {
  if (!isPlainRecord(raw)) {
    return undefined
  }
  const originalStartLine = boundedInt(
    raw.originalStartLine,
    0,
    TAB_VIEW_STATE_LIMITS.maxLineNumber
  )
  const modifiedStartLine = boundedInt(
    raw.modifiedStartLine,
    0,
    TAB_VIEW_STATE_LIMITS.maxLineNumber
  )
  if (originalStartLine === undefined || modifiedStartLine === undefined) {
    return undefined
  }
  const hunkIndex = boundedInt(raw.hunkIndex, 0, TAB_VIEW_STATE_LIMITS.maxLineNumber)
  return {
    originalStartLine,
    modifiedStartLine,
    ...(hunkIndex !== undefined ? { hunkIndex } : {})
  }
}

function sanitizeCollapsedState(raw: unknown): CombinedDiffCollapsedState | undefined {
  if (!isPlainRecord(raw) || typeof raw.defaultCollapsed !== 'boolean') {
    return undefined
  }
  if (!Array.isArray(raw.overrideKeys)) {
    return undefined
  }
  const overrideKeys: string[] = []
  for (const key of raw.overrideKeys) {
    if (overrideKeys.length >= TAB_VIEW_STATE_LIMITS.maxCollapsedOverrides) {
      break
    }
    const valid = boundedString(key, TAB_VIEW_STATE_LIMITS.maxIdLength)
    if (valid !== undefined) {
      overrideKeys.push(valid)
    }
  }
  return { defaultCollapsed: raw.defaultCollapsed, overrideKeys }
}

export function sanitizeTabViewStateAnchor(raw: unknown): TabViewStateAnchor | undefined {
  if (!isPlainRecord(raw)) {
    return undefined
  }
  if (raw.kind === 'code') {
    const pane = sanitizeMonacoPaneAnchor(raw)
    const code: CodeTabViewAnchor | undefined = pane ? { kind: 'code', ...pane } : undefined
    return code
  }
  if (raw.kind === 'diff') {
    const activeSide = raw.activeSide === 'original' ? 'original' : 'modified'
    const original = sanitizeMonacoPaneAnchor(raw.original)
    const modified = sanitizeMonacoPaneAnchor(raw.modified)
    const hunkAnchor = sanitizeHunkAnchor(raw.hunkAnchor)
    if (!original && !modified && !hunkAnchor) {
      return undefined
    }
    const diff: DiffTabViewAnchor = {
      kind: 'diff',
      activeSide,
      ...(original ? { original } : {}),
      ...(modified ? { modified } : {}),
      ...(hunkAnchor ? { hunkAnchor } : {})
    }
    return diff
  }
  if (raw.kind === 'combined-diff') {
    const sectionKey = boundedString(raw.sectionKey, TAB_VIEW_STATE_LIMITS.maxIdLength)
    const sectionOffset = boundedFinite(raw.sectionOffset, 0, TAB_VIEW_STATE_LIMITS.maxPixelValue)
    const scrollTop = boundedFinite(raw.scrollTop, 0, TAB_VIEW_STATE_LIMITS.maxPixelValue)
    const collapsed = sanitizeCollapsedState(raw.collapsed)
    if (sectionKey === undefined || sectionOffset === undefined || scrollTop === undefined) {
      return undefined
    }
    let fallbackKeys: string[] | undefined
    if (Array.isArray(raw.fallbackKeys)) {
      const list: string[] = []
      for (const item of raw.fallbackKeys) {
        if (list.length >= TAB_VIEW_STATE_LIMITS.maxFallbackKeys) {
          break
        }
        const key = boundedString(item, TAB_VIEW_STATE_LIMITS.maxIdLength)
        if (key !== undefined) {
          list.push(key)
        }
      }
      if (list.length > 0) {
        fallbackKeys = list
      }
    }
    const combined: CombinedDiffTabViewAnchor = {
      kind: 'combined-diff',
      sectionKey,
      ...(fallbackKeys ? { fallbackKeys } : {}),
      sectionOffset,
      scrollTop,
      ...(collapsed ? { collapsed } : {})
    }
    return combined
  }
  if (raw.kind === 'markdown') {
    const headingSlug = boundedString(raw.headingSlug, TAB_VIEW_STATE_LIMITS.maxIdLength)
    const headingOccurrence = boundedInt(
      raw.headingOccurrence,
      0,
      TAB_VIEW_STATE_LIMITS.maxLineNumber
    )
    const sourceLine = boundedInt(raw.sourceLine, 1, TAB_VIEW_STATE_LIMITS.maxLineNumber)
    const sourceEndLine = boundedInt(raw.sourceEndLine, 1, TAB_VIEW_STATE_LIMITS.maxLineNumber)
    const blockOffset = boundedFinite(
      raw.blockOffset,
      TAB_VIEW_STATE_LIMITS.minDeltaTop,
      TAB_VIEW_STATE_LIMITS.maxPixelValue
    )
    const scrollFraction = boundedFinite(raw.scrollFraction, 0, 1)
    const scrollTop = boundedFinite(raw.scrollTop, 0, TAB_VIEW_STATE_LIMITS.maxPixelValue)
    if (
      headingSlug === undefined &&
      sourceLine === undefined &&
      scrollFraction === undefined &&
      scrollTop === undefined
    ) {
      return undefined
    }
    const md: MarkdownTabViewAnchor = {
      kind: 'markdown',
      ...(headingSlug !== undefined ? { headingSlug } : {}),
      ...(headingSlug !== undefined && headingOccurrence !== undefined
        ? { headingOccurrence }
        : {}),
      ...(sourceLine !== undefined ? { sourceLine } : {}),
      ...(sourceLine !== undefined && sourceEndLine !== undefined && sourceEndLine >= sourceLine
        ? { sourceEndLine }
        : {}),
      ...(blockOffset !== undefined ? { blockOffset } : {}),
      ...(scrollFraction !== undefined ? { scrollFraction } : {}),
      ...(scrollTop !== undefined ? { scrollTop } : {})
    }
    return md
  }
  return undefined
}
