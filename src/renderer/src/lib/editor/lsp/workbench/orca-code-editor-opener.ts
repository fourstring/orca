import type * as Monaco from 'monaco-editor'
import { detectLanguage } from '../../../../../../shared/editor-language/editor-language-detect'
import { useAppStore } from '../../../../store/index'
import type { OpenFile } from '../../../../store/slices/editor/types/open-file'
import type { OpenFileOptions } from '../../../../store/slices/editor/types/editor-files-slice'
import type { PendingEditorReveal } from '../../../../store/slices/editor/types/pending-editor-reveal'
import type { AppState } from '../../../../store/types'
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
  const fileId = state.openFile(params.file, params.options)
  if (params.reveal && params.file.language === 'markdown') {
    state.setMarkdownViewMode?.(fileId, 'source')
  }
  if (params.reveal && typeof state.setPendingEditorReveal === 'function') {
    const nextReveal: PendingEditorReveal = {
      filePath: params.file.filePath,
      fileId,
      line: params.reveal.line,
      column: params.reveal.column,
      matchLength: params.reveal.matchLength
    }
    state.setPendingEditorReveal(null)
    state.setPendingEditorReveal(nextReveal)
  }
  return true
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
