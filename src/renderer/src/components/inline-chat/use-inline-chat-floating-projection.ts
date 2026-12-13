import { useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { resolveEffectiveDirtySource } from '@/components/editor/agent-selection/inline-chat-effective-dirty-source'
import { resolveVerifiedInlineChatHostId } from '@/components/editor/agent-selection/inline-chat-selection-host-verification'
import {
  normalizeInlineChatWorktreeSelector,
  resolveInlineChatRpcTarget
} from '@/runtime/inline-chat/inline-chat-rpc-target'
import {
  getRuntimeEnvironmentRegistration,
  onRuntimeEnvironmentRevisionsPublished,
  resolveContinuedRuntimeEnvironmentRevision,
  type RuntimeEnvironmentRegistration
} from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import { useAppStore } from '@/store'
import {
  findInlineChatSource,
  inlineChatSourceKey,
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

function useProjectionPairing(
  hostId: InlineChatDrawerControllerParams['hostId'],
  fileId: string | null | undefined
) {
  const target = resolveInlineChatRpcTarget(hostId)
  const environmentId = target?.kind === 'environment' ? target.environmentId : null
  const initial = useRef<{
    environmentId: string
    fileId: string
    registration: RuntimeEnvironmentRegistration
  } | null>(null)
  const registration = useSyncExternalStore(onRuntimeEnvironmentRevisionsPublished, () => {
    if (!environmentId || !fileId) {
      return undefined
    }
    const current = getRuntimeEnvironmentRegistration(environmentId)
    const before = initial.current
    if (
      !current ||
      before?.environmentId !== environmentId ||
      before.fileId !== fileId ||
      before.registration === current
    ) {
      return current
    }
    const from = before.registration.revision
    return from !== current.revision &&
      resolveContinuedRuntimeEnvironmentRevision(environmentId, from) === current.revision
      ? current
      : undefined
  })
  useLayoutEffect(() => {
    if (registration && environmentId && fileId) {
      initial.current = { environmentId, fileId, registration }
    }
  }, [environmentId, fileId, registration])
  return environmentId ? (registration?.revision ?? null) : undefined
}

export function useInlineChatProjectionSource({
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
  const pairingRevision = useProjectionPairing(hostId, fileId)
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
      viewStateId: viewStateId ?? fileId,
      absolutePath: file.filePath,
      pairingRevision
    }
    const mounted: InlineChatDraftSource[] = [
      {
        ...owner,
        key,
        surfaceKind: primarySurfaceKind,
        baselineText: ready ? (baselineText ?? undefined) : undefined,
        baselineKey: ready ? primaryBaselineKey : undefined
      }
    ]
    if (originalKey) {
      mounted.push({
        ...owner,
        key: originalKey,
        surfaceKind: originalSurfaceKind,
        baselineKey: originalReady ? originalBaselineKey : undefined
      })
    }
    return registerInlineChatSources(mounted)
  }, [
    absoluteFilePath,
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
  const drafts = useAppStore((state) => state.editorDrafts)
  const bufferIds = useAppStore((state) => state.editorBufferIdOf)
  const viewIndex = useAppStore((state) => state.editorBufferViews)
  const currentSource = useSyncExternalStore(subscribeInlineChatSources, () =>
    findInlineChatSource(key, file?.filePath, editorTabId ?? fileId, pairingRevision)
  )
  const baselineText = currentSource?.baselineText
  const dirty = useMemo(
    () =>
      resolveEffectiveDirtySource({
        state: {
          ...useAppStore.getState(),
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
    [bufferIds, drafts, file, hostId, openFiles, surfaceKind, viewIndex, viewTarget]
  )
  const liveText = useDebouncedLiveBufferText(dirty.liveText, baselineText, key)
  const draft = win.mode === 'draft' && !win.existingAnchorId ? win : null
  const range = draft?.range
  const raw = draft?.selectedRawText
  const snapshot = draft?.dirtyBuffer
  const indexBaselineKey = draft?.indexBaselineKey
  const checkedSource = snapshot ? undefined : currentSource
  const diskSignature = snapshot ? undefined : file?.lastKnownDiskSignature
  const isDirty = !snapshot && dirty.isDirty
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
          indexBaselineKey
        },
        checkedSource,
        { isDirty, liveText: currentText },
        diskSignature
      ),
    [
      raw,
      range,
      snapshot,
      indexBaselineKey,
      viewTarget,
      checkedSource,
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
    needsSelection,
    projection,
    dirty: dirty.isDirty,
    surfaceKind: currentSource?.surfaceKind ?? surfaceKind
  }
}
