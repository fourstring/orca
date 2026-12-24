import type * as Monaco from 'monaco-editor'
import { normalizeSelectedTextForFileSearch } from '@/lib/files/search/file-search-selection'
import { buildLanguageCapabilityProfile } from '@/lib/editor/lsp/monaco-bridge/lsp-capability-matcher'
import { monacoPositionToLsp } from '@/lib/editor/lsp/monaco-bridge/lsp-monaco-protocol-codec'
import { requestReadyLspDocument } from '@/lib/editor/lsp/monaco-bridge/lsp-ready-document-request'
import {
  getMonacoLspCapabilityRegistry,
  type MonacoLspCapabilityRegistry
} from '@/lib/editor/lsp/monaco-bridge/monaco-lsp-capability-registry'

type MonacoCodebaseSearchModel = {
  getValueInRange: (range: Monaco.IRange) => string
  getWordAtPosition: (position: Monaco.IPosition) => { word: string } | null
}

type MonacoCodebaseSearchSelection = Monaco.IRange & {
  isEmpty: () => boolean
}

type MonacoReferenceTriggerAction = {
  run: () => Promise<void> | void
}

export type MonacoReferencesOrSearchEditor = {
  getModel: () => Monaco.editor.ITextModel | null
  getSelection: () => MonacoCodebaseSearchSelection | null
  getPosition: () => Monaco.IPosition | null
  getAction: (id: string) => MonacoReferenceTriggerAction | null
  trigger?: (source: string | null | undefined, handlerId: string, payload?: unknown) => void
}

export type MonacoReferencesOrSearchResult = 'lsp-references' | 'codebase-search' | 'none'

const SEMANTIC_REFERENCES_ACTION_IDS = [
  'editor.action.referenceSearch.trigger',
  'editor.action.goToReferences'
] as const

export function getMonacoCodebaseSearchQuery(
  model: MonacoCodebaseSearchModel | null,
  selection: MonacoCodebaseSearchSelection | null,
  position: Monaco.IPosition | null
): string | null {
  if (!model) {
    return null
  }

  if (selection && !selection.isEmpty()) {
    const selectedQuery = normalizeSelectedTextForFileSearch(model.getValueInRange(selection))
    if (selectedQuery) {
      return selectedQuery
    }
  }

  if (!position) {
    return null
  }

  return normalizeSelectedTextForFileSearch(model.getWordAtPosition(position)?.word)
}

function isMultiWordOrMultiLineSelection(
  model: MonacoCodebaseSearchModel,
  selection: MonacoCodebaseSearchSelection | null
): boolean {
  if (!selection || selection.isEmpty()) {
    return false
  }
  if (selection.startLineNumber !== selection.endLineNumber) {
    return true
  }
  return /\s/.test(model.getValueInRange(selection).trim())
}

function resolveDefaultLspRegistry(): MonacoLspCapabilityRegistry | null {
  try {
    return getMonacoLspCapabilityRegistry()
  } catch {
    return null
  }
}

export function hasActiveLspReferenceProvider(
  model: Monaco.editor.ITextModel | null,
  registry: MonacoLspCapabilityRegistry | null = resolveDefaultLspRegistry()
): boolean {
  if (!model || !registry) {
    return false
  }
  const context = registry.resolveModelLspContext(model)
  if (!context) {
    return false
  }
  const sessions = registry.client.getSessionsForScope({
    route: context.route,
    filePath: context.filePath,
    skipProjectRootContainment: context.isShadowDocument,
    languageId: context.languageId
  })
  return buildLanguageCapabilityProfile(sessions, context.languageId, context.filePath).references
}

async function hasNonEmptyLspReferencesAtPosition(
  model: Monaco.editor.ITextModel,
  position: Monaco.IPosition,
  registry: MonacoLspCapabilityRegistry,
  isCurrent: () => boolean
): Promise<boolean> {
  const context = registry.resolveModelLspContext(model)
  if (!context) {
    return false
  }
  const lspPosition = context.mapPositionToLsp
    ? context.mapPositionToLsp(position)
    : monacoPositionToLsp(position)
  if (!lspPosition) {
    return false
  }
  const response = await requestReadyLspDocument(
    registry.client,
    context,
    'textDocument/references',
    {
      textDocument: { uri: context.documentUri },
      position: lspPosition,
      context: { includeDeclaration: true }
    },
    { isCurrent }
  )
  return (
    response.status === 'ok' &&
    response.responses.some(
      (item) => item.isCurrent() && Array.isArray(item.result) && item.result.length > 0
    )
  )
}

export async function triggerMonacoReferencesOrCodebaseSearch(
  editorInstance: MonacoReferencesOrSearchEditor,
  onFallbackCodebaseSearch: (query: string) => void,
  options?: { registry?: MonacoLspCapabilityRegistry | null }
): Promise<MonacoReferencesOrSearchResult> {
  const model = editorInstance.getModel()
  const selection = editorInstance.getSelection()
  const position = editorInstance.getPosition()
  if (!model) {
    return 'none'
  }

  const registry =
    options && 'registry' in options ? (options.registry ?? null) : resolveDefaultLspRegistry()

  if (
    position &&
    !isMultiWordOrMultiLineSelection(model, selection) &&
    registry &&
    hasActiveLspReferenceProvider(model, registry)
  ) {
    const version = model.getVersionId()
    const isCurrent = (): boolean => {
      const cursor = editorInstance.getPosition()
      return (
        editorInstance.getModel() === model &&
        !model.isDisposed() &&
        model.getVersionId() === version &&
        cursor?.lineNumber === position.lineNumber &&
        cursor.column === position.column
      )
    }
    const hasReferences = await hasNonEmptyLspReferencesAtPosition(
      model,
      position,
      registry,
      isCurrent
    )
    if (!isCurrent()) {
      return 'none'
    }
    if (hasReferences) {
      for (const actionId of SEMANTIC_REFERENCES_ACTION_IDS) {
        const action = editorInstance.getAction(actionId)
        if (action) {
          await action.run()
          return 'lsp-references'
        }
      }
      // Monaco 0.55 registers referenceSearch/goToReferences via registerAction2 (CommandsRegistry), not editor._actions.
      if (typeof editorInstance.trigger === 'function') {
        editorInstance.trigger('orca.lsp', SEMANTIC_REFERENCES_ACTION_IDS[0], undefined)
        return 'lsp-references'
      }
    }
  }

  const query = getMonacoCodebaseSearchQuery(model, selection, position)
  if (!query) {
    return 'none'
  }
  onFallbackCodebaseSearch(query)
  return 'codebase-search'
}
