import {
  countLinesEmptyAsZeroUpToLimit,
  MAX_RENDERED_DIFF_COMBINED_CHARACTERS,
  MAX_RENDERED_DIFF_LINES_PER_SIDE
} from '../../../../shared/source-control/diff/large-diff-render-limit'
import type { StaleDraftByteLimitCache } from '@/components/editor/diff/monaco-view/diff-viewer-props'
import type {
  DiffContent,
  FileContent
} from '@/components/editor/loading/editor-panel-content-types'
import type { OpenFile } from '@/store/slices/editor/types/open-file'

export {
  buildDrawerTargetGenerationKey,
  doesFloatingWindowBelongToSameDrawerOwner,
  guardMatchingFloatingWindowForLargeDiffLimit,
  type InlineChatDrawerFloatingOwnerMatcher
} from './inline-chat-drawer-floating-guard'

export type InlineChatDiffLimitState = 'unrestricted' | 'limited' | 'unknown'

type CachedDiffContentLineFlags = {
  original?: { readonly text: string; readonly exceeded: boolean }
  modified?: { readonly text: string; readonly exceeded: boolean }
}

const lineFlagsByDiffContent = new WeakMap<DiffContent, CachedDiffContentLineFlags>()

export type InlineChatDrawerDraftLimitCache = {
  fileId?: string
  lastVerifiedText?: string
  lastVerifiedState?: Exclude<InlineChatDiffLimitState, 'unknown'>
  utf8LimitCache?: StaleDraftByteLimitCache
}

export type ResolvedDrawerDiffLimit = {
  readonly state: InlineChatDiffLimitState
  readonly pendingDraftText: string | null
  readonly deferHostGuard: boolean
}

function exceedsLineLimitWithDiffCache(
  diffContent: DiffContent,
  side: 'original' | 'modified',
  text: string
): boolean {
  if (text.length < MAX_RENDERED_DIFF_LINES_PER_SIDE) {
    return false
  }
  let entry = lineFlagsByDiffContent.get(diffContent)
  if (!entry) {
    entry = {}
    lineFlagsByDiffContent.set(diffContent, entry)
  }
  const cached = entry[side]
  if (cached && cached.text === text) {
    return cached.exceeded
  }
  const exceeded = countLinesEmptyAsZeroUpToLimit(text, MAX_RENDERED_DIFF_LINES_PER_SIDE).exceeded
  entry[side] = { text, exceeded }
  return exceeded
}

const resolvedDiffLimit = (
  state: InlineChatDiffLimitState,
  pendingDraftText: string | null = null,
  deferHostGuard = false
): ResolvedDrawerDiffLimit => ({ state, pendingDraftText, deferHostGuard })

function classifyLineLimitForLiveDraft(
  fileId: string,
  text: string,
  cache: InlineChatDrawerDraftLimitCache | undefined,
  allowDeferredScan: boolean,
  settledDraftScanText: string | undefined
): ResolvedDrawerDiffLimit {
  if (cache && cache.fileId !== fileId) {
    cache.fileId = fileId
    cache.lastVerifiedText = undefined
    cache.lastVerifiedState = undefined
  }
  // Fewer than 120,000 characters cannot exceed 120,000 lines even if every character is a newline.
  if (text.length < MAX_RENDERED_DIFF_LINES_PER_SIDE) {
    if (cache) {
      cache.lastVerifiedText = text
      cache.lastVerifiedState = 'unrestricted'
    }
    return resolvedDiffLimit('unrestricted')
  }
  if (cache && cache.lastVerifiedText === text && cache.lastVerifiedState !== undefined) {
    return resolvedDiffLimit(cache.lastVerifiedState)
  }
  // Never guess 'unrestricted' from length delta; gate drawer mutations as 'unknown' until viewer/settle verifies.
  if (
    allowDeferredScan &&
    text !== settledDraftScanText &&
    cache &&
    cache.lastVerifiedText !== undefined
  ) {
    return resolvedDiffLimit('unknown', text, cache.lastVerifiedState !== 'limited')
  }
  const nextState: Exclude<InlineChatDiffLimitState, 'unknown'> = countLinesEmptyAsZeroUpToLimit(
    text,
    MAX_RENDERED_DIFF_LINES_PER_SIDE
  ).exceeded
    ? 'limited'
    : 'unrestricted'
  if (cache) {
    cache.lastVerifiedText = text
    cache.lastVerifiedState = nextState
  }
  return resolvedDiffLimit(nextState)
}

export function selectEffectiveDiffModifiedContent(
  activeFile: OpenFile,
  isChangesMode: boolean,
  diffContent: Extract<DiffContent, { kind: 'text' }>,
  fileContent: FileContent | undefined,
  liveText: string | undefined
): string {
  if (liveText !== undefined) {
    return liveText
  }
  if (activeFile.mode === 'diff' || !isChangesMode) {
    return diffContent.modifiedContent
  }
  const isCurrentDecodedFile =
    !diffContent.modifiedFromCommit &&
    diffContent.modifiedUtf8DiskSignature !== undefined &&
    diffContent.modifiedUtf8DiskSignature === activeFile.lastKnownDiskSignature
  if (!isCurrentDecodedFile && fileContent && !fileContent.isBinary && !fileContent.loadError) {
    return fileContent.content
  }
  return diffContent.modifiedContent
}

/**
 * Mirror `DiffViewer` / `EditorDiffFileSurface` / `ChangesModeView`'s effective render limit,
 * reusing an exact rendered `DiffViewer` classification when available, returning `'unknown'`
 * while diff bodies are missing/failed/unverified, and `'limited'` when either side exceeds limits.
 */
export function resolveEffectiveDrawerDiffLimitState(args: {
  readonly isDiffSurface: boolean
  readonly isChangesMode: boolean
  readonly activeFile: OpenFile
  readonly diffContent: DiffContent | undefined
  readonly fileContent: FileContent | undefined
  readonly liveText: string | undefined
  readonly draftLimitCache?: InlineChatDrawerDraftLimitCache
  readonly allowDeferredDraftScan?: boolean
  readonly settledDraftScanText?: string
  readonly viewerDiffLimitState?: Exclude<InlineChatDiffLimitState, 'unknown'> | null
}): ResolvedDrawerDiffLimit {
  const {
    isDiffSurface,
    isChangesMode,
    activeFile,
    diffContent,
    fileContent,
    liveText,
    draftLimitCache,
    allowDeferredDraftScan = false,
    settledDraftScanText,
    viewerDiffLimitState = null
  } = args
  if (!isDiffSurface) {
    return resolvedDiffLimit('unrestricted')
  }
  if (
    !diffContent ||
    (typeof diffContent.loadError === 'string' && diffContent.loadError.length > 0)
  ) {
    return resolvedDiffLimit('unknown')
  }
  if (diffContent.kind === 'binary') {
    return resolvedDiffLimit(diffContent.tooLarge === true ? 'limited' : 'unrestricted')
  }
  if (diffContent.largeDiffRenderLimit?.limited === true) {
    return resolvedDiffLimit('limited')
  }
  const effectiveModifiedContent = selectEffectiveDiffModifiedContent(
    activeFile,
    isChangesMode,
    diffContent,
    fileContent,
    liveText
  )
  if (viewerDiffLimitState === 'limited' || viewerDiffLimitState === 'unrestricted') {
    if (draftLimitCache) {
      draftLimitCache.fileId = activeFile.id
      draftLimitCache.lastVerifiedText = effectiveModifiedContent
      draftLimitCache.lastVerifiedState = viewerDiffLimitState
    }
    return resolvedDiffLimit(viewerDiffLimitState)
  }
  if (
    diffContent.originalContent.length + effectiveModifiedContent.length >
      MAX_RENDERED_DIFF_COMBINED_CHARACTERS ||
    exceedsLineLimitWithDiffCache(diffContent, 'original', diffContent.originalContent)
  ) {
    return resolvedDiffLimit('limited')
  }
  if (effectiveModifiedContent === diffContent.modifiedContent) {
    const nextState: Exclude<InlineChatDiffLimitState, 'unknown'> = exceedsLineLimitWithDiffCache(
      diffContent,
      'modified',
      effectiveModifiedContent
    )
      ? 'limited'
      : 'unrestricted'
    if (draftLimitCache) {
      draftLimitCache.fileId = activeFile.id
      draftLimitCache.lastVerifiedText = effectiveModifiedContent
      draftLimitCache.lastVerifiedState = nextState
    }
    return resolvedDiffLimit(nextState)
  }
  return classifyLineLimitForLiveDraft(
    activeFile.id,
    effectiveModifiedContent,
    draftLimitCache,
    allowDeferredDraftScan,
    settledDraftScanText
  )
}
