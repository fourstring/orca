import { useCallback, useMemo, useSyncExternalStore } from 'react'
import type { editor, IDisposable } from 'monaco-editor'
import type { AppState } from '@/store/types'
import { useAppStoreFieldsWhen, useAppStoreKeyWhen } from '@/store/use-app-store-keys'
import { useShallow } from '@/store/shallow'
import { firstOpenFileById } from '@/store/slices/editor/tabs/workspace-editor-files'
import { pairingEnvironmentId } from '../../../../../../shared/remote-runtime/relay/relayed-wsl-host-id'
import {
  getRuntimeEnvironmentRevision,
  onRuntimeEnvironmentRevisionsPublished,
  resolveContinuedRuntimeEnvironmentRevision,
  runtimeEnvironmentLifetime
} from '../../../../runtime/rpc/environment-revisions/runtime-environment-revision'
import type { LspModelContext } from '../monaco-bridge/lsp-model-context-store'
import {
  lspScopeKeys,
  resolveLspWorkspaceFileScope,
  type LspWorkspaceFileScopeInput
} from './lsp-workspace-file-scope'

type ScopeState = Pick<AppState, (typeof lspScopeKeys)[number]>

export function useLspEditorModel<Model>(
  instance: {
    getModel: () => Model | null
    onDidChangeModel: (notify: () => void) => IDisposable
  } | null
): Model | null {
  const subscribe = useCallback(
    (notify: () => void) => {
      const subscription = instance?.onDidChangeModel(notify)
      return () => subscription?.dispose()
    },
    [instance]
  )
  return useSyncExternalStore(subscribe, () => instance?.getModel() ?? null)
}

function useScopeSelector(
  params: LspWorkspaceFileScopeInput,
  openFile?: AppState['openFiles'][number]
) {
  return useShallow((state: ScopeState) => {
    const resolved = resolveLspWorkspaceFileScope(params, state, openFile)
    if (!resolved) {
      return null
    }
    const { route, ...fields } = resolved
    const environmentId = route.target.kind === 'environment' ? route.target.environmentId : null
    if (environmentId) {
      const pairing = pairingEnvironmentId(environmentId)
      if (
        state.removedRuntimeEnvironmentIds.has(pairing) ||
        state.removedRuntimeEnvironmentIds.has(environmentId)
      ) {
        return null
      }
    }
    const revision =
      openFile?.operationProvenance?.generation.runtimePairingRevision ??
      params.resourceOwner?.capturedPairingRevision
    return { ...fields, at: route.at, environmentId, revision }
  })
}

type SelectedScope = ReturnType<ReturnType<typeof useScopeSelector>>
const noSubscription = (): (() => void) => () => {}

function usePairingAvailable(scope: SelectedScope): boolean {
  const environmentId = scope?.environmentId
  const pairing = environmentId && pairingEnvironmentId(environmentId)
  const lifetime = useMemo(() => (pairing ? runtimeEnvironmentLifetime(pairing) : null), [pairing])
  return useSyncExternalStore(
    pairing ? onRuntimeEnvironmentRevisionsPublished : noSubscription,
    () => {
      if (!pairing || !environmentId) {
        return true
      }
      return (
        !lifetime?.signal.aborted &&
        getRuntimeEnvironmentRevision(pairing) !== undefined &&
        resolveContinuedRuntimeEnvironmentRevision(environmentId, scope?.revision) ===
          getRuntimeEnvironmentRevision(environmentId)
      )
    }
  )
}

function useModelContext(scope: SelectedScope): LspModelContext | null {
  return useMemo((): LspModelContext | null => {
    if (!scope) {
      return null
    }
    const { at, environmentId, revision: _revision, ...fields } = scope
    return {
      ...fields,
      route: {
        at,
        target: environmentId ? { kind: 'environment', environmentId } : { kind: 'local' }
      }
    }
  }, [scope])
}

export function useLspWorkspaceFileScope(
  enabled: boolean,
  params: LspWorkspaceFileScopeInput
): LspModelContext | null {
  const openFile = useAppStoreKeyWhen(
    enabled,
    'openFiles',
    (files) => (params.fileId && files ? firstOpenFileById(files, params.fileId) : undefined),
    undefined
  )
  const select = useScopeSelector(params, openFile)
  const scope = useAppStoreFieldsWhen(enabled, lspScopeKeys, select, null)
  const available = usePairingAvailable(scope)
  return useModelContext(available ? scope : null)
}

function useDiffEditorModelIds(instance: editor.IDiffEditor | null): {
  readonly originalModelId: string | undefined
  readonly modifiedModelId: string | undefined
} {
  const subscribe = useCallback(
    (notify: () => void) => {
      if (!instance) {
        return () => {}
      }
      const sub = instance.onDidChangeModel(notify)
      const origSub = instance.getOriginalEditor().onDidChangeModel(notify)
      const modSub = instance.getModifiedEditor().onDidChangeModel(notify)
      return () => {
        sub.dispose()
        origSub.dispose()
        modSub.dispose()
      }
    },
    [instance]
  )
  // Primitive snapshot prevents infinite re-renders when getModel() allocates a fresh pair wrapper.
  const pairKey = useSyncExternalStore(subscribe, () => {
    const models = instance?.getModel()
    const orig = models?.original
    const mod = models?.modified
    return orig && mod ? `${orig.id}\0${mod.id}` : ''
  })
  if (!pairKey) {
    return { originalModelId: undefined, modifiedModelId: undefined }
  }
  const sep = pairKey.indexOf('\0')
  return {
    originalModelId: pairKey.slice(0, sep),
    modifiedModelId: pairKey.slice(sep + 1)
  }
}

export function useDiffLspScopes(
  instance: editor.IDiffEditor | null,
  params: LspWorkspaceFileScopeInput & { originalFilePath?: string }
) {
  const { originalModelId, modifiedModelId } = useDiffEditorModelIds(instance)
  const hasModels = Boolean(originalModelId && modifiedModelId)
  const selectModified = useScopeSelector(params)
  const selectOriginal = useScopeSelector({
    ...params,
    filePath: params.originalFilePath ?? params.filePath
  })
  const scopes = useAppStoreFieldsWhen(
    hasModels,
    lspScopeKeys,
    useShallow((state: ScopeState) => {
      const modified = selectModified(state)
      return {
        modified,
        original:
          params.originalFilePath && params.originalFilePath !== params.filePath
            ? selectOriginal(state)
            : modified
      }
    }),
    null
  )
  const available = usePairingAvailable(scopes?.modified ?? scopes?.original ?? null)
  return {
    originalModelId,
    modifiedModelId,
    originalContext: useModelContext(available ? (scopes?.original ?? null) : null),
    modifiedContext: useModelContext(available ? (scopes?.modified ?? null) : null)
  }
}
