import type { Dispatch, MutableRefObject, SetStateAction } from 'react'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import type { EditorPanelContentLoadOptions } from '../external-changes/useEditorPanelExternalContentEvents'
import type { GitDiffResult } from '../../../../../shared/git/diff/git-diff-compare-types'
import type { CsvFilePreview } from '../csv/preview/csv-file-content'
import type { RuntimeFileReadArgs } from '@/runtime/files/runtime-file-client-types'
import type {
  GitStatusEntry,
  GitDiffReadProof
} from '../../../../../shared/git/status/git-status-types'
import type { GitBranchChangeEntry } from '../../../../../shared/git/diff/git-diff-compare-types'
import type { DiffSection } from '../diff/sections/diff-section-types'
import {
  resolveVerifiedInlineChatHostId,
  type InlineChatEligibilityStoreState
} from '../agent-selection/inline-chat-selection-eligibility'
import {
  deriveCombinedSectionTarget,
  fileRepositoryHead,
  isSoleOwnerWorktreeForHost,
  normalizeValidGitCommitSha
} from '../agent-selection/inline-chat-view-target-derivation'
import { hasBareCarriageReturn } from '../../../../../shared/inline-chat/inline-chat-path-validation'
import { buildCombinedGitStatusSnapshot } from '../combined-diff/resolve-changes/combined-diff-git-status-signature'
import { getRuntimeEnvironmentRegistration } from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import { resolveInlineChatRpcTarget } from '@/runtime/inline-chat/inline-chat-rpc-target'

/** Transient owner hydration/connection failure; retry instead of reading remote paths locally and latching access errors. */
export const WORKTREE_OWNER_NOT_READY_ERROR =
  'Connecting to the remote host… retrying once the workspace is ready.'

/** Show after connection retry exhaustion; explicit Retry starts a fresh budget. */
export const WORKTREE_OWNER_UNREACHABLE_ERROR =
  "Couldn't reach the remote host. Check the connection, then retry."

/** Selector failure means unresolved ownership, never proven deletion: cold scans, removed repos and unregistered folder workspaces share this code. Bound retries and show a terminal error without closing the tab. */
export const WORKTREE_HOST_SELECTOR_NOT_FOUND_CODE = 'selector_not_found'

/** Namespaced terminal sentinel after selector retries expire; localize by code and leave draft-aware closing to the tab strip. */
export const WORKTREE_HOST_UNRESOLVED_CODE = 'editor_host_workspace_unresolved'

/** English fallback for `loadError` alongside the code above; the error view localizes it by code. */
export const WORKTREE_HOST_UNRESOLVED_ERROR =
  "The host couldn't find this file's workspace. It may have been removed, or the host may not know about it yet. Retry, or close this tab from the tab strip."

export type ReloadContentOptions = {
  wakeWslDistro?: boolean
  /** Skip a file that is no longer failed, such as one already reloaded when its host answered. */
  onlyIfFailed?: boolean
}

/** A user's Retry may boot a stopped WSL distro. */
export const USER_RETRY: ReloadContentOptions = { wakeWslDistro: true }
/** After Start: the host is already up, and the editor's retry may have reloaded the file. */
export const HOST_STARTED: ReloadContentOptions = { onlyIfFailed: true }

export type FileContent = {
  mediaUrl?: string
  size?: number
  csvPreview?: CsvFilePreview
  content: string
  isBinary: boolean
  isImage?: boolean
  mimeType?: string
  fileIdentity?: string
  /** The grant that served a host file outside every workspace, renewed or minted by the read. */
  terminalArtifactGrantId?: string
  /** This copy can't be saved where it was read from, such as a file larger than its grant saves. */
  readOnly?: true
  loadError?: string
  /** Machine code from a runtime RPC failure; `loadError` alone may be prose (#21041). */
  loadErrorCode?: string
  /** Superseded by an external change; still rendered until the lazy reload lands. */
  isStale?: boolean
  /** How the loader reached the file, so a binary custom editor can page its bytes from the same host. */
  byteSource?: RuntimeFileReadArgs
}

export type DiffContent = GitDiffResult &
  GitDiffReadProof & {
    combinedSource?: CombinedSectionSource
    encodingKey?: string
    /** Set when the diff read failed; the cache must not keep it. */
    loadError?: string
    /** Superseded by an external change; still rendered until the lazy reload lands. */
    isStale?: boolean
    /** Host-verified HEAD SHA observed when this diff snapshot was loaded (for inline-chat freshness). */
    loadedHeadSha?: string | null
    /** Repo-relative path and optional old path captured when this diff snapshot was loaded. */
    loadedRelativePath?: string
    loadedOldPath?: string | null
    loadedSourceKey?: string
  }

type CombinedSectionSource = NonNullable<ReturnType<typeof captureCombinedSectionSource>> & {
  fileRepoHeadSha?: string
  indexOid: string | null
  loadedHeadSha: string | null
  modifiedUnmappable?: boolean
  generation: symbol
}

const statusSignatures = new WeakMap<readonly GitStatusEntry[], ReadonlyMap<string, string>>()

function statusForPath(status: readonly GitStatusEntry[] | undefined, path: string) {
  if (!status?.length) {
    return null
  }
  let signatures = statusSignatures.get(status)
  if (!signatures) {
    const diskEntries = status
      .filter((entry) => entry.area !== 'staged')
      .map(({ indexOid: _indexOid, ...entry }) => entry)
    signatures = buildCombinedGitStatusSnapshot(diskEntries, diskEntries).pathSignatures
    statusSignatures.set(status, signatures)
  }
  return signatures.get(path) ?? null
}

const indexByStatus = new WeakMap<readonly GitStatusEntry[], Map<string, string | null>>()

export function publishedIndexOid(
  state: InlineChatEligibilityStoreState,
  file: OpenFile,
  path: string,
  status = state.gitStatusByWorktree?.[file.worktreeId]
): string | null {
  const host = resolveVerifiedInlineChatHostId(state, file.worktreeId, file)
  if (!status || !host || !isSoleOwnerWorktreeForHost(state, file.worktreeId, host)) {
    return null
  }
  let index = indexByStatus.get(status)
  if (!index) {
    index = new Map()
    for (const entry of status) {
      if (entry.area === 'untracked') {
        continue
      }
      const oid = normalizeValidGitCommitSha(entry.indexOid)
      index.set(entry.path, index.has(entry.path) && index.get(entry.path) !== oid ? null : oid)
    }
    indexByStatus.set(status, index)
  }
  return index.get(path) ?? null
}

export function captureCombinedSectionSource(
  state: InlineChatEligibilityStoreState,
  file: OpenFile,
  entry: GitStatusEntry | GitBranchChangeEntry | DiffSection,
  status = state.gitStatusByWorktree?.[file.worktreeId]
) {
  const hostId = resolveVerifiedInlineChatHostId(state, file.worktreeId, file)
  const target = hostId && resolveInlineChatRpcTarget(hostId)
  const pairing =
    target?.kind === 'environment' ? getRuntimeEnvironmentRegistration(target.environmentId) : null
  const area = 'area' in entry ? entry.area : undefined
  const original = deriveCombinedSectionTarget(state, file, 'original', area)
  const modified = deriveCombinedSectionTarget(state, file, 'modified', area)
  if (!hostId || !modified || pairing === undefined) {
    return null
  }
  const identity = JSON.stringify([
    hostId,
    file.worktreeId,
    file.diffSource,
    area,
    entry.path,
    entry.oldPath
  ])
  const disk = area && area !== 'staged' ? statusForPath(status, entry.path) : null
  const statusOid = area ? publishedIndexOid(state, file, entry.path, status) : null
  const revision = JSON.stringify([identity, original, modified, disk, statusOid])
  return {
    hostId,
    pairing,
    identity,
    revision,
    original,
    modified,
    statusOid,
    disk,
    area,
    path: entry.path,
    oldPath: entry.oldPath
  }
}

type CapturedSource = ReturnType<typeof captureCombinedSectionSource>

export function stampCombinedDiffResult(
  result: GitDiffResult & GitDiffReadProof,
  before: CapturedSource,
  after: CapturedSource
): DiffContent {
  if (
    result.kind !== 'text' ||
    !before ||
    before.revision !== after?.revision ||
    before.pairing !== after.pairing
  ) {
    return result
  }
  const originalUnmappable = hasBareCarriageReturn(result.originalContent)
  const modifiedUnmappable = hasBareCarriageReturn(result.modifiedContent)
  const loadedHeadSha = normalizeValidGitCommitSha(result.headSha)
  const staged = before.area === 'staged'
  const indexOid = (staged ? modifiedUnmappable : originalUnmappable)
    ? null
    : normalizeValidGitCommitSha(result.indexOid)
  const fileRepoHeadSha = fileRepositoryHead(result, before.path)
  const original = originalUnmappable
    ? null
    : staged
      ? loadedHeadSha && !result.originalTransformed
        ? { kind: 'commit' as const, commitSha: loadedHeadSha }
        : null
      : before.original
  const modified = staged ? { kind: 'index' as const, headSha: loadedHeadSha } : before.modified
  return {
    ...result,
    combinedSource: {
      ...before,
      original,
      modified,
      loadedHeadSha,
      fileRepoHeadSha,
      indexOid,
      modifiedUnmappable,
      generation: Symbol('section')
    }
  }
}

export function readCombinedSectionSource(section: DiffSection, current: CapturedSource) {
  const result: DiffContent | null = section.diffResult
  const loaded = result?.combinedSource
  if (
    !loaded ||
    !current ||
    loaded.identity !== current.identity ||
    loaded.pairing !== current.pairing
  ) {
    return null
  }
  const indexStale = !loaded.indexOid || loaded.indexOid !== current.statusOid
  const original =
    loaded.original?.kind === 'index'
      ? indexStale || current.original?.kind !== 'index'
        ? null
        : current.original
      : loaded.original
  if (loaded.modified.kind !== current.modified.kind) {
    return null
  }
  const stale =
    loaded.modifiedUnmappable === true ||
    (loaded.modified.kind === 'index'
      ? indexStale ||
        current.modified.kind !== 'index' ||
        loaded.loadedHeadSha !== current.modified.headSha
      : loaded.disk !== current.disk || section.saveConflict === true)
  return {
    ...loaded,
    stale,
    original,
    modified:
      loaded.modified.kind === 'working-tree'
        ? loaded.fileRepoHeadSha
          ? { ...loaded.modified, headSha: loaded.fileRepoHeadSha }
          : current.modified
        : loaded.modified
  }
}

export function sameCombinedSectionSource(previous: DiffContent | null, next: DiffContent) {
  const left = previous?.combinedSource
  const right = next.combinedSource
  return (
    left?.revision === right?.revision &&
    left?.pairing === right?.pairing &&
    left?.loadedHeadSha === right?.loadedHeadSha &&
    left?.indexOid === right?.indexOid &&
    left?.modifiedUnmappable === right?.modifiedUnmappable
  )
}

export type OutstandingDiffRead = {
  sourceKey?: string
  generation: number
  encodingKey?: string
}

export type InFlightContentRead<T> = {
  externalEventGeneration?: number
  promise: Promise<T>
}

export type EditorPanelFileContentLoader = (
  filePath: string,
  id: string,
  worktreeId?: string,
  relativePath?: string,
  options?: EditorPanelContentLoadOptions
) => Promise<void>

export type UseEditorPanelFileContentLoaderParams = {
  fileLoadRetryAttemptsRef: MutableRefObject<Record<string, number>>
  fileReadGenerationCounterRef: MutableRefObject<number>
  fileReadGenerationRef: MutableRefObject<Record<string, number>>
  openFilesRef: MutableRefObject<OpenFile[]>
  outstandingFileReadsRef: MutableRefObject<Record<string, number>>
  setFileContents: Dispatch<SetStateAction<Record<string, FileContent>>>
}
