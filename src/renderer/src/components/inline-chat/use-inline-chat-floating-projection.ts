import { useLayoutEffect, useMemo, useSyncExternalStore } from 'react'
import { resolveEffectiveDirtySource } from '@/components/editor/agent-selection/inline-chat-effective-dirty-source'
import { resolveVerifiedInlineChatHostId } from '@/components/editor/agent-selection/inline-chat-selection-host-verification'
import { normalizeInlineChatWorktreeSelector } from '@/runtime/inline-chat/inline-chat-rpc-target'
import { useAppStore } from '@/store'
import {
  selectDetectedWorktreesByRepo,
  selectFolderWorkspaces,
  selectWorktreesByRepo
} from '@/store/workspaces/catalog/workspace-record-fields'
import {
  findInlineChatSource,
  inlineChatSourceKey,
  isCurrentInlineChatSection,
  registerInlineChatSources,
  subscribeInlineChatSources,
  type InlineChatDraftSource
} from '@/store/slices/inline-chat/inline-chat-draft-source'
import { normalizeInlineChatFileKeyPath } from '@/store/slices/inline-chat/inline-chat-store-keys'
import type {
  InlineChatFileResolutionEntry,
  InlineChatFloatingWindowState
} from '@/store/slices/inline-chat/inline-chat-store-types'
import { projectInlineChatAnchorsForBuffer } from './inline-chat-buffer-projection'
import { useDebouncedLiveBufferText } from './inline-chat-drawer-anchor-groups'
import type { InlineChatDrawerControllerParams } from './inline-chat-drawer-types'
import { matchesInlineChatDraftSource } from './inline-chat-submit-selection'
import { useInlineChatProjectionPairing } from './inline-chat-floating-workspace-path'

export function useInlineChatProjectionSource({
  fileRepoHeadSha,
  enabled = true,
  fileId,
  viewStateId,
  absoluteFilePath,
  filePath,
  hostId,
  worktree,
  worktreeId,
  primaryViewTarget,
  primarySurfaceKind,
  originalFilePath,
  originalViewTarget,
  originalSurfaceKind = 'monaco-diff-original',
  primaryTargetStale,
  primaryTargetLoadFailed,
  primaryAwaitingInitialBody,
  originalTargetLoadFailed,
  originalTargetStale,
  primaryBaselineKey,
  indexOid,
  originalBaselineKey,
  isLargeDiffLimited,
  isDiffLimitUnknown,
  sectionKey,
  baselineText
}: InlineChatDrawerControllerParams) {
  const scope = { hostId, worktree, fileId: fileId ?? null }
  const key = inlineChatSourceKey({
    ...scope,
    filePath,
    viewTarget: primaryViewTarget,
    surfaceKind: primarySurfaceKind
  })
  const originalKey =
    originalViewTarget?.kind === 'index'
      ? inlineChatSourceKey({
          ...scope,
          filePath: originalFilePath ?? filePath,
          viewTarget: originalViewTarget,
          surfaceKind: originalSurfaceKind
        })
      : null
  const ready = !primaryTargetStale && !primaryTargetLoadFailed && !primaryAwaitingInitialBody
  const originalReady = !originalTargetStale && !originalTargetLoadFailed
  const pairingRevision = useInlineChatProjectionPairing(hostId, fileId)
  useLayoutEffect(() => {
    if (
      !enabled ||
      isLargeDiffLimited ||
      isDiffLimitUnknown ||
      primaryViewTarget.kind === 'commit' ||
      primarySurfaceKind === 'monaco-diff-original' ||
      pairingRevision === null ||
      sectionKey ||
      !fileId ||
      normalizeInlineChatWorktreeSelector(worktreeId) !==
        normalizeInlineChatWorktreeSelector(worktree)
    ) {
      return
    }
    const state = useAppStore.getState()
    const file = state.openFiles.find(
      (item) => item.id === fileId && item.worktreeId === worktreeId
    )
    if (
      !file ||
      (absoluteFilePath && file.filePath !== absoluteFilePath) ||
      normalizeInlineChatFileKeyPath(file.relativePath) !==
        normalizeInlineChatFileKeyPath(filePath) ||
      resolveVerifiedInlineChatHostId(state, worktreeId, file) !== hostId
    ) {
      return
    }
    const owner = {
      fileRepoHeadSha,
      viewStateId: viewStateId ?? fileId,
      absolutePath: file.filePath,
      indexOid,
      pairingRevision
    }
    const indexKey = (baseline?: string | null) =>
      indexOid && baseline ? JSON.stringify([indexOid, baseline]) : undefined
    const mounted: InlineChatDraftSource[] = [
      {
        ...owner,
        key,
        surfaceKind: primarySurfaceKind,
        baselineText: ready ? (baselineText ?? undefined) : undefined,
        baselineKey: !ready
          ? undefined
          : primaryViewTarget.kind === 'index'
            ? indexKey(primaryBaselineKey)
            : primaryBaselineKey
      }
    ]
    if (originalKey) {
      mounted.push({
        ...owner,
        key: originalKey,
        surfaceKind: originalSurfaceKind,
        baselineKey: originalReady ? indexKey(originalBaselineKey) : undefined
      })
    }
    return registerInlineChatSources(mounted)
  }, [
    absoluteFilePath,
    fileRepoHeadSha,
    baselineText,
    enabled,
    fileId,
    filePath,
    hostId,
    key,
    originalKey,
    ready,
    originalReady,
    originalBaselineKey,
    originalSurfaceKind,
    primaryBaselineKey,
    indexOid,
    primaryViewTarget.kind,
    isLargeDiffLimited,
    isDiffLimitUnknown,
    pairingRevision,
    primarySurfaceKind,
    sectionKey,
    viewStateId,
    worktree,
    worktreeId
  ])
}

export function useInlineChatFloatingProjection(
  win: InlineChatFloatingWindowState,
  entry?: InlineChatFileResolutionEntry,
  editorTabId?: string,
  pairingRevision?: number
) {
  const { fileId, hostId, worktreeId, surfaceKind, viewTarget } = win
  const key = inlineChatSourceKey(win)
  const openFiles = useAppStore((state) => state.openFiles)
  const file = openFiles.find((item) => item.id === fileId && item.worktreeId === worktreeId)
  const repos = useAppStore((state) => state.repos)
  const worktreesByRepo = useAppStore(selectWorktreesByRepo)
  const detectedWorktreesByRepo = useAppStore(selectDetectedWorktreesByRepo)
  const folderWorkspaces = useAppStore(selectFolderWorkspaces)
  const projectGroups = useAppStore((state) => state.projectGroups)
  const runtimeEnvironments = useAppStore((state) => state.runtimeEnvironments)
  const runtimeEnvironmentCatalogHydrated = useAppStore(
    (state) => state.runtimeEnvironmentCatalogHydrated
  )
  const removedRuntimeEnvironmentIds = useAppStore((state) => state.removedRuntimeEnvironmentIds)
  const drafts = useAppStore((state) => state.editorDrafts)
  const bufferIds = useAppStore((state) => state.editorBufferIdOf)
  const viewIndex = useAppStore((state) => state.editorBufferViews)
  const currentSource = useSyncExternalStore(subscribeInlineChatSources, () =>
    findInlineChatSource(key, file?.filePath, editorTabId ?? fileId, pairingRevision, win.section)
  )
  const baselineText = currentSource?.baselineText
  const tabDirty = useMemo(
    () =>
      resolveEffectiveDirtySource({
        state: {
          repos,
          worktreesByRepo,
          detectedWorktreesByRepo,
          folderWorkspaces,
          projectGroups,
          runtimeEnvironments,
          runtimeEnvironmentCatalogHydrated,
          removedRuntimeEnvironmentIds,
          openFiles,
          editorDrafts: drafts,
          editorBufferIdOf: bufferIds,
          editorBufferViews: viewIndex
        },
        openFile: file ?? null,
        context: null,
        viewTarget,
        isDiffOriginalSide: surfaceKind === 'monaco-diff-original',
        hostId
      }),
    [
      bufferIds,
      detectedWorktreesByRepo,
      drafts,
      file,
      folderWorkspaces,
      hostId,
      openFiles,
      projectGroups,
      removedRuntimeEnvironmentIds,
      repos,
      runtimeEnvironmentCatalogHydrated,
      runtimeEnvironments,
      surfaceKind,
      viewIndex,
      viewTarget,
      worktreesByRepo
    ]
  )
  const dirty =
    win.section && viewTarget.kind === 'working-tree'
      ? { isDirty: currentSource?.dirty ?? true, liveText: currentSource?.liveText }
      : tabDirty
  const liveText = useDebouncedLiveBufferText(dirty.liveText, baselineText, key)
  const draft = win.mode === 'draft' && !win.existingAnchorId ? win : null
  const range = draft?.range
  const raw = draft?.selectedRawText
  const snapshot = draft?.dirtyBuffer
  const indexBaselineKey = draft?.indexBaselineKey
  const sectionCurrent = useAppStore((state) => isCurrentInlineChatSection(state, win))
  const diskSignature = snapshot || win.section ? undefined : file?.lastKnownDiskSignature
  const isDirty = dirty.isDirty
  const currentText = isDirty ? dirty.liveText : undefined
  const needsSelection = useMemo(
    () =>
      raw !== undefined &&
      !matchesInlineChatDraftSource(
        {
          viewTarget,
          range: range ?? null,
          selectedRawText: raw,
          dirtyBuffer: snapshot,
          section: win.section,
          proof: draft?.proof,
          surfaceKind,
          indexBaselineKey
        },
        currentSource,
        { isDirty, liveText: currentText },
        diskSignature
      ),
    [
      raw,
      range,
      snapshot,
      win.section,
      indexBaselineKey,
      viewTarget,
      draft?.proof,
      surfaceKind,
      currentSource,
      isDirty,
      currentText,
      diskSignature
    ]
  )
  const pending =
    dirty.isDirty &&
    (baselineText === undefined || liveText === undefined || liveText !== dirty.liveText)
  const disk = entry?.result
  const projection = useMemo(
    () =>
      disk && !pending
        ? projectInlineChatAnchorsForBuffer({ resolution: disk, baselineText, liveText })
        : null,
    [disk, baselineText, liveText, pending]
  )
  return {
    needsSelection:
      needsSelection ||
      Boolean(
        draft?.section && viewTarget.kind !== 'commit' && (!sectionCurrent || !currentSource)
      ),
    projection,
    dirty: dirty.isDirty,
    surfaceKind: currentSource?.surfaceKind ?? surfaceKind
  }
}
