import { monaco } from '@/lib/editor/monaco/monaco-setup'
import { getLspDocumentSyncArbiter } from '@/lib/editor/lsp/document-sync/lsp-document-sync-arbiter'
import { isPlainRecord } from '@/lib/editor/lsp/monaco-bridge/lsp-monaco-protocol-codec'
import {
  MonacoLspCapabilityRegistry,
  setMonacoLspCapabilityRegistryForTesting
} from '@/lib/editor/lsp/monaco-bridge/monaco-lsp-capability-registry'
import { createLspRuntimeClient, LOCAL_LSP_HOST_ROUTE } from '@/runtime/lsp/lsp-runtime-client'
import type {
  LspServerPushEvent,
  LspSessionStatusSnapshot
} from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'

export const FIXTURE_PY_ORIGINAL_CODE = [
  'from dataclasses import dataclass',
  '',
  '@dataclass',
  'class MetricEngine:',
  '    scale: float = 1.0',
  '',
  '    def compute(self, values: list[float]) -> float:',
  '        return old_scale(sum(values), self.scale)'
].join('\n')

export const FIXTURE_PY_MODIFIED_CODE = [
  'from dataclasses import dataclass',
  '',
  '@dataclass',
  'class MetricEngine:',
  '    scale: float = 1.5',
  '',
  '    def compute(self, values: list[float]) -> float:',
  '        total = sum(values) * self.scale',
  '        return legacy_round(total)'
].join('\n')

const PY_TOKEN_TYPES = [
  'namespace',
  'class',
  'decorator',
  'function',
  'method',
  'parameter',
  'selfParameter',
  'property',
  'variable',
  'builtinType'
] as const

const PY_TOKEN_MODIFIERS = ['declaration', 'readonly', 'deprecated'] as const

type PyAbsToken = readonly [
  line: number,
  col: number,
  len: number,
  type: (typeof PY_TOKEN_TYPES)[number],
  mods?: readonly (typeof PY_TOKEN_MODIFIERS)[number][]
]

function encodePySemanticTokens(tokens: readonly PyAbsToken[]): number[] {
  const data: number[] = []
  let prevLine = 0
  let prevCol = 0
  for (const [line, col, len, type, mods = []] of tokens) {
    const deltaLine = line - prevLine
    const deltaCol = deltaLine === 0 ? col - prevCol : col
    const typeIdx = PY_TOKEN_TYPES.indexOf(type)
    let modMask = 0
    for (const mod of mods) {
      modMask |= 1 << PY_TOKEN_MODIFIERS.indexOf(mod)
    }
    data.push(deltaLine, deltaCol, len, typeIdx, modMask)
    prevLine = line
    prevCol = col
  }
  return data
}

const PY_ORIGINAL_SEMANTIC_DATA = encodePySemanticTokens([
  [0, 5, 11, 'namespace'],
  [0, 24, 9, 'decorator'],
  [2, 1, 9, 'decorator'],
  [3, 6, 12, 'class', ['declaration']],
  [4, 4, 5, 'property', ['declaration']],
  [4, 11, 5, 'builtinType'],
  [6, 8, 7, 'method', ['declaration']],
  [6, 16, 4, 'selfParameter', ['declaration']],
  [6, 22, 6, 'parameter', ['declaration']],
  [6, 30, 4, 'builtinType'],
  [6, 35, 5, 'builtinType'],
  [6, 45, 5, 'builtinType'],
  [7, 15, 9, 'function', ['deprecated']],
  [7, 25, 3, 'function'],
  [7, 29, 6, 'parameter'],
  [7, 38, 4, 'selfParameter'],
  [7, 43, 5, 'property']
])

const PY_MODIFIED_SEMANTIC_DATA = encodePySemanticTokens([
  [0, 5, 11, 'namespace'],
  [0, 24, 9, 'decorator'],
  [2, 1, 9, 'decorator'],
  [3, 6, 12, 'class', ['declaration']],
  [4, 4, 5, 'property', ['declaration']],
  [4, 11, 5, 'builtinType'],
  [6, 8, 7, 'method', ['declaration']],
  [6, 16, 4, 'selfParameter', ['declaration']],
  [6, 22, 6, 'parameter', ['declaration']],
  [6, 30, 4, 'builtinType'],
  [6, 35, 5, 'builtinType'],
  [6, 45, 5, 'builtinType'],
  [7, 8, 5, 'variable', ['declaration']],
  [7, 16, 3, 'function'],
  [7, 20, 6, 'parameter'],
  [7, 30, 4, 'selfParameter'],
  [7, 35, 5, 'property'],
  [8, 15, 12, 'function', ['deprecated']],
  [8, 28, 5, 'variable']
])

export type SemanticDiffFixtureTelemetry = {
  modeAOpenedUris: string[]
  shadowOpenedUris: string[]
  closedUris: string[]
  semanticTokenRequests: { uri: string; isShadow: boolean }[]
}

let activeSemanticTelemetry: SemanticDiffFixtureTelemetry = {
  modeAOpenedUris: [],
  shadowOpenedUris: [],
  closedUris: [],
  semanticTokenRequests: []
}

export function getActiveSemanticDiffFixtureTelemetry(): SemanticDiffFixtureTelemetry {
  return activeSemanticTelemetry
}

export function installSemanticDiffFixtureLspEnvironment(): void {
  const pushListeners = new Set<(event: LspServerPushEvent) => void>()
  const telemetry: SemanticDiffFixtureTelemetry = {
    modeAOpenedUris: [],
    shadowOpenedUris: [],
    closedUris: [],
    semanticTokenRequests: []
  }
  activeSemanticTelemetry = telemetry

  const session: LspSessionStatusSnapshot = {
    sessionKey: 'local|/workspace|basedpyright',
    serverId: 'basedpyright',
    displayName: 'BasedPyright',
    languageIds: ['python'],
    state: 'ready',
    projectRoot: '/workspace',
    executionHostId: 'local',
    diffSnapshotStrategy: 'shadow-sibling',
    trustedWorkspace: true,
    capabilities: {
      hoverProvider: true,
      semanticTokensProvider: {
        legend: {
          tokenTypes: [...PY_TOKEN_TYPES],
          tokenModifiers: [...PY_TOKEN_MODIFIERS]
        },
        full: true
      }
    }
  }

  const emitPush = (event: LspServerPushEvent): void => {
    queueMicrotask(() => {
      for (const cb of pushListeners) {
        cb(event)
      }
    })
  }

  const client = createLspRuntimeClient({
    subscribeRuntimeRpc: async (_target, _method, _params, handlers) => {
      const forward = (ev: LspServerPushEvent): void => handlers.onEvent(ev, 'fixture-runtime')
      pushListeners.add(forward)
      emitPush({ type: 'sessionStatus', session })
      return {
        unsubscribe: () => {
          pushListeners.delete(forward)
        }
      }
    },
    callHostRoute: async <TResult>(_route: unknown, method: string, rawParams: unknown) => {
      if (method === 'lsp.ensureSession' || method === 'lsp.statusList') {
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Mock host route returns session snapshot payload matching TResult.
        return { sessions: [session] } as TResult
      }
      if (method === 'lsp.syncDocument' && isPlainRecord(rawParams)) {
        const syncKind = typeof rawParams.syncKind === 'string' ? rawParams.syncKind : ''
        const documentUri = typeof rawParams.documentUri === 'string' ? rawParams.documentUri : ''
        const isShadow = rawParams.isShadowDocument === true
        if (syncKind === 'open') {
          if (isShadow) {
            telemetry.shadowOpenedUris.push(documentUri)
          } else {
            telemetry.modeAOpenedUris.push(documentUri)
          }
        } else if (syncKind === 'close') {
          telemetry.closedUris.push(documentUri)
        }
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Mock host route returns sync result matching TResult.
        return { syncedSessions: [session.sessionKey] } as TResult
      }
      if (
        method === 'lsp.request' &&
        isPlainRecord(rawParams) &&
        rawParams.method === 'textDocument/semanticTokens/full'
      ) {
        const documentUri = typeof rawParams.documentUri === 'string' ? rawParams.documentUri : ''
        const isShadow = rawParams.isShadowDocument === true
        telemetry.semanticTokenRequests.push({ uri: documentUri, isShadow })
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Mock host route returns semantic tokens payload matching TResult.
        return {
          responses: [
            {
              serverId: 'basedpyright',
              sessionKey: session.sessionKey,
              result: {
                resultId: isShadow ? 'py-orig-1' : 'py-mod-1',
                data: isShadow ? PY_ORIGINAL_SEMANTIC_DATA : PY_MODIFIED_SEMANTIC_DATA
              }
            }
          ]
        } as TResult
      }
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Default empty response matches TResult.
      return { responses: [] } as TResult
    }
  })

  const registry = new MonacoLspCapabilityRegistry({ monaco, client })
  setMonacoLspCapabilityRegistryForTesting(registry)

  // Pre-open the file as a primary editor view so DiffViewer's modified pane joins as secondary Mode A.
  const preOpenUri = monaco.Uri.parse('file:///workspace/src/analyzer.py')
  monaco.editor.getModel(preOpenUri)?.dispose()
  const preOpenModel = monaco.editor.createModel(FIXTURE_PY_MODIFIED_CODE, 'python', preOpenUri)
  getLspDocumentSyncArbiter(registry).attachModeAModel({
    model: preOpenModel,
    context: {
      route: LOCAL_LSP_HOST_ROUTE,
      folderPath: '/workspace',
      filePath: '/workspace/src/analyzer.py',
      languageId: 'python',
      documentUri: 'file:///workspace/src/analyzer.py'
    },
    role: 'primary'
  })
}
