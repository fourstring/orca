import type * as Monaco from 'monaco-editor'
import {
  dispatchLspDocumentRequest,
  mapModelPositionToLsp,
  type LspAdapterRuntimeDeps
} from './lsp-adapter-request-dispatch'
import { isPlainRecord, lspMarkupToMonacoMarkdown } from './lsp-monaco-protocol-codec'

function convertParameterInfo(raw: unknown): Monaco.languages.ParameterInformation | null {
  if (!isPlainRecord(raw)) {
    return null
  }
  let label: string | [number, number] | null = null
  if (typeof raw.label === 'string') {
    label = raw.label
  } else if (
    Array.isArray(raw.label) &&
    raw.label.length === 2 &&
    typeof raw.label[0] === 'number' &&
    typeof raw.label[1] === 'number'
  ) {
    label = [raw.label[0], raw.label[1]]
  }
  if (label === null) {
    return null
  }
  const documentation = lspMarkupToMonacoMarkdown(raw.documentation)
  return { label, ...(documentation ? { documentation } : {}) }
}

function convertSignatureInfo(raw: unknown): Monaco.languages.SignatureInformation | null {
  if (!isPlainRecord(raw) || typeof raw.label !== 'string') {
    return null
  }
  const documentation = lspMarkupToMonacoMarkdown(raw.documentation)
  const parameters = Array.isArray(raw.parameters)
    ? raw.parameters
        .map(convertParameterInfo)
        .filter((param): param is Monaco.languages.ParameterInformation => param !== null)
    : []
  return {
    label: raw.label,
    parameters,
    ...(documentation ? { documentation } : {}),
    ...(typeof raw.activeParameter === 'number' ? { activeParameter: raw.activeParameter } : {})
  }
}

export function createLspSignatureHelpProvider(
  deps: LspAdapterRuntimeDeps,
  options: { triggerCharacters: string[]; retriggerCharacters: string[] }
): Monaco.languages.SignatureHelpProvider {
  return {
    ...(options.triggerCharacters.length > 0
      ? { signatureHelpTriggerCharacters: options.triggerCharacters }
      : {}),
    ...(options.retriggerCharacters.length > 0
      ? { signatureHelpRetriggerCharacters: options.retriggerCharacters }
      : {}),
    provideSignatureHelp: async (model, position, token, context) => {
      const modelContext = deps.resolveModelContext(model)
      if (!modelContext) {
        return null
      }
      const lspPosition = mapModelPositionToLsp(modelContext, position)
      if (!lspPosition) {
        return null
      }
      const responses = await dispatchLspDocumentRequest(
        deps,
        modelContext,
        'textDocument/signatureHelp',
        {
          textDocument: { uri: modelContext.documentUri },
          position: lspPosition,
          context: {
            triggerKind: context.triggerKind,
            isRetrigger: context.isRetrigger,
            ...(context.triggerCharacter ? { triggerCharacter: context.triggerCharacter } : {})
          }
        },
        token
      )
      for (const response of responses) {
        const result = response.result
        if (!isPlainRecord(result) || !Array.isArray(result.signatures)) {
          continue
        }
        const signatures = result.signatures
          .map(convertSignatureInfo)
          .filter((sig): sig is Monaco.languages.SignatureInformation => sig !== null)
        if (signatures.length === 0) {
          continue
        }
        return {
          value: {
            signatures,
            activeSignature:
              typeof result.activeSignature === 'number' ? result.activeSignature : 0,
            activeParameter: typeof result.activeParameter === 'number' ? result.activeParameter : 0
          },
          dispose: () => {}
        }
      }
      return null
    }
  }
}
