import type * as Monaco from 'monaco-editor'
import type { LspDiagnostic } from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  dispatchLspDocumentRequest,
  mapModelRangeToLsp,
  type LspAdapterRuntimeDeps
} from './lsp-adapter-request-dispatch'
import type { LspModelContext } from './lsp-model-context-store'
import { isPlainRecord } from './lsp-monaco-protocol-codec'
import {
  buildMonacoWorkspaceEditOrCustom,
  parseLspWorkspaceEdit
} from './lsp-workspace-edit-bridge'

export {
  createLspDocumentFormattingProvider,
  createLspDocumentRangeFormattingProvider,
  createLspDocumentSymbolProvider,
  createLspRenameProvider
} from './lsp-symbol-formatting-adapter'

type CodeActionResolutionPayload = {
  isCurrent: () => boolean
  serverId: string
  context: LspModelContext
  model: Monaco.editor.ITextModel
  rawAction: Record<string, unknown>
}

export type CorrelatedDiagnosticsLookup = (
  model: Monaco.editor.ITextModel,
  context: LspModelContext,
  markers: readonly Monaco.editor.IMarkerData[]
) => LspDiagnostic[]

function convertLspCommand(raw: unknown): Monaco.languages.Command | undefined {
  if (!isPlainRecord(raw) || typeof raw.command !== 'string' || typeof raw.title !== 'string') {
    return undefined
  }
  return {
    id: raw.command,
    title: raw.title,
    ...(Array.isArray(raw.arguments) ? { arguments: raw.arguments } : {})
  }
}

function convertCodeActionEntry(
  deps: LspAdapterRuntimeDeps,
  model: Monaco.editor.ITextModel,
  context: LspModelContext,
  raw: Record<string, unknown>,
  markers: readonly Monaco.editor.IMarkerData[]
): Monaco.languages.CodeAction | null {
  if (typeof raw.title !== 'string') {
    return null
  }
  if (typeof raw.command === 'string' && raw.edit === undefined && raw.kind === undefined) {
    const command = convertLspCommand(raw)
    return command ? { title: raw.title, command } : null
  }
  const parsedEdit = parseLspWorkspaceEdit(raw.edit)
  const edit = parsedEdit
    ? buildMonacoWorkspaceEditOrCustom(deps, model, context, parsedEdit, raw.title)
    : undefined
  const command = convertLspCommand(raw.command)
  const disabled =
    isPlainRecord(raw.disabled) && typeof raw.disabled.reason === 'string'
      ? raw.disabled.reason
      : undefined

  return {
    title: raw.title,
    ...(typeof raw.kind === 'string' ? { kind: raw.kind } : {}),
    ...(raw.isPreferred === true ? { isPreferred: true } : {}),
    ...(disabled ? { disabled } : {}),
    ...(edit ? { edit } : {}),
    ...(command ? { command } : {}),
    ...(Array.isArray(raw.diagnostics) && markers.length > 0 ? { diagnostics: [...markers] } : {})
  }
}

export function createLspCodeActionProvider(
  deps: LspAdapterRuntimeDeps,
  options: {
    resolveProvider: boolean
    getCorrelatedDiagnostics: CorrelatedDiagnosticsLookup
  }
): Monaco.languages.CodeActionProvider {
  const resolutionMap = new WeakMap<Monaco.languages.CodeAction, CodeActionResolutionPayload>()

  const provider: Monaco.languages.CodeActionProvider = {
    provideCodeActions: async (model, range, context, token) => {
      const modelContext = deps.resolveModelContext(model)
      if (!modelContext) {
        return null
      }
      const lspRange = mapModelRangeToLsp(modelContext, range)
      if (!lspRange) {
        return null
      }
      const diagnostics = options.getCorrelatedDiagnostics(model, modelContext, context.markers)
      const responses = await dispatchLspDocumentRequest(
        deps,
        modelContext,
        'textDocument/codeAction',
        {
          textDocument: { uri: modelContext.documentUri },
          range: lspRange,
          context: {
            diagnostics,
            ...(context.only ? { only: [context.only] } : {}),
            triggerKind: context.trigger
          }
        },
        token
      )
      const actions: Monaco.languages.CodeAction[] = []
      for (const response of responses) {
        if (!Array.isArray(response.result)) {
          continue
        }
        for (const rawEntry of response.result) {
          if (!isPlainRecord(rawEntry)) {
            continue
          }
          const action = convertCodeActionEntry(
            deps,
            model,
            modelContext,
            rawEntry,
            context.markers
          )
          if (!action) {
            continue
          }
          resolutionMap.set(action, {
            isCurrent: response.isCurrent,
            serverId: response.serverId,
            context: modelContext,
            model,
            rawAction: rawEntry
          })
          actions.push(action)
        }
      }
      return { actions, dispose: () => {} }
    }
  }

  if (options.resolveProvider) {
    provider.resolveCodeAction = async (codeAction, token) => {
      const meta = resolutionMap.get(codeAction)
      if (!meta || codeAction.edit) {
        return codeAction
      }
      const responses = await dispatchLspDocumentRequest(
        deps,
        meta.context,
        'codeAction/resolve',
        meta.rawAction,
        token,
        { serverId: meta.serverId, isCurrent: meta.isCurrent }
      )
      const resolved = responses[0]?.result
      if (!isPlainRecord(resolved)) {
        return codeAction
      }
      const parsedEdit = parseLspWorkspaceEdit(resolved.edit)
      const edit = parsedEdit
        ? buildMonacoWorkspaceEditOrCustom(
            deps,
            meta.model,
            meta.context,
            parsedEdit,
            codeAction.title
          )
        : codeAction.edit
      const command = convertLspCommand(resolved.command) ?? codeAction.command
      return {
        ...codeAction,
        ...(edit ? { edit } : {}),
        ...(command ? { command } : {})
      }
    }
  }

  return provider
}
