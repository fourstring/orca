import {
  canonicalExecutionHostId,
  type ExecutionHostId
} from '../../../../../shared/execution-host/execution-host'
import type { EditorDraft } from '../../../../../shared/workspace-layout/persistence/workspace-layout-beside'
import type { OpenFile } from '../../slices/editor/types/open-file'
import { hasUnsavedEditorView } from '../../slices/editor/tabs/editor-preview-protection'
import type { FrameDraftHandoffMeta } from './frame-slice-editor-views'
import { effectiveFrameEditorHost } from './frame-editor-record-identity'

export function isDraftHydratableFile(file: OpenFile): boolean {
  return (
    file.readOnly !== true &&
    (file.mode === 'edit' || (file.mode === 'diff' && file.diffSource === 'unstaged'))
  )
}

export function frameDraftBaselineOf(
  file: OpenFile,
  editorDrafts: Readonly<Record<string, string>>,
  handoffMeta?: Readonly<Record<string, FrameDraftHandoffMeta>>,
  tabHost?: ExecutionHostId
): EditorDraft | null {
  if (!isDraftHydratableFile(file)) {
    return null
  }
  const content = editorDrafts[file.id]
  if (content === undefined) {
    return null
  }
  const meta = handoffMeta?.[file.id]
  if (meta?.hostId !== undefined) {
    const fileHost = effectiveFrameEditorHost(file, tabHost)
    const metaHost = canonicalExecutionHostId(meta.hostId) ?? meta.hostId
    if (metaHost !== fileHost) {
      return null
    }
  }
  return {
    dirtyDraftContent: content,
    ...(file.lastKnownDiskSignature !== undefined
      ? { lastKnownDiskSignature: file.lastKnownDiskSignature }
      : {}),
    ...(meta ? { handoffToken: meta.token } : {}),
    ...(meta?.hostId !== undefined ? { handoffHostId: meta.hostId } : {})
  }
}

export function localDraftBaselineOf(
  file: OpenFile,
  editorDrafts: Readonly<Record<string, string>>
): EditorDraft | null {
  if (!isDraftHydratableFile(file) || !file.isDirty) {
    return null
  }
  const content = editorDrafts[file.id]
  if (content === undefined) {
    return null
  }
  return {
    dirtyDraftContent: content,
    ...(file.lastKnownDiskSignature !== undefined
      ? { lastKnownDiskSignature: file.lastKnownDiskSignature }
      : {})
  }
}

export function sameDraftBaseline(a: EditorDraft | null, b: EditorDraft | null): boolean {
  if (a === null || b === null) {
    return a === b
  }
  return (
    a.dirtyDraftContent === b.dirtyDraftContent &&
    a.lastKnownDiskSignature === b.lastKnownDiskSignature
  )
}

export function sameDraftBaselineWithMeta(a: EditorDraft | null, b: EditorDraft | null): boolean {
  return (
    sameDraftBaseline(a, b) &&
    a?.handoffToken === b?.handoffToken &&
    a?.handoffHostId === b?.handoffHostId
  )
}

export function partitionFrameOpenFiles(params: {
  readonly state: Parameters<typeof hasUnsavedEditorView>[0] & { readonly openFiles: OpenFile[] }
  readonly builtOpenFiles: readonly OpenFile[]
  readonly previewFiles: ReadonlySet<string>
  readonly formalFiles: ReadonlySet<string>
  readonly stillShown: ReadonlySet<string>
  readonly unconfirmed: ReadonlySet<string>
  readonly pendingEntities: Set<string>
  readonly keeps: (file: OpenFile) => boolean
}): { readonly keptFiles: OpenFile[]; readonly droppedFileIds: string[] } {
  const {
    state,
    builtOpenFiles,
    previewFiles,
    formalFiles,
    stillShown,
    unconfirmed,
    pendingEntities,
    keeps
  } = params
  let builtFileById: Map<string, OpenFile> | null = null
  const keptFiles: OpenFile[] = []
  const droppedFileIds: string[] = []
  for (const file of state.openFiles) {
    if (unconfirmed.has(file.id) && hasUnsavedEditorView(state, file)) {
      pendingEntities.add(file.id)
    }
    if (keeps(file)) {
      const preview = previewFiles.has(file.id) && !formalFiles.has(file.id)
      const kept =
        stillShown.has(file.id) && !!file.isPreview !== preview
          ? { ...file, isPreview: preview || undefined }
          : file
      if (file.isUntitled === true && builtOpenFiles.length > 0) {
        builtFileById ??= new Map(builtOpenFiles.map((entry) => [entry.id, entry]))
        const builtFile = builtFileById.get(file.id)
        if (builtFile !== undefined && builtFile.isUntitled !== true) {
          keptFiles.push({ ...kept, isUntitled: undefined, deleteUntouchedOnClose: undefined })
          continue
        }
      }
      keptFiles.push(kept)
    } else {
      droppedFileIds.push(file.id)
    }
  }
  return { keptFiles, droppedFileIds }
}
