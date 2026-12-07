import type { PreloadApi } from '../../../../preload/api-types'
import type { GitHistoryRefs } from '../../../../shared/git/history/git-history-types'
import type {
  OrcaWindowsBridgeApi,
  WindowBusEnvelope,
  WorktreeKeyedUIPreferencePatch
} from '../../../../shared/multi-window/window-bus-protocol'
import type { WindowBootstrapSnapshot } from '../../../../shared/multi-window/window-descriptor-types'
import type { PersistedUIState } from '../../../../shared/orca-profiles/persisted-ui-state-types'
import { noopUnsubscribe } from './web-storage'

const WEB_PRIMARY_BOOTSTRAP: WindowBootstrapSnapshot = Object.freeze({
  windowId: 'win_primary',
  role: 'primary',
  slotKey: 'primary',
  surfaceKind: null
})

type WebUiPreferenceAdapter = Pick<PreloadApi['ui'], 'get' | 'set' | 'setWithAck'>

export type CreateWebWindowsApiOptions = {
  getUiApi?: () => WebUiPreferenceAdapter | undefined
}

function isUnsafeObjectKey(key: string): boolean {
  return key === '__proto__' || key === 'constructor' || key === 'prototype'
}

function isGitHistoryRefs(value: unknown): value is GitHistoryRefs {
  if (value === 'head' || value === 'all') {
    return true
  }
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
}

function isStringValue(value: unknown): value is string {
  return typeof value === 'string'
}

function isBooleanValue(value: unknown): value is boolean {
  return typeof value === 'boolean'
}

function applyWorktreeKeyedPatch<TValue>(
  existing: Record<string, TValue> | undefined,
  patch: WorktreeKeyedUIPreferencePatch,
  isValue: (value: unknown) => value is TValue
): Record<string, TValue> {
  const nextMap: Record<string, TValue> =
    existing && typeof existing === 'object' ? { ...existing } : {}
  if (patch.set) {
    for (const [key, value] of Object.entries(patch.set)) {
      if (!isUnsafeObjectKey(key) && isValue(value)) {
        nextMap[key] = value
      }
    }
  }
  if (patch.delete) {
    for (const key of patch.delete) {
      if (!isUnsafeObjectKey(key)) {
        delete nextMap[key]
      }
    }
  }
  return nextMap
}

function buildWorktreeKeyedUIUpdate(
  currentUI: PersistedUIState,
  patch: WorktreeKeyedUIPreferencePatch
): Partial<PersistedUIState> {
  switch (patch.field) {
    case 'gitGraphFiltersByWorktree':
      return {
        gitGraphFiltersByWorktree: applyWorktreeKeyedPatch(
          currentUI.gitGraphFiltersByWorktree,
          patch,
          isGitHistoryRefs
        )
      }
    case 'explorerDisplayRootByWorktree':
      return {
        explorerDisplayRootByWorktree: applyWorktreeKeyedPatch(
          currentUI.explorerDisplayRootByWorktree,
          patch,
          isStringValue
        )
      }
    case 'showDotfilesByWorktree':
      return {
        showDotfilesByWorktree: applyWorktreeKeyedPatch(
          currentUI.showDotfilesByWorktree,
          patch,
          isBooleanValue
        )
      }
    case 'notificationsMutedByWorktree':
      return {
        notificationsMutedByWorktree: applyWorktreeKeyedPatch(
          currentUI.notificationsMutedByWorktree,
          patch,
          isBooleanValue
        )
      }
  }
}

function shouldDeliverToWebPrimary(target: WindowBusEnvelope['target']): boolean {
  switch (target.kind) {
    case 'unicast':
      return target.windowId === WEB_PRIMARY_BOOTSTRAP.windowId
    case 'broadcast':
      return !target.excludeSelf
    case 'surface-owner':
    case 'main':
      return false
  }
}

export function createWebWindowsApi(options?: CreateWebWindowsApiOptions): OrcaWindowsBridgeApi {
  const busListeners = new Set<(envelope: WindowBusEnvelope) => void>()
  let patchQueue: Promise<void> = Promise.resolve()

  return {
    bootstrap: WEB_PRIMARY_BOOTSTRAP,
    canDetachWindows: false,
    detachSurface: () => Promise.resolve({ ok: false, reason: 'multi-window-unavailable-in-web' }),
    requestRedock: () => Promise.resolve({ ok: false, reason: 'multi-window-unavailable-in-web' }),
    confirmAuxiliaryClose: () => undefined,
    getAuxiliaryUI: () => Promise.resolve(null),
    patchAuxiliaryUI: () => Promise.resolve(),
    patchWorktreeKeyedPrefs: (patch) => {
      const run = patchQueue.then(async () => {
        const uiApi = options?.getUiApi?.() ?? window.api?.ui
        if (!uiApi) {
          return
        }
        const currentUI = await uiApi.get()
        const update = buildWorktreeKeyedUIUpdate(currentUI, patch)
        const write = uiApi.setWithAck ?? uiApi.set
        await write.call(uiApi, update)
      })
      patchQueue = run.catch(() => undefined)
      return run
    },
    getAuxiliaryDecks: () => Promise.resolve({ status: 'ok' as const, deck: null }),
    patchAuxiliaryDeck: () => Promise.resolve({ status: 'skipped' as const }),
    stageAuxiliaryBeforeUnloadSync: () => false,
    requestAuxiliaryContentWidth: () => Promise.resolve(),
    issueDragToken: () => Promise.resolve(null),
    revokeDragToken: () => Promise.resolve(),
    onDragTokensSynced: () => noopUnsubscribe,
    busPost: (envelope) => {
      if (!shouldDeliverToWebPrimary(envelope.target)) {
        return
      }
      queueMicrotask(() => {
        for (const listener of busListeners) {
          listener(envelope)
        }
      })
    },
    onBusMessage: (listener) => {
      busListeners.add(listener)
      return () => {
        busListeners.delete(listener)
      }
    }
  }
}
