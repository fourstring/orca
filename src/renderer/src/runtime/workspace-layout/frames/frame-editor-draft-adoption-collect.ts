import { canonicalExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type {
  ConfirmDraftAdoptionEntry,
  DraftAdoptionDisposition
} from '../../../../../shared/window-ownership/window-ownership-contracts'
import { editorDraftKey } from '../../../../../shared/workspace-layout/editor-tabs/workspace-layout-editor-tab-file'
import type { Tab } from '../../../../../shared/workspace-layout/tab-groups/tab-types'
import { pureClientDraftTabKey } from '../../../../../shared/workspace-session/pure-client-desktop-overlay'
import { omitFileKeys } from '@/store/slices/editor/buffers/editor-draft-state'
import { isEditorTabContentType } from '@/store/slices/editor/tabs/editor-tab-content-type'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import type { AppState } from '@/store/types'
import { effectiveFrameEditorHost } from '@/store/workspace-layout/frames/frame-editor-record-identity'
import type { WorkspaceLayoutCache } from '@/store/workspace-layout/workspace-layout-cache'
import type { AdoptedOverlayDraftSeed } from '../server/pure-client-desktop-overlay-diff'

export function isHydratableDraftFile(file: OpenFile): boolean {
  return (
    file.readOnly !== true &&
    (file.mode === 'edit' || (file.mode === 'diff' && file.diffSource === 'unstaged'))
  )
}

function toAdoptedOverlaySeed(
  file: OpenFile,
  dirtyDraftContent: string,
  lastKnownDiskSignature: string | undefined,
  mode: 'edit' | 'diff'
): AdoptedOverlayDraftSeed {
  return {
    tabKey: pureClientDraftTabKey(file.worktreeId, file.filePath, mode),
    draft: dirtyDraftContent,
    entry: {
      filePath: file.filePath,
      relativePath: file.relativePath,
      worktreeId: file.worktreeId,
      language: file.language,
      ...(file.isPreview ? { isPreview: true } : {}),
      ...(file.runtimeEnvironmentId ? { runtimeEnvironmentId: file.runtimeEnvironmentId } : {}),
      ...(file.externalSshTargetId ? { externalSshTargetId: file.externalSshTargetId } : {}),
      dirtyDraftContent,
      ...(lastKnownDiskSignature !== undefined ? { lastKnownDiskSignature } : {})
    }
  }
}

export function stateWithFileClearedForOverlay(state: AppState, fileId: string): AppState {
  const needsDraftDrop = state.editorDrafts !== undefined && fileId in state.editorDrafts
  const needsDirtyClear = (state.openFiles ?? []).some((file) => file.id === fileId && file.isDirty)
  if (!needsDraftDrop && !needsDirtyClear) {
    return state
  }
  return {
    ...state,
    ...(needsDirtyClear
      ? {
          openFiles: state.openFiles.map((file) =>
            file.id === fileId ? { ...file, isDirty: false } : file
          )
        }
      : {}),
    ...(needsDraftDrop ? { editorDrafts: omitFileKeys(state.editorDrafts, new Set([fileId])) } : {})
  }
}

export function collectAdoptedFrameDrafts(
  state: AppState,
  cache: WorkspaceLayoutCache,
  builtKeys: readonly string[]
): {
  readonly toConfirm: ConfirmDraftAdoptionEntry[]
  readonly seedsByEnv: Map<string, AdoptedOverlayDraftSeed[]>
} {
  const toConfirm: ConfirmDraftAdoptionEntry[] = []
  const seedsByEnv = new Map<string, AdoptedOverlayDraftSeed[]>()
  for (const key of new Set(builtKeys)) {
    const layout = cache[key]
    if (
      !layout?.editorDrafts ||
      !Object.values(layout.editorDrafts).some((draft) => Boolean(draft.handoffToken))
    ) {
      continue
    }
    const liveTabsByEntity = new Map<string, Tab>()
    for (const tab of state.unifiedTabsByWorktree?.[key] ?? []) {
      if (isEditorTabContentType(tab.contentType) && !liveTabsByEntity.has(tab.entityId)) {
        liveTabsByEntity.set(tab.entityId, tab)
      }
    }
    for (const file of state.openFiles ?? []) {
      if (file.worktreeId !== key || !isHydratableDraftFile(file)) {
        continue
      }
      const liveTab = liveTabsByEntity.get(file.id)
      if (!liveTab) {
        continue
      }
      const mode: 'edit' | 'diff' = file.mode === 'diff' ? 'diff' : 'edit'
      const draft = layout.editorDrafts[editorDraftKey(file, mode)]
      if (!draft?.handoffToken || draft.dirtyDraftContent === undefined) {
        continue
      }
      const fileHost = effectiveFrameEditorHost(file, liveTab.executionHostId)
      if (
        draft.handoffHostId &&
        (canonicalExecutionHostId(draft.handoffHostId) ?? draft.handoffHostId) !== fileHost
      ) {
        continue
      }
      const baseline = state.frameEditorDraftsByFileId?.[file.id]
      const actuallyAdopted =
        baseline?.adoptedToken === draft.handoffToken &&
        file.isDirty &&
        state.editorDrafts?.[file.id] === draft.dirtyDraftContent &&
        file.lastKnownDiskSignature === draft.lastKnownDiskSignature
      let disposition: DraftAdoptionDisposition
      if (actuallyAdopted) {
        disposition = 'adopted'
        if (file.runtimeEnvironmentId) {
          const list = seedsByEnv.get(file.runtimeEnvironmentId) ?? []
          list.push(
            toAdoptedOverlaySeed(file, draft.dirtyDraftContent, draft.lastKnownDiskSignature, mode)
          )
          seedsByEnv.set(file.runtimeEnvironmentId, list)
        }
      } else if (
        baseline?.draft?.handoffToken === draft.handoffToken &&
        baseline.localMutation !== undefined
      ) {
        disposition =
          baseline.localMutation === 'save'
            ? 'saved'
            : baseline.localMutation === 'discard'
              ? 'discarded'
              : 'superseded-edit'
      } else {
        continue
      }
      toConfirm.push({
        token: draft.handoffToken,
        worktreeId: key,
        filePath: file.filePath,
        environmentId: file.runtimeEnvironmentId ?? null,
        executionHostId: fileHost,
        mode,
        disposition
      })
    }
  }
  return { toConfirm, seedsByEnv }
}
