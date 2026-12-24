import type { editor } from 'monaco-editor'
import { editorModelRegistry } from '@/lib/editor/monaco/editor-model-registry'
import {
  currentDocumentSnapshot,
  requestReadyLspDocument
} from '@/lib/editor/lsp/monaco-bridge/lsp-ready-document-request'
import { normalizeEffectiveLspLanguageId } from '@/lib/editor/lsp/document-sync/lsp-resource-route-resolution'
import { buildLanguageCapabilityProfile } from '@/lib/editor/lsp/monaco-bridge/lsp-capability-matcher'
import {
  filePathToLspUri,
  isPlainRecord,
  isValidLspRange
} from '@/lib/editor/lsp/monaco-bridge/lsp-monaco-protocol-codec'
import { getLspRuntimeClient, LOCAL_LSP_HOST_ROUTE } from '@/runtime/lsp/lsp-runtime-client'
import type { RuntimeFileOperationArgs } from '@/runtime/files/runtime-file-client-types'
import type { HostRoute } from '@/runtime/rpc/targets/runtime-client-target'
import { toRuntimeWorktreeSelector } from '@/runtime/rpc/targets/runtime-worktree-selector'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { detectLanguage } from '../../../../../../shared/editor-language/editor-language-detect'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../../shared/execution-host/execution-host'
import { applyLspTextEdits } from '../../../../../../shared/lsp/text-edits/apply-lsp-text-edits'
import type { LspTextEdit } from '../../../../../../shared/rpc-contract/lsp/lsp-protocol-primitives'
import { parseWorkspaceKey } from '../../../../../../shared/workspace/identity/workspace-scope'
import { editorTabModelUri } from '../queue/editor-code-view-tab'
import type { AppStoreApi } from '../queue/editor-save-queue-contract'
import { adoptEditorSaveText } from './editor-save-text-transform'

export const LSP_FORMAT_ON_SAVE_TIMEOUT_MS = 5_000

function resolveLspFormatRoute(context: RuntimeFileOperationArgs): HostRoute | null {
  if (context.target.kind === 'environment') {
    const at = context.expectedExecutionHostId?.startsWith('ssh:')
      ? context.expectedExecutionHostId
      : LOCAL_EXECUTION_HOST_ID
    return { target: context.target, at }
  }
  if (context.expectedExecutionHostId?.startsWith('ssh:')) {
    return null
  }
  return LOCAL_LSP_HOST_ROUTE
}

function resolveFormattingLanguageId(file: OpenFile, text: string): string | null {
  const explicit = file.language?.trim()
  const pathToDetect = file.relativePath || file.filePath
  const detected =
    explicit && explicit !== 'plaintext' ? explicit : detectLanguage(pathToDetect, text)
  return normalizeEffectiveLspLanguageId(pathToDetect, detected)
}

function resolveFormattingModel(
  store: AppStoreApi,
  file: OpenFile
): editor.ITextModel | null | undefined {
  try {
    const registry = editorModelRegistry.get()
    if (!registry) {
      return null
    }
    const modelUri = editorTabModelUri(store.getState(), file, registry.Uri)
    return registry.editor.getModel(registry.Uri.parse(modelUri))
  } catch {
    return undefined
  }
}

function extractValidLspTextEdits(result: unknown): LspTextEdit[] {
  if (!Array.isArray(result)) {
    return []
  }
  const edits: LspTextEdit[] = []
  for (const item of result) {
    if (!isPlainRecord(item) || !isValidLspRange(item.range) || typeof item.newText !== 'string') {
      continue
    }
    edits.push({ range: item.range, newText: item.newText })
  }
  return edits
}

export async function formatEditorTextWithLspFallback(params: {
  store: AppStoreApi
  file: OpenFile
  recordId: string
  context: RuntimeFileOperationArgs
  worktreeId: string
  text: string
  assertCurrent: () => void
}): Promise<string> {
  const { store, file, recordId, context, worktreeId, text, assertCurrent } = params
  const route = resolveLspFormatRoute(context)
  const languageId = resolveFormattingLanguageId(file, text)
  if (!route || !languageId) {
    return text
  }

  const lspClient = getLspRuntimeClient()
  const sessions = lspClient.getSessionsForScope({
    route,
    filePath: file.filePath,
    languageId
  })
  const profile = buildLanguageCapabilityProfile(sessions, languageId, file.filePath)
  if (!profile.documentFormatting) {
    return text
  }

  assertCurrent()
  const documentUri = filePathToLspUri(file.filePath)
  const workspaceScope = parseWorkspaceKey(worktreeId)
  const scopeParams =
    workspaceScope?.type === 'folder'
      ? { folderPath: context.worktreePath ?? file.filePath }
      : { worktree: toRuntimeWorktreeSelector(worktreeId) }
  const scope = { ...scopeParams, route, filePath: file.filePath, languageId, documentUri }
  const snapshot = currentDocumentSnapshot(lspClient, scope)
  if (
    !snapshot ||
    !snapshot.servers.some(
      (server) =>
        server.synced &&
        server.state === 'ready' &&
        server.precision === 'exact-content' &&
        server.confirmedVersion === snapshot.targetVersion
    )
  ) {
    return text
  }
  const model = resolveFormattingModel(store, file)
  if (model === undefined || model?.isDisposed()) {
    return text
  }
  const modelVersion = model?.getVersionId()
  const isCurrent = (): boolean => {
    if (
      resolveFormattingModel(store, file) !== model ||
      (model &&
        (model.isDisposed() || model.getVersionId() !== modelVersion || model.getValue() !== text))
    ) {
      return false
    }
    const doc = lspClient
      .getTrackedOpenDocuments(route)
      .find((entry) => entry.documentUri === documentUri)
    return (
      !!doc &&
      !doc.isShadowDocument &&
      doc.version === snapshot.targetVersion &&
      doc.filePath === file.filePath &&
      doc.languageId === languageId &&
      doc.worktree === scopeParams.worktree &&
      doc.folderPath === scopeParams.folderPath &&
      (doc.getText?.() ?? doc.text) === text &&
      (doc.text === undefined || doc.text === text)
    )
  }
  const { tabSize, insertSpaces } = model?.getOptions() ?? { tabSize: 2, insertSpaces: true }
  const response = await requestReadyLspDocument(
    lspClient,
    {
      ...scope,
      getLeaseGeneration: () => snapshot.leaseGeneration,
      getSyncedVersion: () => snapshot.targetVersion
    },
    'textDocument/formatting',
    {
      textDocument: { uri: documentUri },
      options: { tabSize, insertSpaces }
    },
    { timeoutMs: LSP_FORMAT_ON_SAVE_TIMEOUT_MS, immediateExact: true, isCurrent }
  )
  assertCurrent()
  if (response.status !== 'ok') {
    return text
  }
  for (const item of response.responses) {
    if (!item.isCurrent()) {
      continue
    }
    const edits = extractValidLspTextEdits(item.result)
    if (edits.length > 0) {
      const formatted = applyLspTextEdits(text, edits)
      const superseded = new Error('LSP formatting input superseded')
      try {
        return await adoptEditorSaveText(store, recordId, text, formatted, () => {
          assertCurrent()
          if (!item.isCurrent()) {
            throw superseded
          }
        })
      } catch (error) {
        if (error === superseded) {
          return text
        }
        throw error
      }
    }
  }
  return text
}
