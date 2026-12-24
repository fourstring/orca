import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import type { editor } from 'monaco-editor'
import { useCombinedDiffLspViewportGate } from '../../combined-diff/scroll-viewport/use-combined-diff-lsp-viewport-gate'
import { DiffHunkPositionMapper } from '@/lib/editor/lsp/diff-projection/diff-hunk-position-mapper'
import {
  attachDiffSnapshotModelToLsp,
  type DiffSnapshotShadowDocumentAttachment
} from '@/lib/editor/lsp/diff-projection/diff-snapshot-shadow-document'
import {
  getLspDocumentSyncArbiter,
  type LspArbitratedDocumentAttachment,
  type LspSaveSnapshot
} from '@/lib/editor/lsp/document-sync/lsp-document-sync-arbiter'
import { useStableLspResourceOwnerHint } from '@/lib/editor/lsp/document-sync/lsp-workspace-file-scope'
import { useDiffLspScopes } from '@/lib/editor/lsp/document-sync/use-lsp-workspace-file-scope'
import type { WorkspaceResource } from '@/lib/workspace/ownership/workspace-copy-owner'

function safeLineContent(model: editor.ITextModel, lineNumber: number): string | null {
  if (model.isDisposed() || lineNumber < 1 || lineNumber > model.getLineCount()) {
    return null
  }
  return model.getLineContent(lineNumber)
}

export function useDiffSectionLspProjection(params: {
  containerRef: RefObject<HTMLElement | null>
  mountedDiffEditor: editor.IStandaloneDiffEditor | null
  filePath: string
  originalFilePath?: string
  coreLanguage: string
  isEditable: boolean
  worktreeId?: string
  workspaceRootPath?: string
  noteSource?: WorkspaceResource
  originalModelPath: string
  modifiedModelPath: string
  isSurfaceVisible?: boolean
}): {
  captureSaveSnapshot: () => LspSaveSnapshot | null
} {
  const {
    containerRef,
    mountedDiffEditor,
    filePath,
    originalFilePath,
    coreLanguage,
    isEditable,
    worktreeId,
    workspaceRootPath,
    noteSource,
    originalModelPath,
    modifiedModelPath,
    isSurfaceVisible = true
  } = params

  const resourceOwner = useStableLspResourceOwnerHint(noteSource)
  const { originalModelId, modifiedModelId, originalContext, modifiedContext } = useDiffLspScopes(
    mountedDiffEditor,
    {
      filePath,
      originalFilePath,
      languageId: coreLanguage,
      worktreeId,
      workspaceRootPath,
      resourceOwner
    }
  )
  const isViewportActive = useCombinedDiffLspViewportGate({
    containerRef,
    mountedDiffEditor,
    enabled: Boolean(mountedDiffEditor && filePath && coreLanguage && coreLanguage !== 'plaintext'),
    isSurfaceVisible
  })

  const snapshotAttachmentsRef = useRef<DiffSnapshotShadowDocumentAttachment[]>([])
  const modeAAttachmentRef = useRef<LspArbitratedDocumentAttachment | null>(null)
  const isViewportActiveRef = useRef(isViewportActive)
  useLayoutEffect(() => {
    isViewportActiveRef.current = isViewportActive
  }, [isViewportActive])

  // Mode B historical attachments; CombinedDiff gates shadow semantic tokens behind viewport activation.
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
      originalModel.id !== originalModelId ||
      modifiedModel.id !== modifiedModelId ||
      originalModel.isDisposed() ||
      modifiedModel.isDisposed()
    ) {
      return
    }

    const originalEditor = mountedDiffEditor.getOriginalEditor()
    const created: DiffSnapshotShadowDocumentAttachment[] = []
    const extraDisposers: (() => void)[] = []

    if (originalContext) {
      const currentModified = (): editor.ITextModel | null =>
        mountedDiffEditor.getModel()?.modified ?? null
      const hunkMapper = isEditable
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
        liveWorkspaceContext: isEditable ? modifiedContext : null,
        isLiveTargetSynced:
          isEditable && modifiedContext
            ? () => {
                const mod = currentModified()
                return Boolean(
                  mod &&
                  getLspDocumentSyncArbiter().matchesModelTarget(
                    modifiedContext.route,
                    modifiedContext.documentUri,
                    mod
                  )
                )
              }
            : undefined,
        snapshotIdentity: originalModelPath,
        hunkMapper,
        ensureSessionOnMount: isViewportActiveRef.current,
        allowSemanticTokens: isViewportActiveRef.current,
        isModelFocused: () => originalEditor.hasTextFocus() || originalEditor.hasWidgetFocus()
      })
      created.push(origAttachment)
      if (isEditable) {
        const diffUpdateSub = mountedDiffEditor.onDidUpdateDiff(() => {
          origAttachment.notifyDiffUpdated()
        })
        extraDisposers.push(() => diffUpdateSub.dispose())
      }
    }

    if (!isEditable && modifiedContext) {
      const modifiedEditor = mountedDiffEditor.getModifiedEditor()
      created.push(
        attachDiffSnapshotModelToLsp({
          model: modifiedModel,
          baseContext: modifiedContext,
          snapshotIdentity: modifiedModelPath,
          hunkMapper: null,
          ensureSessionOnMount: isViewportActiveRef.current,
          allowSemanticTokens: isViewportActiveRef.current,
          isModelFocused: () => modifiedEditor.hasTextFocus() || modifiedEditor.hasWidgetFocus()
        })
      )
    }

    snapshotAttachmentsRef.current = created
    return () => {
      snapshotAttachmentsRef.current = []
      for (const dispose of extraDisposers) {
        dispose()
      }
      for (const item of created) {
        item.dispose()
      }
    }
  }, [
    mountedDiffEditor,
    originalModelId,
    modifiedModelId,
    originalContext,
    modifiedContext,
    isEditable,
    originalModelPath,
    modifiedModelPath
  ])

  // Gate Mode A live sync and Mode B semantic tokens behind 150ms stationary viewport or editor focus.
  useEffect(() => {
    for (const snapshot of snapshotAttachmentsRef.current) {
      snapshot.setSemanticTokensAllowed(isViewportActive)
      if (isViewportActive && mountedDiffEditor) {
        snapshot.ensureWorkspaceSession()
      }
    }
    const modifiedModel =
      isViewportActive && isEditable ? mountedDiffEditor?.getModel()?.modified : null
    if (
      !modifiedModel ||
      modifiedModel.id !== modifiedModelId ||
      modifiedModel.isDisposed() ||
      !modifiedContext
    ) {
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
  }, [isViewportActive, mountedDiffEditor, isEditable, modifiedContext, modifiedModelId])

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

  return { captureSaveSnapshot }
}
