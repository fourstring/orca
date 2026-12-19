import path from 'node:path'
import type { LspTextDocumentContentChangeEvent } from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { isPlainObjectRecord } from '../process-launch/lsp-file-uri-codec'

const SEMANTIC_TOKEN_TYPES = [
  'namespace',
  'type',
  'class',
  'enum',
  'interface',
  'struct',
  'typeParameter',
  'parameter',
  'variable',
  'property',
  'enumMember',
  'event',
  'function',
  'method',
  'macro',
  'keyword',
  'modifier',
  'comment',
  'string',
  'number',
  'regexp',
  'operator',
  'decorator'
]

const SEMANTIC_TOKEN_MODIFIERS = [
  'declaration',
  'definition',
  'readonly',
  'static',
  'deprecated',
  'abstract',
  'async',
  'modification',
  'documentation',
  'defaultLibrary'
]

const CODE_ACTION_KINDS = [
  '',
  'quickfix',
  'refactor',
  'refactor.extract',
  'refactor.inline',
  'refactor.rewrite',
  'source',
  'source.organizeImports',
  'source.fixAll'
]

export function buildLspClientCapabilities(): Record<string, unknown> {
  return {
    general: {
      positionEncodings: ['utf-16'],
      staleRequestSupport: {
        cancel: true,
        retryOnContentModified: [
          'textDocument/semanticTokens/full',
          'textDocument/semanticTokens/range',
          'textDocument/semanticTokens/full/delta',
          'textDocument/inlayHint'
        ]
      }
    },
    textDocument: {
      synchronization: {
        dynamicRegistration: true,
        willSave: false,
        willSaveWaitUntil: false,
        didSave: true
      },
      completion: {
        dynamicRegistration: true,
        contextSupport: true,
        completionItem: {
          snippetSupport: true,
          commitCharactersSupport: true,
          documentationFormat: ['markdown', 'plaintext'],
          deprecatedSupport: true,
          preselectSupport: true,
          insertReplaceSupport: true,
          labelDetailsSupport: true,
          resolveSupport: {
            properties: ['documentation', 'detail', 'additionalTextEdits']
          }
        }
      },
      hover: {
        dynamicRegistration: true,
        contentFormat: ['markdown', 'plaintext']
      },
      signatureHelp: {
        dynamicRegistration: true,
        contextSupport: true,
        signatureInformation: {
          documentationFormat: ['markdown', 'plaintext'],
          parameterInformation: { labelOffsetSupport: true },
          activeParameterSupport: true
        }
      },
      declaration: { dynamicRegistration: true, linkSupport: true },
      definition: { dynamicRegistration: true, linkSupport: true },
      typeDefinition: { dynamicRegistration: true, linkSupport: true },
      implementation: { dynamicRegistration: true, linkSupport: true },
      references: { dynamicRegistration: true },
      documentHighlight: { dynamicRegistration: true },
      documentSymbol: { dynamicRegistration: true, hierarchicalDocumentSymbolSupport: true },
      codeAction: {
        dynamicRegistration: true,
        isPreferredSupport: true,
        dataSupport: true,
        codeActionLiteralSupport: { codeActionKind: { valueSet: CODE_ACTION_KINDS } },
        resolveSupport: { properties: ['edit', 'command'] }
      },
      formatting: { dynamicRegistration: true },
      rangeFormatting: { dynamicRegistration: true },
      onTypeFormatting: { dynamicRegistration: true },
      rename: { dynamicRegistration: true, prepareSupport: true },
      publishDiagnostics: {
        relatedInformation: true,
        tagSupport: { valueSet: [1, 2] },
        versionSupport: true,
        codeDescriptionSupport: true,
        dataSupport: true
      },
      inlayHint: {
        dynamicRegistration: true,
        resolveSupport: {
          properties: ['tooltip', 'textEdits', 'label.tooltip', 'label.location', 'label.command']
        }
      },
      semanticTokens: {
        dynamicRegistration: true,
        requests: { range: true, full: { delta: true } },
        tokenTypes: SEMANTIC_TOKEN_TYPES,
        tokenModifiers: SEMANTIC_TOKEN_MODIFIERS,
        formats: ['relative'],
        overlappingTokenSupport: false,
        multilineTokenSupport: true
      },
      callHierarchy: { dynamicRegistration: true }
    },
    workspace: {
      applyEdit: true,
      workspaceEdit: {
        documentChanges: true,
        resourceOperations: ['create', 'rename', 'delete'],
        failureHandling: 'textOnlyTransactional'
      },
      didChangeConfiguration: { dynamicRegistration: true },
      didChangeWatchedFiles: { dynamicRegistration: true, relativePatternSupport: true },
      symbol: { dynamicRegistration: true },
      configuration: true,
      workspaceFolders: true,
      semanticTokens: { refreshSupport: true },
      inlayHint: { refreshSupport: true }
    },
    window: {
      workDoneProgress: true
    }
  }
}

export function buildLspInitializeParams(params: {
  projectRoot: string
  projectRootUri: string
  isWslGuest: boolean
  initializationOptions?: Readonly<Record<string, unknown>>
}): Record<string, unknown> {
  const folderName =
    path.posix.basename(params.projectRoot.replace(/\\/g, '/').replace(/\/+$/, '')) || 'workspace'
  return {
    // WSL guests run in a distinct Linux PID namespace where a Windows host PID causes ESRCH exit.
    processId: params.isWslGuest ? null : process.pid,
    clientInfo: { name: 'Orca' },
    rootPath: params.projectRoot,
    rootUri: params.projectRootUri,
    workspaceFolders: [{ uri: params.projectRootUri, name: folderName }],
    ...(params.initializationOptions !== undefined
      ? { initializationOptions: params.initializationOptions }
      : {}),
    capabilities: buildLspClientCapabilities()
  }
}

function utf16PositionToOffset(text: string, line: number, character: number): number {
  let currentLine = 0
  let index = 0
  while (currentLine < line && index < text.length) {
    const code = text.charCodeAt(index)
    if (code === 13 && text.charCodeAt(index + 1) === 10) {
      index += 2
    } else if (code === 10 || code === 13) {
      index += 1
    } else {
      index += 1
      continue
    }
    currentLine += 1
  }
  let lineEnd = index
  while (lineEnd < text.length) {
    const code = text.charCodeAt(lineEnd)
    if (code === 10 || code === 13) {
      break
    }
    lineEnd += 1
  }
  return Math.min(index + character, lineEnd)
}

export function applyTextDocumentContentChanges(
  currentText: string,
  changes: readonly LspTextDocumentContentChangeEvent[]
): string {
  let text = currentText
  for (const change of changes) {
    if ('range' in change && change.range !== undefined) {
      const startOffset = utf16PositionToOffset(
        text,
        change.range.start.line,
        change.range.start.character
      )
      const endOffset = utf16PositionToOffset(
        text,
        change.range.end.line,
        change.range.end.character
      )
      text = `${text.slice(0, startOffset)}${change.text}${text.slice(endOffset)}`
    } else {
      text = change.text
    }
  }
  return text
}

export function lookupConfigurationSection(
  settings: Readonly<Record<string, unknown>> | undefined,
  section: string | undefined
): unknown {
  if (!settings) {
    return null
  }
  if (!section) {
    return settings
  }
  if (Object.hasOwn(settings, section)) {
    return settings[section]
  }
  let cursor: unknown = settings
  for (const part of section.split('.')) {
    if (!isPlainObjectRecord(cursor)) {
      return null
    }
    cursor = cursor[part]
  }
  return cursor === undefined ? null : cursor
}
