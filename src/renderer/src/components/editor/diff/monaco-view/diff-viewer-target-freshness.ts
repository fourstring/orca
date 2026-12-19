import { hasBareCarriageReturn } from '../../../../../../shared/inline-chat/inline-chat-path-validation'
import {
  resolveInlineChatSelectionEligibility,
  resolveVerifiedInlineChatHostId,
  type InlineChatEligibilityStoreState
} from '@/components/editor/agent-selection/inline-chat-selection-eligibility'
import {
  fileRepositoryHead,
  resolveStatusRenameOldPaths
} from '../../agent-selection/inline-chat-view-target-derivation'
import {
  publishedIndexOid,
  type DiffContent,
  type FileContent
} from '@/components/editor/loading/editor-panel-content-types'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { serializeInlineChatViewTargetKey } from '@/store/slices/inline-chat/store-keys'
import type { DIFF_SOURCE_KEY_STORE_FIELDS } from '@/store/slices/inline-chat/inline-chat-store-field-lists'
import {
  isStaleLiveDraftWithinByteLimit,
  type DiffContentTargetFreshness,
  type StaleDraftByteLimitCache
} from './diff-viewer-props'

export type ChangesModeModifiedSource =
  | { readonly kind: 'edit-buffer'; readonly content: string }
  | { readonly kind: 'diff-modified'; readonly content: string }
  | { readonly kind: 'file-content'; readonly content: string | null }

const EMPTY_FRESHNESS: DiffContentTargetFreshness = {
  loadFailed: false,
  originalStale: false,
  modifiedStale: false,
  originalDisabled: false,
  modifiedDisabled: false,
  modifiedBaselineTrusted: false,
  modifiedRequiresProvenLiveDraft: false,
  chosenModifiedBaselineText: null
}

const LOAD_FAILED_FRESHNESS: DiffContentTargetFreshness = {
  ...EMPTY_FRESHNESS,
  loadFailed: true,
  originalDisabled: true,
  modifiedDisabled: true
}

const initialTargetsByDiffContent = new WeakMap<
  DiffContent,
  { readonly fileId: string; readonly origKey: string | null; readonly modKey: string | null }
>()

export function resolveChangesModeModifiedSource(args: {
  readonly activeFile: Pick<OpenFile, 'lastKnownDiskSignature'>
  readonly diffContent: Extract<DiffContent, { kind: 'text' }>
  readonly fileContent: FileContent | undefined
  readonly editBuffer: string | undefined
}): { readonly source: ChangesModeModifiedSource; readonly isCurrentDecodedFile: boolean } {
  const isCurrentDecodedFile =
    !args.diffContent.modifiedFromCommit &&
    args.diffContent.modifiedUtf8DiskSignature !== undefined &&
    args.diffContent.modifiedUtf8DiskSignature === args.activeFile.lastKnownDiskSignature
  if (args.editBuffer !== undefined) {
    return { source: { kind: 'edit-buffer', content: args.editBuffer }, isCurrentDecodedFile }
  }
  if (isCurrentDecodedFile) {
    return {
      source: { kind: 'diff-modified', content: args.diffContent.modifiedContent },
      isCurrentDecodedFile
    }
  }
  const fc = args.fileContent
  const content = fc && !fc.isBinary && !fc.loadError ? fc.content : null
  return { source: { kind: 'file-content', content }, isCurrentDecodedFile }
}

function resolveDiffSideEligibility(
  state: InlineChatEligibilityStoreState,
  openFile: OpenFile,
  side: 'original' | 'modified',
  fileRepoHeadSha?: string
) {
  const surfaceKind = side === 'original' ? 'monaco-diff-original' : 'monaco-diff-modified'
  const oldPath = openFile.diffSource === 'unstaged' ? undefined : openFile.branchOldPath
  const original = side === 'original' && openFile.mode === 'diff'
  return resolveInlineChatSelectionEligibility({
    state,
    relativePath: (original && oldPath) || openFile.relativePath,
    worktreeId: openFile.worktreeId,
    side,
    defaultSurfaceKind: surfaceKind,
    context: {
      openFile,
      fileRepoHeadSha,
      fileId: openFile.id,
      runtimeEnvironmentId: openFile.runtimeEnvironmentId,
      surfaceKind
    }
  })
}

export type DiffReadSourceKeyStoreState = Pick<
  InlineChatEligibilityStoreState,
  (typeof DIFF_SOURCE_KEY_STORE_FIELDS)[number] | 'getKnownWorktreeById'
>

export function diffOriginalOldPath(state: DiffReadSourceKeyStoreState, file: OpenFile) {
  if (file.mode !== 'edit') {
    return file.branchOldPath ?? null
  }
  const host = resolveVerifiedInlineChatHostId(state, file.worktreeId, file)
  return host
    ? resolveStatusRenameOldPaths(state, file.worktreeId, host, file.relativePath)
        .workingTreeOldPath
    : null
}

export const diffReadSourceKey = (
  state: DiffReadSourceKeyStoreState,
  file: OpenFile,
  oldPath = diffOriginalOldPath(state, file)
) =>
  JSON.stringify([
    file.worktreeId,
    resolveVerifiedInlineChatHostId(state, file.worktreeId, file),
    file.runtimeEnvironmentId,
    file.filePath,
    file.relativePath,
    oldPath
  ])

export function readHostVerifiedHeadShaForOpenFile(
  state: InlineChatEligibilityStoreState,
  openFile: OpenFile
): string | null {
  const target = resolveDiffSideEligibility(state, openFile, 'original')?.viewTarget
  return !target || target.kind === 'folder'
    ? null
    : target.kind === 'commit'
      ? target.commitSha
      : target.headSha
}

/**
 * Determine whether loaded diff/file content matches current original/modified view targets.
 * Evaluates chosen modified source provenance in Changes mode and rejects stale baselines
 * unless a separately proven matching live draft (<= 1 MiB) qualifies.
 */
export function resolveDiffContentTargetFreshness(args: {
  readonly state: InlineChatEligibilityStoreState
  readonly openFile: OpenFile
  readonly diffContent: DiffContent | undefined
  readonly fileContent?: FileContent | undefined
  readonly isChangesMode?: boolean
  readonly hasEditBuffer?: boolean
  readonly staleLiveDraft?: string | undefined
  readonly draftLimitCache?: StaleDraftByteLimitCache
}): DiffContentTargetFreshness {
  const { state, openFile, diffContent, fileContent, isChangesMode = false } = args
  const { hasEditBuffer, staleLiveDraft, draftLimitCache } = args
  if (!diffContent) {
    return EMPTY_FRESHNESS
  }
  const hasErr = (e?: string) => typeof e === 'string' && e.length > 0
  if (hasErr(diffContent.loadError) || (isChangesMode && hasErr(fileContent?.loadError))) {
    return LOAD_FAILED_FRESHNESS
  }
  const innerHead = fileRepositoryHead(diffContent, openFile.relativePath)
  const origElig = resolveDiffSideEligibility(state, openFile, 'original', innerHead)
  const modElig = resolveDiffSideEligibility(state, openFile, 'modified', innerHead)
  const currentOrigKey = origElig ? serializeInlineChatViewTargetKey(origElig.viewTarget) : null
  const currentModKey = modElig ? serializeInlineChatViewTargetKey(modElig.viewTarget) : null
  const origTarget = origElig?.viewTarget
  const currentHeadSha =
    origTarget?.kind === 'commit'
      ? origTarget.commitSha
      : origTarget?.kind === 'index' || origTarget?.kind === 'working-tree'
        ? origTarget.headSha
        : null

  let initial = initialTargetsByDiffContent.get(diffContent)
  if (!initial || initial.fileId !== openFile.id) {
    const headSha = diffContent.loadedHeadSha
    const provenHead = headSha && (openFile.mode === 'edit' || openFile.diffSource === 'staged')
    initial = {
      fileId: openFile.id,
      origKey: provenHead
        ? serializeInlineChatViewTargetKey({ kind: 'commit', commitSha: headSha })
        : currentOrigKey,
      modKey:
        provenHead && openFile.diffSource === 'staged'
          ? serializeInlineChatViewTargetKey({ kind: 'index', headSha })
          : currentModKey
    }
    initialTargetsByDiffContent.set(diffContent, initial)
  }

  const usesDynamicHead =
    openFile.mode === 'edit' ||
    openFile.diffSource === 'staged' ||
    openFile.diffSource === 'unstaged'
  const pathMismatch =
    Boolean(diffContent.submoduleRoot && !innerHead) ||
    (diffContent.loadedSourceKey !== undefined &&
      diffContent.loadedSourceKey !== diffReadSourceKey(state, openFile)) ||
    (diffContent.loadedRelativePath !== undefined &&
      diffContent.loadedRelativePath !== openFile.relativePath) ||
    (diffContent.loadedOldPath !== undefined &&
      diffContent.loadedOldPath !== diffOriginalOldPath(state, openFile))
  const loadedHeadMismatch =
    usesDynamicHead &&
    diffContent.loadedHeadSha !== undefined &&
    currentHeadSha !== null &&
    diffContent.loadedHeadSha !== currentHeadSha
  const origKeyDrifted =
    initial.origKey !== null && currentOrigKey !== null && initial.origKey !== currentOrigKey
  const modKeyDrifted =
    initial.modKey !== null && currentModKey !== null && initial.modKey !== currentModKey

  const isText = diffContent.kind === 'text'
  const originalBareCr = isText && hasBareCarriageReturn(diffContent.originalContent)
  const modifiedBareCr = isText && hasBareCarriageReturn(diffContent.modifiedContent)
  const isStaleFlag = diffContent.isStale === true
  const indexStale =
    !diffContent.indexOid ||
    diffContent.indexOid !== publishedIndexOid(state, openFile, openFile.relativePath)
  const originalStale =
    diffContent.originalTransformed === true ||
    originalBareCr ||
    isStaleFlag ||
    pathMismatch ||
    loadedHeadMismatch ||
    origKeyDrifted ||
    (origTarget?.kind === 'index' && indexStale)
  const liveDraft = staleLiveDraft ?? modElig?.liveText
  const checkProvenLiveDraft = (): boolean =>
    modElig !== null &&
    (modElig.viewTarget.kind === 'working-tree' || modElig.viewTarget.kind === 'folder') &&
    isStaleLiveDraftWithinByteLimit(liveDraft, draftLimitCache)

  let modifiedStale = false
  let modifiedBaselineTrusted = true
  let modifiedRequiresProvenLiveDraft = false
  let chosenModifiedBaselineText: string | null = isText ? diffContent.modifiedContent : null

  const fallbackToProvenDraft = (): void => {
    modifiedBaselineTrusted = false
    chosenModifiedBaselineText = null
    modifiedRequiresProvenLiveDraft = checkProvenLiveDraft()
    modifiedStale = !modifiedRequiresProvenLiveDraft
  }

  if (pathMismatch) {
    modifiedStale = true
    modifiedBaselineTrusted = false
    chosenModifiedBaselineText = null
  } else if (isChangesMode && isText) {
    const fileFresh =
      fileContent !== undefined &&
      !fileContent.isBinary &&
      !fileContent.loadError &&
      fileContent.isStale !== true &&
      !hasBareCarriageReturn(fileContent.content)
    const { source, isCurrentDecodedFile } = resolveChangesModeModifiedSource({
      activeFile: openFile,
      diffContent,
      fileContent,
      editBuffer: hasEditBuffer === false ? undefined : liveDraft
    })
    if (
      (source.kind === 'diff-modified' ||
        (source.kind === 'edit-buffer' && isCurrentDecodedFile)) &&
      !isStaleFlag &&
      !modifiedBareCr
    ) {
      chosenModifiedBaselineText = diffContent.modifiedContent
    } else if (
      (source.kind === 'file-content' || source.kind === 'edit-buffer') &&
      fileFresh &&
      fileContent
    ) {
      chosenModifiedBaselineText = fileContent.content
    } else {
      fallbackToProvenDraft()
    }
  } else if (
    openFile.diffSource === 'staged' ||
    openFile.diffSource === 'commit' ||
    openFile.diffSource === 'branch'
  ) {
    modifiedStale =
      isStaleFlag ||
      modKeyDrifted ||
      modifiedBareCr ||
      (openFile.diffSource === 'staged' && (loadedHeadMismatch || indexStale))
    modifiedBaselineTrusted = !modifiedStale
    chosenModifiedBaselineText = modifiedBaselineTrusted ? chosenModifiedBaselineText : null
  } else if (isStaleFlag || modifiedBareCr) {
    fallbackToProvenDraft()
  }

  return {
    loadFailed: false,
    originalStale,
    modifiedStale,
    originalDisabled: originalStale,
    modifiedDisabled: modifiedStale,
    modifiedBaselineTrusted,
    modifiedRequiresProvenLiveDraft,
    chosenModifiedBaselineText
  }
}
