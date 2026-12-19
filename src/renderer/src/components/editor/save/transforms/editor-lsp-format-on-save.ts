import { editorModelRegistry } from '@/lib/editor/monaco/editor-model-registry'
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

function resolveFormattingOptions(
  store: AppStoreApi,
  file: OpenFile
): { tabSize: number; insertSpaces: boolean } {
  try {
    const registry = editorModelRegistry.get()
    if (registry) {
      const modelUri = editorTabModelUri(store.getState(), file, registry.Uri)
      const model = registry.editor.getModel(registry.Uri.parse(modelUri))
      if (model && !model.isDisposed()) {
        const options = model.getOptions()
        return {
          tabSize: options.tabSize,
          insertSpaces: options.insertSpaces
        }
      }
    }
  } catch {
    // Fall back to editor defaults when no Monaco model is mounted.
  }
  return { tabSize: 2, insertSpaces: true }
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
  const formattingOptions = resolveFormattingOptions(store, file)

  let response: Awaited<ReturnType<typeof lspClient.request>>
  try {
    response = await lspClient.request(
      route,
      {
        ...scopeParams,
        filePath: file.filePath,
        languageId,
        documentUri,
        method: 'textDocument/formatting',
        lspParams: {
          textDocument: { uri: documentUri },
          options: formattingOptions
        },
        timeoutMs: LSP_FORMAT_ON_SAVE_TIMEOUT_MS
      },
      { timeoutMs: LSP_FORMAT_ON_SAVE_TIMEOUT_MS }
    )
  } catch {
    assertCurrent()
    return text
  }

  assertCurrent()
  for (const item of response.responses) {
    if (item.error) {
      continue
    }
    const edits = extractValidLspTextEdits(item.result)
    if (edits.length > 0) {
      const formatted = applyLspTextEdits(text, edits)
      return adoptEditorSaveText(store, recordId, text, formatted, assertCurrent)
    }
  }
  return text
}
