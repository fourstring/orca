import { useCallback, useEffect, useRef } from 'react'
import type { editor } from 'monaco-editor'
import { DiffHunkPositionMapper } from '@/lib/editor/lsp/diff-projection/diff-hunk-position-mapper'
import { attachDiffSnapshotModelToLsp } from '@/lib/editor/lsp/diff-projection/diff-snapshot-shadow-document'
import {
  getLspDocumentSyncArbiter,
  type LspArbitratedDocumentAttachment,
  type LspNotifySaveOptions,
  type LspSaveSnapshot
} from '@/lib/editor/lsp/document-sync/lsp-document-sync-arbiter'
import {
  resolveLspWorkspaceFileScope,
  useStableLspResourceOwnerHint
} from '@/lib/editor/lsp/document-sync/lsp-workspace-file-scope'
import type { WorkspaceResource } from '@/lib/workspace/ownership/workspace-copy-owner'

function safeLineContent(model: editor.ITextModel, lineNumber: number): string | null {
  if (model.isDisposed() || lineNumber < 1 || lineNumber > model.getLineCount()) {
    return null
  }
  return model.getLineContent(lineNumber)
}

export function useDiffViewerLspProjection(params: {
  mountedDiffEditor: editor.IStandaloneDiffEditor | null
  filePath: string
  originalFilePath?: string
  coreLanguage: string
  editable?: boolean
  worktreeId?: string
  workspaceRootPath?: string
  noteSource?: WorkspaceResource
  originalModelPath: string
  modifiedModelPath: string
}): {
  captureSaveSnapshot: () => LspSaveSnapshot | null
  notifySave: (text?: string, options?: LspNotifySaveOptions) => void
} {
  const {
    mountedDiffEditor,
    filePath,
    originalFilePath,
    coreLanguage,
    editable = false,
    worktreeId,
    workspaceRootPath,
    noteSource,
    originalModelPath,
    modifiedModelPath
  } = params
  const resourceOwner = useStableLspResourceOwnerHint(noteSource)
  const modeAAttachmentRef = useRef<LspArbitratedDocumentAttachment | null>(null)

  // Mode B historical attachments: original side always; modified side when read-only snapshot.
  useEffect(() => {
    if (!mountedDiffEditor) {
      return
    }
    const models = mountedDiffEditor.getModel()
    const originalModel = models?.original
    const modifiedModel = models?.modified
    if (
      !originalModel ||
      !modifiedModel ||
      originalModel.isDisposed() ||
      modifiedModel.isDisposed()
    ) {
      return
    }

    const originalContext = resolveLspWorkspaceFileScope({
      filePath: originalFilePath ?? filePath,
      languageId: coreLanguage,
      worktreeId,
      workspaceRootPath,
      resourceOwner
    })
    const modifiedContext = resolveLspWorkspaceFileScope({
      filePath,
      languageId: coreLanguage,
      worktreeId,
      workspaceRootPath,
      resourceOwner
    })

    const originalEditor = mountedDiffEditor.getOriginalEditor()
    const modifiedEditor = mountedDiffEditor.getModifiedEditor()
    const disposers: (() => void)[] = []

    if (originalContext) {
      const currentModified = (): editor.ITextModel | null =>
        mountedDiffEditor.getModel()?.modified ?? null
      const hunkMapper = editable
        ? new DiffHunkPositionMapper({
            getLineChanges: () => mountedDiffEditor.getLineChanges(),
            areBuffersIdentical: () => {
              const mod = currentModified()
              return Boolean(
                !originalModel.isDisposed() &&
                mod &&
                !mod.isDisposed() &&
                originalModel.getValue() === mod.getValue()
              )
            },
            getOriginalLineContent: (line) => safeLineContent(originalModel, line),
            getModifiedLineContent: (line) => {
              const mod = currentModified()
              return mod ? safeLineContent(mod, line) : null
            }
          })
        : null
      const origAttachment = attachDiffSnapshotModelToLsp({
        model: originalModel,
        baseContext: originalContext,
        liveWorkspaceContext: editable ? modifiedContext : null,
        isLiveTargetSynced:
          editable && modifiedContext
            ? () => {
                const mod = currentModified()
                return Boolean(
                  mod &&
                  getLspDocumentSyncArbiter().isModelSynced(
                    modifiedContext.route,
                    modifiedContext.documentUri,
                    mod
                  )
                )
              }
            : undefined,
        snapshotIdentity: originalModelPath,
        hunkMapper,
        isModelFocused: () => originalEditor.hasTextFocus() || originalEditor.hasWidgetFocus()
      })
      disposers.push(() => origAttachment.dispose())
      if (editable) {
        const diffUpdateSub = mountedDiffEditor.onDidUpdateDiff(() => {
          origAttachment.notifyDiffUpdated()
        })
        disposers.push(() => diffUpdateSub.dispose())
      }
    }

    if (modifiedContext && !editable) {
      const modSnapshot = attachDiffSnapshotModelToLsp({
        model: modifiedModel,
        baseContext: modifiedContext,
        snapshotIdentity: modifiedModelPath,
        hunkMapper: null,
        isModelFocused: () => modifiedEditor.hasTextFocus() || modifiedEditor.hasWidgetFocus()
      })
      disposers.push(() => modSnapshot.dispose())
    }

    return () => {
      for (const dispose of disposers) {
        dispose()
      }
    }
  }, [
    mountedDiffEditor,
    filePath,
    originalFilePath,
    coreLanguage,
    editable,
    worktreeId,
    workspaceRootPath,
    resourceOwner,
    originalModelPath,
    modifiedModelPath
  ])

  // Mode A live attachment: attach replacement model before disposing prior model on save rotation.
  useEffect(() => {
    const modifiedModel = editable ? mountedDiffEditor?.getModel()?.modified : null
    const modifiedContext =
      modifiedModel && !modifiedModel.isDisposed()
        ? resolveLspWorkspaceFileScope({
            filePath,
            languageId: coreLanguage,
            worktreeId,
            workspaceRootPath,
            resourceOwner
          })
        : null
    if (!modifiedModel || !modifiedContext) {
      modeAAttachmentRef.current?.dispose()
      modeAAttachmentRef.current = null
      return
    }
    const previous = modeAAttachmentRef.current
    const next = getLspDocumentSyncArbiter().attachModeAModel({
      model: modifiedModel,
      context: modifiedContext,
      role: 'secondary'
    })
    modeAAttachmentRef.current = next
    previous?.dispose()
  }, [
    mountedDiffEditor,
    editable,
    filePath,
    coreLanguage,
    worktreeId,
    workspaceRootPath,
    resourceOwner,
    modifiedModelPath
  ])

  useEffect(
    () => () => {
      modeAAttachmentRef.current?.dispose()
      modeAAttachmentRef.current = null
    },
    []
  )

  const captureSaveSnapshot = useCallback(
    (): LspSaveSnapshot | null => modeAAttachmentRef.current?.captureSaveSnapshot() ?? null,
    []
  )
  const notifySave = useCallback((text?: string, options?: LspNotifySaveOptions) => {
    modeAAttachmentRef.current?.notifySave(text, options)
  }, [])

  return { captureSaveSnapshot, notifySave }
}
