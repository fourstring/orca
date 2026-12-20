import type * as Monaco from 'monaco-editor'
import { detectLanguage } from '../../../../../../shared/editor-language/editor-language-detect'
import { lineRevealNeedsSourceView } from '@/components/editor/view-mode/markdown-preview-controls'
import { getRuntimeEnvironmentRevision } from '../../../../runtime/rpc/environment-revisions/runtime-environment-revision'
import type { HostRoute } from '../../../../runtime/rpc/targets/runtime-client-target'
import { useAppStore } from '../../../../store/index'
import type { OpenFile } from '../../../../store/slices/editor/types/open-file'
import type { OpenFileOptions } from '../../../../store/slices/editor/types/editor-files-slice'
import type { PendingEditorReveal } from '../../../../store/slices/editor/types/pending-editor-reveal'
import type { AppState } from '../../../../store/types'
import { getPendingCrossFileTarget } from '../../navigation/monaco-navigation-context'
import {
  buildEditorOriginLocation,
  recordNavigationHistoryJump
} from '../../navigation/monaco-navigation-history-controller'
import {
  getLspExternalDefinitionAllowanceCache,
  type LspExternalDefinitionAllowanceCache,
  type LspModelContext
} from '../monaco-bridge/lsp-model-context-store'
import { getMonacoLspCapabilityRegistry } from '../monaco-bridge/monaco-lsp-capability-registry'
import {
  applySameModelReveal,
  resolveLspNavigationTarget,
  selectionOrPositionToReveal,
  type LspRevealLocation
} from './lsp-target-file-locator'

export type OrcaCodeEditorOpenerOpenTab = (params: {
  file: Omit<OpenFile, 'id' | 'isDirty'>
  options: OpenFileOptions
  reveal: LspRevealLocation | null
}) => boolean

export type OrcaCodeEditorOpenerDeps = {
  getState?: () => AppState
  resolveModelContext?: (model: Monaco.editor.ITextModel) => LspModelContext | null
  getAllowanceCache?: () => LspExternalDefinitionAllowanceCache
  openTab?: OrcaCodeEditorOpenerOpenTab
}

type RegisterEditorOpenerHost = {
  editor: Pick<typeof Monaco.editor, 'registerEditorOpener'>
}

function defaultOpenTabThroughStore(
  getState: () => AppState,
  params: {
    file: Omit<OpenFile, 'id' | 'isDirty'>
    options: OpenFileOptions
    reveal: LspRevealLocation | null
  }
): boolean {
  const state = getState()
  if (typeof state.openFile !== 'function') {
    return false
  }
  // Open via EditorSlice.openFile -> openWorkspaceEditorItem -> openEditorTabThroughLayoutOwner.
  const opened = state.openFile(params.file, {
    ...params.options,
    requireSelectionForResult: true
  })
  const expectExternalLsp =
    params.file.readOnly === true && Boolean(params.file.lspExternalDefinitionToken)
  const finishReveal = (fileId: string | undefined): void => {
    if (!fileId) {
      return
    }
    const latestState = getState()
    const openedFile = latestState.openFiles?.find((entry) => entry.id === fileId)
    if (openedFile) {
      const openedIsExternal =
        openedFile.readOnly === true && Boolean(openedFile.lspExternalDefinitionToken)
      if (expectExternalLsp !== openedIsExternal) {
        return
      }
    }
    if (params.reveal && lineRevealNeedsSourceView(params.file.filePath, params.file.language)) {
      latestState.setMarkdownViewMode?.(fileId, 'source')
    }
    if (params.reveal && typeof latestState.setPendingEditorReveal === 'function') {
      const nextReveal: PendingEditorReveal = {
        filePath: params.file.filePath,
        fileId,
        line: params.reveal.line,
        column: params.reveal.column,
        matchLength: params.reveal.matchLength
      }
      latestState.setPendingEditorReveal(null)
      latestState.setPendingEditorReveal(nextReveal)
    }
  }
  if (typeof opened === 'string') {
    finishReveal(opened)
  } else {
    void opened.then(finishReveal)
  }
  return true
}

function recordLspCrossFileHistory(
  source: Monaco.editor.ICodeEditor,
  target: {
    worktreeId: string
    filePath: string
    relativePath: string
    runtimeEnvironmentId?: string | null
    externalSource?: 'lsp-definition'
    executionHostId?: HostRoute['at']
    runtimePairingRevision?: number
  },
  reveal: LspRevealLocation | null
): void {
  if (typeof source.getPosition !== 'function') {
    return
  }
  const originLocation = buildEditorOriginLocation(source)
  if (!originLocation) {
    return
  }
  recordNavigationHistoryJump(originLocation, {
    worktreeId: target.worktreeId,
    filePath: target.filePath,
    relativePath: target.relativePath,
    runtimeEnvironmentId: target.runtimeEnvironmentId ?? null,
    line: reveal?.line ?? 1,
    column: reveal?.column ?? 1,
    mode: 'edit',
    ...(target.externalSource ? { externalSource: target.externalSource } : {}),
    ...(target.executionHostId ? { executionHostId: target.executionHostId } : {}),
    ...(target.runtimePairingRevision !== undefined
      ? { runtimePairingRevision: target.runtimePairingRevision }
      : {})
  })
}

function defaultResolveModelContext(model: Monaco.editor.ITextModel): LspModelContext | null {
  try {
    return getMonacoLspCapabilityRegistry().resolveModelLspContext(model)
  } catch {
    return null
  }
}

export function createOrcaCodeEditorOpener(
  deps: OrcaCodeEditorOpenerDeps = {}
): Monaco.editor.ICodeEditorOpener {
  const getState = deps.getState ?? (() => useAppStore.getState())
  const resolveContext = deps.resolveModelContext ?? defaultResolveModelContext
  const getAllowanceCache = deps.getAllowanceCache ?? getLspExternalDefinitionAllowanceCache
  const openTab = deps.openTab ?? ((params) => defaultOpenTabThroughStore(getState, params))

  return {
    openCodeEditor(
      source: Monaco.editor.ICodeEditor,
      resource: Monaco.Uri,
      selectionOrPosition?: Monaco.IRange | Monaco.IPosition
    ): boolean | Promise<boolean> {
      // Yield to upstream's tree-sitter opener when this URI was registered as a pending tree-sitter cross-file target.
      if (getPendingCrossFileTarget(resource.toString())) {
        return false
      }
      const sourceModel = source.getModel()
      const sourceContext = sourceModel ? resolveContext(sourceModel) : null
      const target = resolveLspNavigationTarget({
        resource,
        sourceModel,
        sourceContext,
        state: getState(),
        allowanceCache: getAllowanceCache()
      })

      if (target.kind === 'denied') {
        return false
      }
      if (target.kind === 'same-model') {
        applySameModelReveal(source, selectionOrPosition)
        return true
      }

      const reveal = selectionOrPositionToReveal(selectionOrPosition)
      const language = detectLanguage(target.filePath)

      if (target.kind === 'in-workspace') {
        recordLspCrossFileHistory(
          source,
          {
            worktreeId: target.worktreeId,
            filePath: target.filePath,
            relativePath: target.relativePath,
            runtimeEnvironmentId: target.runtimeEnvironmentId
          },
          reveal
        )
        return openTab({
          file: {
            filePath: target.filePath,
            relativePath: target.relativePath,
            worktreeId: target.worktreeId,
            runtimeEnvironmentId: target.runtimeEnvironmentId,
            language,
            mode: 'edit'
          },
          options: {
            focusEditor: true,
            suppressActiveRuntimeFallback: target.runtimeEnvironmentId === null
          },
          reveal
        })
      }

      const runtimePairingRevision =
        target.runtimeEnvironmentId !== null
          ? getRuntimeEnvironmentRevision(target.runtimeEnvironmentId)
          : undefined
      recordLspCrossFileHistory(
        source,
        {
          worktreeId: target.worktreeId,
          filePath: target.filePath,
          relativePath: target.filePath,
          runtimeEnvironmentId: target.runtimeEnvironmentId,
          externalSource: 'lsp-definition',
          executionHostId: target.route.at,
          runtimePairingRevision
        },
        reveal
      )
      return openTab({
        file: {
          filePath: target.filePath,
          relativePath: target.filePath,
          worktreeId: target.worktreeId,
          runtimeEnvironmentId: target.runtimeEnvironmentId,
          language,
          mode: 'edit',
          readOnly: true,
          lspExternalDefinitionToken: target.allowance.token
        },
        options: {
          focusEditor: true,
          suppressActiveRuntimeFallback: target.runtimeEnvironmentId === null
        },
        reveal
      })
    }
  }
}

let activeRegistration: Monaco.IDisposable | null = null
let activeOverrideDeps: OrcaCodeEditorOpenerDeps | null = null

export function setOrcaCodeEditorOpenerDepsForTesting(deps: OrcaCodeEditorOpenerDeps | null): void {
  activeOverrideDeps = deps
}

export function installOrcaCodeEditorOpener(
  monacoApi: RegisterEditorOpenerHost,
  deps?: OrcaCodeEditorOpenerDeps
): Monaco.IDisposable {
  if (activeRegistration && !deps) {
    return activeRegistration
  }
  activeRegistration?.dispose()
  const registration = monacoApi.editor.registerEditorOpener({
    openCodeEditor(source, resource, selectionOrPosition) {
      const effectiveDeps = activeOverrideDeps ?? deps ?? {}
      return createOrcaCodeEditorOpener(effectiveDeps).openCodeEditor(
        source,
        resource,
        selectionOrPosition
      )
    }
  })
  activeRegistration = registration
  return {
    dispose: () => {
      registration.dispose()
      if (activeRegistration === registration) {
        activeRegistration = null
      }
    }
  }
}
