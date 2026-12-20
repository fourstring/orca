import type * as Monaco from 'monaco-editor'
import type { LspRequestResponseItem } from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { translate } from '../../../../i18n/i18n'
import {
  getLspRuntimeClient,
  type LspRuntimeClient
} from '../../../../runtime/lsp/lsp-runtime-client'
import {
  captureHostIdentityFence,
  type HostIdentityFence
} from '../../../../runtime/rpc/environment-revisions/host-identity-fence'
import type { HostRoute } from '../../../../runtime/rpc/targets/runtime-client-target'
import type { AppState } from '../../../../store/types'
import {
  getLspExternalDefinitionAllowanceCache,
  type LspExternalDefinitionAllowanceCache,
  type LspModelContext
} from '../monaco-bridge/lsp-model-context-store'
import { getMonacoLspCapabilityRegistry } from '../monaco-bridge/monaco-lsp-capability-registry'
import {
  createOrcaCodeEditorOpener,
  type OrcaCodeEditorOpenerOpenTab
} from './orca-code-editor-opener'

export const CLANGD_SWITCH_SOURCE_HEADER_ACTION_ID = 'orca.lsp.switchHeaderSource'

const CLANGD_HEADER_SWITCH_LANGUAGES = new Set([
  'c',
  'cpp',
  'cuda-cpp',
  'cuda',
  'objective-c',
  'objective-cpp'
])

export function isClangdHeaderSwitchLanguage(languageId: string): boolean {
  return CLANGD_HEADER_SWITCH_LANGUAGES.has(languageId.trim().toLowerCase())
}

export type ClangdSwitchSourceHeaderResult =
  | { switched: true; targetUri: string }
  | { switched: false; reason: 'no-model' | 'unsupported' | 'not-found' | 'open-failed' }

export type ClangdSwitchSourceHeaderDeps = {
  monaco?: Pick<typeof Monaco, 'Uri'>
  client?: Pick<LspRuntimeClient, 'request'>
  getState?: () => AppState
  resolveModelContext?: (model: Monaco.editor.ITextModel) => LspModelContext | null
  getAllowanceCache?: () => LspExternalDefinitionAllowanceCache
  openTab?: OrcaCodeEditorOpenerOpenTab
}

type SwitchActionMonacoApi = Pick<typeof Monaco, 'KeyMod' | 'KeyCode' | 'Uri'>

function resolveDefaultClient(): Pick<LspRuntimeClient, 'request'> {
  try {
    return getMonacoLspCapabilityRegistry().client
  } catch {
    return getLspRuntimeClient()
  }
}

function resolveDefaultModelContext(model: Monaco.editor.ITextModel): LspModelContext | null {
  try {
    return getMonacoLspCapabilityRegistry().resolveModelLspContext(model)
  } catch {
    return null
  }
}

function extractCounterpartUri(
  responses: readonly LspRequestResponseItem[],
  allowanceCache: LspExternalDefinitionAllowanceCache,
  route: HostRoute,
  fence: HostIdentityFence
): string | null {
  for (const item of responses) {
    if (item.externalDefinitions && item.externalDefinitions.length > 0) {
      allowanceCache.recordAllowances(item.externalDefinitions, route, fence)
    }
    if (item.error) {
      continue
    }
    if (typeof item.result === 'string' && item.result.trim().length > 0) {
      return item.result.trim()
    }
    if (
      item.result &&
      typeof item.result === 'object' &&
      'uri' in item.result &&
      typeof item.result.uri === 'string' &&
      item.result.uri.trim().length > 0
    ) {
      return item.result.uri.trim()
    }
  }
  return null
}

export async function switchClangdSourceHeader(
  editor: Monaco.editor.ICodeEditor,
  deps: ClangdSwitchSourceHeaderDeps = {}
): Promise<ClangdSwitchSourceHeaderResult> {
  const model = editor.getModel()
  if (!model || model.isDisposed()) {
    return { switched: false, reason: 'no-model' }
  }
  const resolveContext = deps.resolveModelContext ?? resolveDefaultModelContext
  const context = resolveContext(model)
  if (!context || !isClangdHeaderSwitchLanguage(context.languageId)) {
    return { switched: false, reason: 'unsupported' }
  }

  const client = deps.client ?? resolveDefaultClient()
  const allowanceCache = (deps.getAllowanceCache ?? getLspExternalDefinitionAllowanceCache)()
  const fence = captureHostIdentityFence(context.route)
  const response = await client.request(context.route, {
    ...(context.worktree ? { worktree: context.worktree } : {}),
    ...(context.folderPath ? { folderPath: context.folderPath } : {}),
    filePath: context.filePath,
    languageId: context.languageId,
    documentUri: context.documentUri,
    serverId: 'clangd',
    method: 'textDocument/switchSourceHeader',
    lspParams: { uri: context.documentUri }
  })

  const targetUri = extractCounterpartUri(response.responses, allowanceCache, context.route, fence)
  if (!targetUri) {
    return { switched: false, reason: 'not-found' }
  }

  const monacoApi = deps.monaco ?? getMonacoLspCapabilityRegistry().monaco
  const resource = monacoApi.Uri.parse(targetUri)
  // Opens via EditorSlice.openFile -> openWorkspaceEditorItem -> openEditorTabThroughLayoutOwner.
  const opener = createOrcaCodeEditorOpener({
    getState: deps.getState,
    resolveModelContext: resolveContext,
    getAllowanceCache: () => allowanceCache,
    openTab: deps.openTab
  })
  const opened = await opener.openCodeEditor(editor, resource)
  return opened ? { switched: true, targetUri } : { switched: false, reason: 'open-failed' }
}

export function installClangdSwitchSourceHeaderAction(
  editor: Monaco.editor.IStandaloneCodeEditor,
  monacoApi: SwitchActionMonacoApi,
  deps: ClangdSwitchSourceHeaderDeps = {}
): Monaco.IDisposable {
  return editor.addAction({
    id: CLANGD_SWITCH_SOURCE_HEADER_ACTION_ID,
    label: translate('editor.lsp.switchHeaderSource', 'Switch Header / Source'),
    keybindings: [monacoApi.KeyMod.Alt | monacoApi.KeyCode.KeyO],
    contextMenuGroupId: 'navigation',
    contextMenuOrder: 1.5,
    run: async () => {
      await switchClangdSourceHeader(editor, { ...deps, monaco: monacoApi })
    }
  })
}
