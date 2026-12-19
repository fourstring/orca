import { filePreviewForPath } from '../../../../../shared/file-preview/file-preview-kind'
import { isSvgFilePath } from '../../../../../shared/file-preview/svg-document'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import type { InlineChatSurfaceKind } from '@/store/slices/inline-chat/store-types'

const ALLOWED_INLINE_CHAT_OPEN_FILE_MODES = new Set<OpenFile['mode']>([
  'edit',
  'diff',
  'markdown-preview'
])

export type ResolveInlineChatOpenFileResult =
  | { readonly kind: 'matched'; readonly openFile: OpenFile }
  | { readonly kind: 'none' }
  | { readonly kind: 'rejected' }

export function isBinaryPreviewPathForInlineChat(filePath: string): boolean {
  return filePreviewForPath(filePath) !== null && !isSvgFilePath(filePath)
}

export function isOpenFileEligibleForInlineChat(file: OpenFile): boolean {
  if (!ALLOWED_INLINE_CHAT_OPEN_FILE_MODES.has(file.mode)) {
    return false
  }
  if (
    file.isUntitled === true ||
    Boolean(file.externalSshTargetId) ||
    Boolean(file.terminalArtifactGrantId) ||
    ('lspExternalDefinitionToken' in file && Boolean(file.lspExternalDefinitionToken)) ||
    file.csvPreviewOnly === true ||
    file.liveTail === true ||
    Boolean(file.conflict)
  ) {
    return false
  }
  return !isBinaryPreviewPathForInlineChat(file.filePath)
}

function matchesOwner(
  file: OpenFile,
  worktreeId: string,
  runtimeEnvironmentId: string | null | undefined,
  matchesHost?: (file: OpenFile) => boolean
): boolean {
  if (file.worktreeId !== worktreeId) {
    return false
  }
  if (
    runtimeEnvironmentId !== undefined &&
    (file.runtimeEnvironmentId ?? null) !== (runtimeEnvironmentId ?? null)
  ) {
    return false
  }
  return matchesHost ? matchesHost(file) : true
}

function matchesConflictReviewEntry(file: OpenFile, relativePath: string): boolean {
  return (
    file.mode === 'conflict-review' &&
    Boolean(file.conflictReview?.entries.some((entry) => entry.path === relativePath))
  )
}

function isExactDiffMatch(
  file: OpenFile,
  relativePath: string,
  side: 'original' | 'modified'
): boolean {
  if (file.mode !== 'diff' || file.diffSource?.startsWith('combined-')) {
    return false
  }
  return (
    file.relativePath === relativePath ||
    (side === 'original' && file.branchOldPath === relativePath)
  )
}

function isCombinedDiffMatch(file: OpenFile): boolean {
  return file.mode === 'diff' && Boolean(file.diffSource?.startsWith('combined-'))
}

function matchesExplicitSurfaceAndPath(
  file: OpenFile,
  relativePath: string,
  side: 'original' | 'modified' | undefined,
  defaultSurfaceKind: InlineChatSurfaceKind | undefined
): boolean {
  if (file.mode === 'conflict-review') {
    return false
  }
  if (side !== undefined) {
    if (file.mode === 'diff') {
      return isCombinedDiffMatch(file) || isExactDiffMatch(file, relativePath, side)
    }
    if (file.mode === 'edit') {
      return file.relativePath === relativePath
    }
    return false
  }
  if (defaultSurfaceKind === 'markdown-preview') {
    if (file.mode === 'markdown-preview' || file.mode === 'edit') {
      return file.relativePath === relativePath
    }
    if (file.mode === 'diff') {
      return isExactDiffMatch(file, relativePath, 'modified')
    }
    return false
  }
  return (
    file.mode !== 'diff' && file.mode !== 'markdown-preview' && file.relativePath === relativePath
  )
}

function openFileSnapshotConflicts(live: OpenFile, explicit: OpenFile): boolean {
  return (
    live.id !== explicit.id ||
    live.worktreeId !== explicit.worktreeId ||
    live.mode !== explicit.mode ||
    live.relativePath !== explicit.relativePath ||
    (live.runtimeEnvironmentId ?? null) !== (explicit.runtimeEnvironmentId ?? null)
  )
}

function resolveUniqueCandidate(candidates: readonly OpenFile[]): ResolveInlineChatOpenFileResult {
  if (candidates.length === 0) {
    return { kind: 'none' }
  }
  if (candidates.length > 1) {
    return { kind: 'rejected' }
  }
  return { kind: 'matched', openFile: candidates[0] }
}

/**
 * Resolve the owning `OpenFile` without global `activeFile` or first-sibling guesses.
 * Explicit IDs/snapshots must exist in `openFiles` and agree on owner/surface/path;
 * unqualified lookups fail closed on ambiguity, host mismatches, or any matching conflict-review tab.
 */
export function resolveMatchingOpenFileForInlineChat(args: {
  readonly openFiles: readonly OpenFile[]
  readonly worktreeId: string
  readonly relativePath: string
  readonly side: 'original' | 'modified' | undefined
  readonly defaultSurfaceKind?: InlineChatSurfaceKind
  readonly runtimeEnvironmentId?: string | null
  readonly matchesHost?: (file: OpenFile) => boolean
  readonly explicitOpenFile?: OpenFile | null
  readonly explicitFileId?: string | null
}): ResolveInlineChatOpenFileResult {
  const worktreeId = args.worktreeId.trim()
  if (worktreeId.length === 0) {
    return { kind: 'rejected' }
  }

  const hasExplicitOpenFile = args.explicitOpenFile !== undefined && args.explicitOpenFile !== null
  const explicitFileId = args.explicitFileId?.trim() || null
  if (args.explicitFileId !== undefined && args.explicitFileId !== null && !explicitFileId) {
    return { kind: 'rejected' }
  }
  if (hasExplicitOpenFile && explicitFileId && args.explicitOpenFile!.id !== explicitFileId) {
    return { kind: 'rejected' }
  }

  if (hasExplicitOpenFile || explicitFileId) {
    const targetId = explicitFileId ?? args.explicitOpenFile!.id
    const liveFile = args.openFiles.find((file) => file.id === targetId) ?? null
    if (!liveFile) {
      return { kind: 'rejected' }
    }
    if (hasExplicitOpenFile && openFileSnapshotConflicts(liveFile, args.explicitOpenFile!)) {
      return { kind: 'rejected' }
    }
    if (
      !matchesOwner(liveFile, worktreeId, args.runtimeEnvironmentId, args.matchesHost) ||
      !matchesExplicitSurfaceAndPath(
        liveFile,
        args.relativePath,
        args.side,
        args.defaultSurfaceKind
      )
    ) {
      return { kind: 'rejected' }
    }
    return { kind: 'matched', openFile: liveFile }
  }

  const ownerFiles = args.openFiles.filter((file) =>
    matchesOwner(file, worktreeId, args.runtimeEnvironmentId, args.matchesHost)
  )
  // Keep conflict-review excluded regardless of which tab is currently active.
  if (ownerFiles.some((file) => matchesConflictReviewEntry(file, args.relativePath))) {
    return { kind: 'rejected' }
  }

  if (args.side !== undefined) {
    const diffCandidates = ownerFiles.filter(
      (file) =>
        isExactDiffMatch(file, args.relativePath, args.side!) ||
        isCombinedDiffMatch(file) ||
        (file.mode !== 'diff' &&
          file.mode !== 'markdown-preview' &&
          file.relativePath === args.relativePath)
    )
    return resolveUniqueCandidate(diffCandidates)
  }

  if (args.defaultSurfaceKind === 'markdown-preview') {
    // Unqualified preview must never inherit a sibling diff/commit tab.
    if (ownerFiles.some((file) => isExactDiffMatch(file, args.relativePath, 'modified'))) {
      return { kind: 'rejected' }
    }
    const previewCandidates = ownerFiles.filter(
      (file) => file.mode !== 'diff' && file.relativePath === args.relativePath
    )
    if (previewCandidates.length === 2) {
      const previewTab = previewCandidates.find((file) => file.mode === 'markdown-preview')
      const editTab = previewCandidates.find((file) => file.mode === 'edit')
      if (previewTab && editTab && previewTab.markdownPreviewSourceFileId === editTab.id) {
        return { kind: 'matched', openFile: previewTab }
      }
    }
    return resolveUniqueCandidate(previewCandidates)
  }

  // Non-diff edit/rich surfaces must never cross-attach onto sibling diff or preview tabs.
  const editOrBlockedCandidates = ownerFiles.filter(
    (file) =>
      file.mode !== 'diff' &&
      file.mode !== 'markdown-preview' &&
      file.relativePath === args.relativePath
  )
  return resolveUniqueCandidate(editOrBlockedCandidates)
}
