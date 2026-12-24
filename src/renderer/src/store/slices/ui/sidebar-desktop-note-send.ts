import { formatAgentTypeLabel } from '../../../../../shared/agent-status/presentation/agent-type-label'
import type { AgentType } from '../../../../../shared/agent-status/contracts/agent-status-types'
import { agentKindForAgentType } from '../../../lib/agent-status/aggregation/worktree-agent-status'
import { translate } from '@/i18n/i18n'
import {
  deliverCapturedNoteBatch,
  findDesktopNoteTargetBySelectionKey,
  getNoteTargetDiscoverySnapshot,
  hasCurrentWindowShareForDisplay,
  noteBatchVerificationMessage,
  noteRefusalMessage,
  noteUnconfirmedMessage,
  resolveNoteSourceRoutingMode,
  sameNoteDisplay,
  sameNoteDisplayWorkspace
} from '@/runtime/window-ownership/note-source'
import type { WindowRefusal } from '../../../../../shared/window-ownership/window-request'
import type { UISliceGet, UISliceSet } from './ui-slice-contract'
import type {
  AgentSendPopoverTargetMode,
  SidebarDesktopNoteDelivery
} from './ui-slice-contract-core'

export async function sendDesktopNoteBatchToSidebarTarget(
  set: UISliceSet,
  get: UISliceGet,
  mode: AgentSendPopoverTargetMode,
  noteDelivery: SidebarDesktopNoteDelivery,
  selectionKey: string
): Promise<boolean> {
  const stillCurrent = (): boolean => {
    const current = get().agentSendPopoverTargetMode
    return current?.id === mode.id && current.instanceId === mode.instanceId
  }
  const snapshot = getNoteTargetDiscoverySnapshot(noteDelivery.sessionId)
  if (snapshot.status !== 'ready' || snapshot.refreshing || !snapshot.display) {
    return false
  }
  const targetItem = findDesktopNoteTargetBySelectionKey(noteDelivery.sessionId, selectionKey)
  if (
    !targetItem ||
    targetItem.disabledReason ||
    !sameNoteDisplay(targetItem.discoveredDisplay, snapshot.display)
  ) {
    return false
  }
  const routing = resolveNoteSourceRoutingMode(noteDelivery.owner)
  let precheckRefusal: WindowRefusal['reason'] | null = null
  if (routing.mode !== 'desktop-multi-window') {
    precheckRefusal =
      routing.mode === 'desktop-unavailable' && routing.reason === 'paired_route_unavailable'
        ? 'stale_layout'
        : 'unsupported'
  } else if (routing.ownerKey !== noteDelivery.ownerKey) {
    precheckRefusal = 'display_mismatch'
  } else if (!hasCurrentWindowShareForDisplay(routing.display)) {
    precheckRefusal = 'no_share'
  } else if (!sameNoteDisplay(targetItem.discoveredDisplay, routing.display)) {
    precheckRefusal = sameNoteDisplayWorkspace(targetItem.discoveredDisplay, routing.display)
      ? 'stale_layout'
      : 'display_mismatch'
  }
  if (precheckRefusal) {
    const message = noteRefusalMessage(precheckRefusal)
    set((s) =>
      s.agentSendPopoverTargetMode?.id === mode.id &&
      s.agentSendPopoverTargetMode.instanceId === mode.instanceId
        ? {
            agentSendPopoverTargetMode: {
              ...s.agentSendPopoverTargetMode,
              status: 'error',
              sendingPaneKey: undefined,
              error: message
            }
          }
        : s
    )
    const { toast } = await import('sonner')
    if (stillCurrent()) {
      toast.info(message)
    }
    return false
  }
  set((s) =>
    s.agentSendPopoverTargetMode?.id === mode.id &&
    s.agentSendPopoverTargetMode.instanceId === mode.instanceId
      ? {
          agentSendPopoverTargetMode: {
            ...s.agentSendPopoverTargetMode,
            status: 'sending',
            sendingPaneKey: selectionKey,
            error: undefined
          }
        }
      : s
  )
  const label =
    targetItem.name.trim() || formatAgentTypeLabel(targetItem.agentType as AgentType | undefined)
  const outcome = await deliverCapturedNoteBatch({
    batch: noteDelivery.batch,
    targetItem,
    getState: get
  })
  if (outcome.kind === 'delivered') {
    const [{ toast }, { track }] = await Promise.all([
      import('sonner'),
      import('@/diagnostics/telemetry/telemetry')
    ])
    track('agent_prompt_sent', {
      agent_kind: agentKindForAgentType(targetItem.agentType as AgentType | undefined),
      launch_source: mode.launchSource,
      request_kind: 'followup'
    })
    toast.success(
      translate('auto.store.slices.ui.66e3bd7ce6', 'Sent to {{value0}}', { value0: label })
    )
    get().closeAgentSendPopoverTargetMode(mode.id, mode.instanceId)
    return true
  }
  if (outcome.kind === 'unconfirmed') {
    const message = noteUnconfirmedMessage(outcome.stage)
    get().closeAgentSendPopoverTargetMode(mode.id, mode.instanceId)
    const { toast } = await import('sonner')
    toast.info(message)
    return false
  }
  const message =
    outcome.kind === 'batch_invalid'
      ? noteBatchVerificationMessage(outcome.reason)
      : noteRefusalMessage(outcome.reason, outcome.noteConflict)
  set((s) =>
    s.agentSendPopoverTargetMode?.id === mode.id &&
    s.agentSendPopoverTargetMode.instanceId === mode.instanceId
      ? {
          agentSendPopoverTargetMode: {
            ...s.agentSendPopoverTargetMode,
            status: 'error',
            sendingPaneKey: undefined,
            error: message
          }
        }
      : s
  )
  const { toast } = await import('sonner')
  if (!stillCurrent()) {
    return false
  }
  toast.error(
    translate('auto.store.slices.ui.53883b7bc3', "Couldn't send to {{value0}}", {
      value0: label
    }),
    { description: message }
  )
  return false
}
