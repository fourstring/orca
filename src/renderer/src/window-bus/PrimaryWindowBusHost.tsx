import { useEffect } from 'react'
import { subscribeGlobalAgentDirectoryUpdates } from './global-agent-directory-store'
import { startWindowAgentInventoryPublisher } from './window-agent-inventory-publisher'
import { registerWindowRpcHandlers, type WindowBusRpcHandlerMap } from './window-bus-client'
import { subscribeWindowTopologyUpdates } from './window-topology-store'
import {
  PRIMARY_WORKBENCH_ADOPT_HANDLERS,
  PRIMARY_WORKBENCH_ADOPT_NAMESPACE,
  startPrimaryDetachedSurfaceRedockSync
} from './adopt-detached-editor-tabs'
import { REVIEW_NOTES_PRIMARY_HANDLERS } from './deliver-cross-window-review-notes'
import { startCrossWindowDiffCommentsSync } from './diff-comments-cross-window-sync'
import {
  EDITOR_TAB_TRANSFER_HANDLERS,
  EDITOR_TAB_TRANSFER_RPC_NAMESPACE
} from './editor-tab-cross-window-transfer'
import { startPrimaryAuxiliaryRedockStateSync } from './editor-tab-transfer-locks'
import {
  RIGHT_SIDEBAR_PRIMARY_DELEGATION_HANDLERS,
  startPrimaryRightSidebarDockModeSync
} from './right-sidebar-cross-window-delegation'
import { RIGHT_SIDEBAR_DELEGATION_NAMESPACE } from './right-sidebar-delegation-types'
import { startWorkbenchDirtyBufferLeasePublisher } from './workbench-dirty-buffer-lease-publisher'
import { startPrimaryWorkspaceContextPublisher } from './workspace-context-sync'
import { REVIEW_NOTES_RPC_NAMESPACE } from '../../../shared/multi-window/window-bus-protocol'

export type PrimaryWindowBusEffect = () => () => void

type HandlerRegistration = {
  readonly namespace: string
  readonly handlers: WindowBusRpcHandlerMap
  cleanup: (() => void) | null
}

type EffectRegistration = {
  readonly effect: PrimaryWindowBusEffect
  cleanup: (() => void) | null
}

const handlerRegistrations = new Set<HandlerRegistration>()
const effectRegistrations = new Set<EffectRegistration>()
let activePrimaryHostCount = 0

function activateHandler(entry: HandlerRegistration): void {
  if (entry.cleanup === null) {
    entry.cleanup = registerWindowRpcHandlers(entry.namespace, entry.handlers)
  }
}

function activateEffect(entry: EffectRegistration): void {
  if (entry.cleanup === null) {
    entry.cleanup = entry.effect()
  }
}

function deactivateAll(): void {
  for (const entry of handlerRegistrations) {
    entry.cleanup?.()
    entry.cleanup = null
  }
  for (const entry of effectRegistrations) {
    entry.cleanup?.()
    entry.cleanup = null
  }
}

export function registerPrimaryWindowBusHandlers(
  namespace: string,
  handlers: WindowBusRpcHandlerMap
): () => void {
  const entry: HandlerRegistration = { namespace, handlers, cleanup: null }
  handlerRegistrations.add(entry)
  if (activePrimaryHostCount > 0) {
    activateHandler(entry)
  }
  return () => {
    entry.cleanup?.()
    entry.cleanup = null
    handlerRegistrations.delete(entry)
  }
}

export function registerPrimaryWindowBusEffect(effect: PrimaryWindowBusEffect): () => void {
  const entry: EffectRegistration = { effect, cleanup: null }
  effectRegistrations.add(entry)
  if (activePrimaryHostCount > 0) {
    activateEffect(entry)
  }
  return () => {
    entry.cleanup?.()
    entry.cleanup = null
    effectRegistrations.delete(entry)
  }
}

registerPrimaryWindowBusEffect(startWindowAgentInventoryPublisher)
registerPrimaryWindowBusEffect(startWorkbenchDirtyBufferLeasePublisher)
registerPrimaryWindowBusEffect(startPrimaryWorkspaceContextPublisher)
registerPrimaryWindowBusEffect(startPrimaryRightSidebarDockModeSync)
registerPrimaryWindowBusEffect(startPrimaryDetachedSurfaceRedockSync)
registerPrimaryWindowBusEffect(startPrimaryAuxiliaryRedockStateSync)
registerPrimaryWindowBusEffect(startCrossWindowDiffCommentsSync)
registerPrimaryWindowBusHandlers(
  RIGHT_SIDEBAR_DELEGATION_NAMESPACE,
  RIGHT_SIDEBAR_PRIMARY_DELEGATION_HANDLERS
)
registerPrimaryWindowBusHandlers(
  PRIMARY_WORKBENCH_ADOPT_NAMESPACE,
  PRIMARY_WORKBENCH_ADOPT_HANDLERS
)
registerPrimaryWindowBusHandlers(EDITOR_TAB_TRANSFER_RPC_NAMESPACE, EDITOR_TAB_TRANSFER_HANDLERS)
registerPrimaryWindowBusHandlers(REVIEW_NOTES_RPC_NAMESPACE, REVIEW_NOTES_PRIMARY_HANDLERS)

export function PrimaryWindowBusHost(): null {
  useEffect(() => {
    const isPrimaryWindow =
      typeof window !== 'undefined' && window.api?.windows?.bootstrap?.role === 'primary'
    if (!isPrimaryWindow) {
      return undefined
    }
    const stopTopology = subscribeWindowTopologyUpdates()
    const stopDirectory = subscribeGlobalAgentDirectoryUpdates()
    activePrimaryHostCount += 1
    if (activePrimaryHostCount === 1) {
      for (const entry of handlerRegistrations) {
        activateHandler(entry)
      }
      for (const entry of effectRegistrations) {
        activateEffect(entry)
      }
    }
    return () => {
      stopDirectory()
      stopTopology()
      activePrimaryHostCount = Math.max(0, activePrimaryHostCount - 1)
      if (activePrimaryHostCount === 0) {
        deactivateAll()
      }
    }
  }, [])

  return null
}
