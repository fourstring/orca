import { useEffect, useRef } from 'react'
import type { editor } from 'monaco-editor'
import { useAppStore } from '@/store/index'
import {
  LOCAL_EXECUTION_HOST_ID,
  parseExecutionHostId,
  toRuntimeExecutionHostId,
  type ExecutionHostId
} from '../../../../../shared/execution-host/execution-host'
import { parseWorkspaceKey } from '../../../../../shared/workspace/identity/workspace-scope'
import { resolveWorkspaceDirectory } from '@/lib/workspace/paths/workspace-directory'
import { LOCAL_LSP_HOST_ROUTE } from '@/runtime/lsp/lsp-runtime-client'
import type { HostRoute } from '@/runtime/rpc/targets/runtime-client-target'
import { toRuntimeWorktreeSelector } from '@/runtime/rpc/targets/runtime-worktree-selector'
import { resolveEditorModelOwner } from '../model-lifetime/identity/editor-model-owner'
import type { LspModelContext } from '@/lib/editor/lsp/monaco-bridge/lsp-model-context-store'
import { filePathToLspUri } from '@/lib/editor/lsp/monaco-bridge/lsp-monaco-protocol-codec'
import { monaco } from '@/lib/editor/monaco/monaco-setup'
import {
  attachMonacoModelToLsp,
  type LspModelDocumentAttachment
} from '@/lib/editor/lsp/monaco-bridge/lsp-model-document-sync'
import {
  installClangdSwitchSourceHeaderAction,
  isClangdHeaderSwitchLanguage
} from '@/lib/editor/lsp/workbench/clangd-switch-source-header'

function resolveEditorLspModelContext(params: {
  fileId: string
  filePath: string
  languageId: string
  worktreeId?: string
}): LspModelContext | null {
  const { fileId, filePath, languageId, worktreeId } = params
  if (!filePath || !languageId || languageId === 'plaintext') {
    return null
  }
  const state = useAppStore.getState()
  const openFile = state.openFiles?.find((entry) => entry.id === fileId)
  if (openFile?.isUntitled || (openFile && openFile.mode !== 'edit')) {
    return null
  }

  let route: HostRoute = LOCAL_LSP_HOST_ROUTE
  let executionHostId: ExecutionHostId = LOCAL_EXECUTION_HOST_ID
  if (openFile) {
    const owner = resolveEditorModelOwner(openFile, state)
    const parsedHost = parseExecutionHostId(owner.hostId)
    if (!owner.environmentId && parsedHost?.kind === 'ssh') {
      // Direct SSH has no paired runtime RPC daemon for LSP sessions.
      return null
    }
    if (owner.environmentId) {
      const at = parsedHost?.kind === 'ssh' ? parsedHost.id : LOCAL_EXECUTION_HOST_ID
      route = { target: { kind: 'environment', environmentId: owner.environmentId }, at }
      executionHostId =
        parsedHost?.kind === 'ssh' ? parsedHost.id : toRuntimeExecutionHostId(owner.environmentId)
    } else {
      route = LOCAL_LSP_HOST_ROUTE
      executionHostId = LOCAL_EXECUTION_HOST_ID
    }
  }

  const effectiveWorktreeId = openFile?.worktreeId ?? worktreeId
  if (!effectiveWorktreeId) {
    return null
  }
  const workspaceScope = parseWorkspaceKey(effectiveWorktreeId)
  if (workspaceScope?.type === 'folder') {
    const folderPath = resolveWorkspaceDirectory(state, effectiveWorktreeId, executionHostId)
    if (!folderPath) {
      return null
    }
    return {
      route,
      folderPath,
      filePath,
      languageId,
      documentUri: filePathToLspUri(filePath)
    }
  }

  return {
    route,
    worktree: toRuntimeWorktreeSelector(effectiveWorktreeId),
    filePath,
    languageId,
    documentUri: filePathToLspUri(filePath)
  }
}

export function useMonacoLspAttachment(params: {
  mountedEditor: editor.IStandaloneCodeEditor | null
  fileId: string
  filePath: string
  coreLanguage: string
  worktreeId?: string
  passiveMirror: boolean
  liveTail: boolean
}): { notifySave: (text: string) => void } {
  const { mountedEditor, fileId, filePath, coreLanguage, worktreeId, passiveMirror, liveTail } =
    params
  const attachmentRef = useRef<LspModelDocumentAttachment | null>(null)

  useEffect(() => {
    if (!mountedEditor || passiveMirror || liveTail) {
      return
    }
    const model = mountedEditor.getModel()
    if (!model || model.isDisposed()) {
      return
    }
    const context = resolveEditorLspModelContext({
      fileId,
      filePath,
      languageId: coreLanguage,
      worktreeId
    })
    if (!context) {
      return
    }
    const attachment = attachMonacoModelToLsp({ model, context })
    const switchHeaderAction = isClangdHeaderSwitchLanguage(context.languageId)
      ? installClangdSwitchSourceHeaderAction(mountedEditor, monaco)
      : null
    attachmentRef.current = attachment
    return () => {
      if (attachmentRef.current === attachment) {
        attachmentRef.current = null
      }
      switchHeaderAction?.dispose()
      attachment.dispose()
    }
  }, [mountedEditor, fileId, filePath, coreLanguage, worktreeId, passiveMirror, liveTail])

  return {
    notifySave: (text: string) => {
      attachmentRef.current?.notifySave(text)
    }
  }
}
