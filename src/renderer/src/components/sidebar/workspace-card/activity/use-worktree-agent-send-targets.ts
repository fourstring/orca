import { useMemo } from 'react'
import { useShallow, shallow } from '@/store/shallow'
import { useAppStoreFields, useAppStoreKeyWhen } from '@/store/use-app-store-keys'
import { useAppStoreWithHostStatuses } from '@/store/slices/runtime-status/views/use-runtime-status-view'
import { deriveRunningAgentSendTargets } from '@/lib/agent-session/messaging/running-agent-targets'
import { agentSendDisabledReasonLabel } from '@/lib/agent-session/messaging/agent-send-disabled-reason-label'
import {
  currentWindowKey,
  useWindowOwnershipSnapshot
} from '@/lib/workspace/ownership/window-ownership-client'
import { formatWindowLabel } from '@/lib/workspace/ownership/window-label'
import { recomputeOn } from '@/lib/recompute-on'
import { useTranslate } from '@/i18n/use-translate'
import { useUiLanguageRevision } from '@/i18n/use-ui-language-revision'
import type { DiffCommentOwner } from '@/store/slices/diff-comments/diff-comment-owner'
import type { ExecutionHostId } from '../../../../../../shared/execution-host/execution-host'
import type { WindowOwnershipSnapshot } from '../../../../../../shared/window-ownership/window-claims'
import {
  cardMatchesNoteDisplayHost,
  useNoteTargetDiscoverySession,
  type DesktopNoteTargetsSnapshot
} from '@/runtime/window-ownership/note-source'
import {
  selectSendTargetControlInputs,
  selectSendTargetInputs
} from './worktree-card-send-target-inputs'
import type { BranchContext, SendTarget } from './worktree-agent-branch-context'

export type WorktreeDesktopNotePickerState = {
  readonly sessionId: string
  readonly owner: DiffCommentOwner
  readonly modeStatus: 'open' | 'sending' | 'error'
  readonly sendingPaneKey?: string
  readonly snapshot: DesktopNoteTargetsSnapshot
  readonly ownershipSnapshot: WindowOwnershipSnapshot
}

export function useIsWorktreePickingSendTarget(worktreeId: string, enabled = true): boolean {
  return useAppStoreKeyWhen(
    enabled,
    'agentSendPopoverTargetMode',
    (mode) => mode?.worktreeId === worktreeId,
    false
  )
}

export function useIsWorktreePickingDesktopNoteTarget(
  worktreeId: string,
  executionHostId?: ExecutionHostId
): boolean {
  return useAppStoreFields(['agentSendPopoverTargetMode', 'worktreesByRepo'], (s) => {
    const mode = s.agentSendPopoverTargetMode
    if (
      !mode ||
      mode.source !== 'diff-notes' ||
      !mode.noteDelivery ||
      mode.worktreeId !== worktreeId
    ) {
      return false
    }
    return cardMatchesNoteDisplayHost(
      s,
      worktreeId,
      executionHostId,
      mode.noteDelivery.display.hostId
    )
  })
}

export function useWorktreeDesktopNotePicker(
  worktreeId: string,
  executionHostId?: ExecutionHostId
): WorktreeDesktopNotePickerState | null {
  const activeMode = useAppStoreFields(
    ['agentSendPopoverTargetMode', 'worktreesByRepo'],
    useShallow((s) => {
      const mode = s.agentSendPopoverTargetMode
      if (
        !mode ||
        mode.source !== 'diff-notes' ||
        !mode.noteDelivery ||
        mode.worktreeId !== worktreeId ||
        !cardMatchesNoteDisplayHost(
          s,
          worktreeId,
          executionHostId,
          mode.noteDelivery.display.hostId
        )
      ) {
        return null
      }
      return {
        sessionId: mode.noteDelivery.sessionId,
        owner: mode.noteDelivery.owner,
        modeStatus: mode.status,
        sendingPaneKey: mode.sendingPaneKey
      }
    })
  )
  const snapshot = useNoteTargetDiscoverySession(activeMode?.sessionId ?? null)
  const ownershipSnapshot = useWindowOwnershipSnapshot()
  return useMemo(
    () =>
      activeMode
        ? {
            sessionId: activeMode.sessionId,
            owner: activeMode.owner,
            modeStatus: activeMode.modeStatus,
            sendingPaneKey: activeMode.sendingPaneKey,
            snapshot,
            ownershipSnapshot
          }
        : null,
    [activeMode, ownershipSnapshot, snapshot]
  )
}

export function useWorktreeAgentSendTargets(
  worktreeId: string,
  executionHostId?: ExecutionHostId,
  desktopPickerOverride?: WorktreeDesktopNotePickerState | null
): BranchContext['targets'] {
  const t = useTranslate()
  const languageRevision = useUiLanguageRevision()
  const control = useAppStoreFields(
    ['agentSendPopoverTargetMode', 'agentStatusEpoch'],
    useShallow((s) => selectSendTargetControlInputs(s, worktreeId))
  )
  const inputs = useAppStoreWithHostStatuses(
    (s, statuses) => selectSendTargetInputs(s, statuses, worktreeId),
    shallow
  )
  const ownDesktopPicker = useWorktreeDesktopNotePicker(
    desktopPickerOverride === undefined ? worktreeId : '',
    executionHostId
  )
  const desktopPicker =
    desktopPickerOverride === undefined ? ownDesktopPicker : desktopPickerOverride
  return useMemo(
    () =>
      recomputeOn([languageRevision], () => {
        if (!control.targetMode) {
          return null
        }
        if (control.targetMode.source === 'diff-notes' && control.targetMode.noteDelivery) {
          if (!desktopPicker) {
            return null
          }
          const thisWindow = currentWindowKey()
          const items = desktopPicker.snapshot.items
          const countsByRowKey = new Map<string, number>()
          for (const item of items) {
            countsByRowKey.set(item.rowPaneKey, (countsByRowKey.get(item.rowPaneKey) ?? 0) + 1)
          }
          const map = new Map<string, SendTarget>()
          for (const item of items) {
            if (countsByRowKey.get(item.rowPaneKey) !== 1) {
              continue
            }
            const isSending =
              desktopPicker.modeStatus === 'sending' &&
              (desktopPicker.sendingPaneKey === item.rowPaneKey ||
                desktopPicker.sendingPaneKey === item.targetKey)
            const windowLabel =
              item.windowKey !== thisWindow
                ? formatWindowLabel(item.windowKey, desktopPicker.ownershipSnapshot, t)
                : undefined
            map.set(
              item.rowPaneKey,
              isSending
                ? {
                    status: 'sending',
                    disabledReason: t(
                      'auto.components.sidebar.WorktreeCardAgents.sendingTarget',
                      'Sending...'
                    ),
                    windowLabel,
                    windowKey: item.windowKey,
                    targetKind: item.target.kind
                  }
                : {
                    status: item.disabledReason ? 'disabled' : 'eligible',
                    ...(item.disabledReason
                      ? { disabledReason: agentSendDisabledReasonLabel(item.disabledReason, t) }
                      : {}),
                    windowLabel,
                    windowKey: item.windowKey,
                    targetKind: item.target.kind
                  }
            )
          }
          return map
        }
        return new Map(
          deriveRunningAgentSendTargets(inputs, worktreeId).map((target) => [
            target.paneKey,
            control.targetMode?.status === 'sending' &&
            control.targetMode.sendingPaneKey === target.paneKey
              ? {
                  status: 'sending' as const,
                  disabledReason: t(
                    'auto.components.sidebar.WorktreeCardAgents.sendingTarget',
                    'Sending...'
                  )
                }
              : {
                  status: target.status,
                  ...(target.disabledReason
                    ? { disabledReason: agentSendDisabledReasonLabel(target.disabledReason) }
                    : {})
                }
          ])
        )
      }),
    [control, desktopPicker, inputs, worktreeId, t, languageRevision]
  )
}
