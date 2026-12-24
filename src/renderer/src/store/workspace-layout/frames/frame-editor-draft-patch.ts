// Hydrate editor drafts and disk signatures carried on layout frames, clearing dropped workspaces and adopting late main updates without clobbering local typing (REVIEW-55988 H1-H4).

import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type { EditorDraft } from '../../../../../shared/workspace-layout/persistence/workspace-layout-beside'
import { writeEditorBuffer } from '../../slices/editor/buffers/editor-buffer-record'
import { editorBufferSiblingViewIds } from '../../slices/editor/buffers/editor-buffer-views'
import type { FrameEditorLocalMutation } from '../../slices/editor/buffers/editor-draft-state'
import type { OpenFile } from '../../slices/editor/types/open-file'
import type { AppState } from '../../types'
import type { LayoutFrameSlices } from './workspace-layout-frame-slices'
import type { EditorFrameEvidence } from '@/runtime/workspace-layout/frames/editor-frame-evidence'
import { isSameFrameEditorRecord } from './frame-editor-record-identity'
import {
  frameDraftBaselineOf,
  isDraftHydratableFile,
  localDraftBaselineOf,
  sameDraftBaseline,
  sameDraftBaselineWithMeta
} from './frame-editor-draft-baseline'

export type FrameEditorDraftStoreState = Pick<AppState, 'openFiles'> &
  Partial<
    Pick<
      AppState,
      | 'editorDrafts'
      | 'editorBuffers'
      | 'editorBufferIdOf'
      | 'editorBufferViews'
      | 'frameEditorDraftsByFileId'
    >
  >

export type FrameEditorDraftPatch = Partial<
  Pick<AppState, 'editorDrafts' | 'editorBuffers' | 'frameEditorDraftsByFileId'>
>

export type FrameEditorDraftResult = {
  readonly files: OpenFile[]
  readonly patch: FrameEditorDraftPatch
}

export function buildLayoutFrameEditorDraftPatch(params: {
  readonly state: FrameEditorDraftStoreState
  readonly built: Pick<LayoutFrameSlices, 'openFiles' | 'editorDrafts' | 'frameDraftHandoffMeta'>
  readonly keptFiles: readonly OpenFile[]
  readonly addedFiles: readonly OpenFile[]
  readonly droppedFileIds: readonly string[]
  readonly evidence?: EditorFrameEvidence
  readonly existingTabHosts?: ReadonlyMap<string, ExecutionHostId>
  readonly incomingTabHosts?: ReadonlyMap<string, ExecutionHostId>
}): FrameEditorDraftResult {
  const {
    state,
    built,
    keptFiles,
    addedFiles,
    droppedFileIds,
    existingTabHosts,
    incomingTabHosts
  } = params
  let openFiles: OpenFile[] = [...keptFiles, ...addedFiles]
  let editorDrafts = state.editorDrafts
  let editorBuffers = state.editorBuffers
  let baselines = state.frameEditorDraftsByFileId

  const setDraftEntry = (fileId: string, content: string | undefined): void => {
    if (editorDrafts === undefined) {
      return
    }
    const siblingIds =
      state.editorBufferIdOf && state.editorBufferViews
        ? editorBufferSiblingViewIds(
            {
              editorBufferIdOf: state.editorBufferIdOf,
              editorBufferViews: state.editorBufferViews
            },
            fileId
          )
        : []
    const viewIds = [fileId, ...siblingIds]
    for (const id of viewIds) {
      if (content === undefined) {
        if (id in editorDrafts) {
          editorDrafts = editorDrafts === state.editorDrafts ? { ...editorDrafts } : editorDrafts
          delete editorDrafts[id]
        }
      } else if (editorDrafts[id] !== content) {
        editorDrafts = editorDrafts === state.editorDrafts ? { ...editorDrafts } : editorDrafts
        editorDrafts[id] = content
      }
    }
  }

  const setBaseline = (
    fileId: string,
    next: EditorDraft | null,
    locallyEdited: boolean,
    missingFromSnapshot = false,
    adoptedToken?: string,
    localMutation?: FrameEditorLocalMutation
  ): void => {
    if (baselines === undefined) {
      return
    }
    const current = baselines[fileId]
    if (
      current !== undefined &&
      current.locallyEdited === locallyEdited &&
      !!current.missingFromSnapshot === missingFromSnapshot &&
      current.adoptedToken === adoptedToken &&
      current.localMutation === localMutation &&
      sameDraftBaselineWithMeta(current.draft, next)
    ) {
      return
    }
    baselines = baselines === state.frameEditorDraftsByFileId ? { ...baselines } : baselines
    baselines[fileId] = {
      draft: next,
      locallyEdited,
      ...(missingFromSnapshot ? { missingFromSnapshot: true } : {}),
      ...(adoptedToken !== undefined ? { adoptedToken } : {}),
      ...(localMutation !== undefined ? { localMutation } : {})
    }
  }

  for (const fileId of droppedFileIds) {
    if (editorDrafts !== undefined && fileId in editorDrafts) {
      editorDrafts = editorDrafts === state.editorDrafts ? { ...editorDrafts } : editorDrafts
      delete editorDrafts[fileId]
    }
    if (baselines !== undefined && fileId in baselines) {
      baselines = baselines === state.frameEditorDraftsByFileId ? { ...baselines } : baselines
      delete baselines[fileId]
    }
  }

  if (baselines !== undefined) {
    const survivingIds = new Set(openFiles.map((file) => file.id))
    for (const fileId of Object.keys(baselines)) {
      if (!survivingIds.has(fileId)) {
        baselines = baselines === state.frameEditorDraftsByFileId ? { ...baselines } : baselines
        delete baselines[fileId]
      }
    }
  }

  for (const file of addedFiles) {
    const nextBaseline = frameDraftBaselineOf(
      file,
      built.editorDrafts,
      built.frameDraftHandoffMeta,
      incomingTabHosts?.get(file.id)
    )
    if (built.editorDrafts[file.id] !== undefined && nextBaseline === null) {
      openFiles = openFiles.map((candidate) =>
        candidate.id === file.id
          ? { ...candidate, isDirty: false, lastKnownDiskSignature: undefined }
          : candidate
      )
    }
    setDraftEntry(file.id, nextBaseline?.dirtyDraftContent)
    setBaseline(file.id, nextBaseline, false, false, nextBaseline?.handoffToken, undefined)
  }

  if (keptFiles.length > 0 && built.openFiles.length > 0 && editorDrafts !== undefined) {
    const builtFileById = new Map(built.openFiles.map((file) => [file.id, file]))
    for (const file of keptFiles) {
      const builtFile = builtFileById.get(file.id)
      if (
        !builtFile ||
        !isDraftHydratableFile(file) ||
        !isSameFrameEditorRecord(
          file,
          builtFile,
          existingTabHosts?.get(file.id),
          incomingTabHosts?.get(builtFile.id)
        )
      ) {
        continue
      }
      const nextBaseline = frameDraftBaselineOf(
        builtFile,
        built.editorDrafts,
        built.frameDraftHandoffMeta,
        incomingTabHosts?.get(builtFile.id)
      )
      const prevBaseline = baselines?.[file.id]
      const localBaseline = localDraftBaselineOf(file, editorDrafts)
      const untouched =
        prevBaseline !== undefined &&
        !prevBaseline.locallyEdited &&
        (localBaseline !== null || editorDrafts[file.id] === undefined) &&
        sameDraftBaseline(localBaseline, prevBaseline.draft)
      const adoptCleanHandoff =
        prevBaseline === undefined &&
        nextBaseline?.handoffToken !== undefined &&
        !file.isDirty &&
        editorDrafts[file.id] === undefined &&
        (file.lastKnownDiskSignature === undefined ||
          nextBaseline.lastKnownDiskSignature === undefined ||
          file.lastKnownDiskSignature === nextBaseline.lastKnownDiskSignature)
      const missing = !nextBaseline && !!prevBaseline?.draft && !params.evidence?.draftCleared(file)
      if (
        missing &&
        (!untouched ||
          !params.evidence?.snapshot ||
          file.externalMutation ||
          prevBaseline?.missingFromSnapshot)
      ) {
        continue
      }
      if (
        (untouched &&
          (prevBaseline.missingFromSnapshot ||
            !sameDraftBaseline(nextBaseline, prevBaseline.draft))) ||
        adoptCleanHandoff
      ) {
        const bufferPatch = missing
          ? { externalMutation: 'changed' as const }
          : {
              ...(prevBaseline?.missingFromSnapshot && file.externalMutation === 'changed'
                ? { externalMutation: undefined }
                : {}),
              isDirty: nextBaseline !== null,
              lastKnownDiskSignature: nextBaseline?.lastKnownDiskSignature
            }
        if (editorBuffers !== undefined && state.editorBufferIdOf && state.editorBufferViews) {
          const updated = writeEditorBuffer(
            {
              openFiles,
              editorBuffers,
              editorBufferIdOf: state.editorBufferIdOf,
              editorBufferViews: state.editorBufferViews
            },
            file.id,
            bufferPatch
          )
          openFiles = updated.openFiles
          editorBuffers = updated.editorBuffers
        } else {
          openFiles = openFiles.map((candidate) =>
            candidate.id === file.id ? { ...candidate, ...bufferPatch } : candidate
          )
        }
        if (!missing) {
          setDraftEntry(file.id, nextBaseline?.dirtyDraftContent)
        }
        setBaseline(
          file.id,
          missing ? prevBaseline!.draft : nextBaseline,
          false,
          missing,
          missing ? prevBaseline!.adoptedToken : nextBaseline?.handoffToken,
          missing ? prevBaseline!.localMutation : undefined
        )
        continue
      }
      const alreadyMatchesBuffer =
        nextBaseline?.handoffToken !== undefined &&
        localBaseline !== null &&
        sameDraftBaseline(localBaseline, nextBaseline) &&
        !prevBaseline?.locallyEdited
      const nextLocallyEdited =
        prevBaseline?.locallyEdited ??
        (localBaseline !== null && !sameDraftBaseline(localBaseline, nextBaseline))
      setBaseline(
        file.id,
        nextBaseline,
        nextLocallyEdited,
        false,
        alreadyMatchesBuffer ? nextBaseline.handoffToken : prevBaseline?.adoptedToken,
        prevBaseline?.localMutation
      )
    }
  }

  const patch: FrameEditorDraftPatch = {}
  if (editorDrafts !== state.editorDrafts) {
    patch.editorDrafts = editorDrafts
  }
  if (editorBuffers !== state.editorBuffers) {
    patch.editorBuffers = editorBuffers
  }
  if (baselines !== state.frameEditorDraftsByFileId) {
    patch.frameEditorDraftsByFileId = baselines
  }
  return { files: openFiles, patch }
}
