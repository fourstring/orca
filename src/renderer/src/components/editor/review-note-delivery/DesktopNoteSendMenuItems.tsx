import React, { useMemo } from 'react'
import { toast } from 'sonner'
import {
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator
} from '@/components/ui/dropdown-menu'
import { AgentStateDot, agentStateLabel } from '@/components/agent/status/AgentStateDot'
import { AgentTypeIcon } from '@/components/agent/icons/agent-type-icon'
import { QuickLaunchAgentMenuItems } from '@/components/agent/launch-menu/AgentMenuItems'
import { focusTerminalTabSurface } from '@/components/terminal-pane/input/focus/focus-terminal-tab-surface'
import { useWorktreeAgentRows } from '@/components/sidebar/workspace-card/activity/useWorktreeAgentRows'
import type { DashboardAgentRow } from '@/components/dashboard/rows/dashboard-agent-row'
import { lastEnteredDoneAt } from '@/components/dashboard/rows/agent-finished-timestamp'
import { useAppStore } from '@/store/index'
import { useAppStateViewActive } from '@/store/retained-views/app-state-view'
import type { DiffCommentOwner } from '@/store/slices/diff-comments/diff-comment-owner'
import {
  currentWindowKey,
  useWindowOwnershipSnapshot
} from '@/lib/workspace/ownership/window-ownership-client'
import { formatWindowLabel } from '@/lib/workspace/ownership/window-label'
import { agentSendDisabledReasonLabel } from '@/lib/agent-session/messaging/agent-send-disabled-reason-label'
import { agentKindForAgentType } from '@/lib/agent-status/aggregation/worktree-agent-status'
import { useNow } from '@/lib/window-activity/use-now'
import { track } from '@/diagnostics/telemetry/telemetry'
import { translate } from '@/i18n/i18n'
import { useTranslate } from '@/i18n/use-translate'
import { formatReviewNoteTimeAgo } from './review-notes-time-format'
import type { AgentType } from '../../../../../shared/agent-status/contracts/agent-status-types'
import { formatAgentTypeLabel } from '../../../../../shared/agent-status/presentation/agent-type-label'
import { agentRowDisplayDotState } from '../../../../../shared/agent-row-dot-state'
import type { LaunchSource } from '../../../../../shared/telemetry/schemas/telemetry-property-schemas'
import {
  deliverCapturedNoteBatch,
  isDesktopNoteTargetSelectable,
  noteBatchVerificationMessage,
  noteRefusalMessage,
  noteUnconfirmedMessage,
  useNoteTargetDiscoverySession,
  type CaptureNoteBatchFailureReason,
  type CapturedNoteBatch,
  type DesktopNoteTargetItem,
  type NoteOwnerDisplay
} from '@/runtime/window-ownership/note-source'
import {
  DesktopNoteBatchErrorNotice,
  DesktopNotePartialTargetsBanner,
  DesktopNoteTargetsErrorNotice,
  DesktopNoteTargetsLoadingNotice,
  DesktopNoteUnavailableNotice
} from './DesktopNoteTargetsNotice'

export type DesktopNoteMenuDelivery =
  | {
      readonly kind: 'active'
      readonly sessionId: string
      readonly owner: DiffCommentOwner
      readonly display: NoteOwnerDisplay
      readonly batch: CapturedNoteBatch
    }
  | {
      readonly kind: 'batch_error'
      readonly owner: DiffCommentOwner
      readonly reason: CaptureNoteBatchFailureReason
    }
  | {
      readonly kind: 'unavailable'
      readonly owner: DiffCommentOwner
      readonly reason: 'paired_route_unavailable' | 'invalid_owner'
      readonly onRetry?: () => void
    }

function orderDesktopTargets(
  items: readonly DesktopNoteTargetItem[],
  agentRows: readonly DashboardAgentRow[]
): { readonly item: DesktopNoteTargetItem; readonly row: DashboardAgentRow | null }[] {
  const byRowPaneKey = new Map<string, DesktopNoteTargetItem[]>()
  for (const item of items) {
    const list = byRowPaneKey.get(item.rowPaneKey)
    if (list) {
      list.push(item)
    } else {
      byRowPaneKey.set(item.rowPaneKey, [item])
    }
  }
  const used = new Set<string>()
  const ordered: {
    readonly item: DesktopNoteTargetItem
    readonly row: DashboardAgentRow | null
  }[] = []
  for (const row of agentRows) {
    const matched = byRowPaneKey.get(row.paneKey)
    if (!matched) {
      continue
    }
    for (const item of matched) {
      if (!used.has(item.targetKey)) {
        used.add(item.targetKey)
        ordered.push({ item, row })
      }
    }
  }
  for (const item of items) {
    if (!used.has(item.targetKey)) {
      used.add(item.targetKey)
      ordered.push({ item, row: null })
    }
  }
  return ordered
}

export function DesktopReviewNotesSendMenuContent({
  worktreeId,
  groupId,
  prompt,
  promptDelivery = 'submit-after-ready',
  launchSource = 'notes_send',
  canSendPrompt,
  onPromptDelivered,
  onPromptHandedOff,
  desktopDelivery
}: {
  readonly worktreeId: string
  readonly groupId: string
  readonly prompt: string
  readonly promptDelivery?: 'auto-submit' | 'draft' | 'submit-after-ready'
  readonly launchSource?: LaunchSource
  readonly canSendPrompt?: () => boolean
  readonly onPromptDelivered?: () => void
  readonly onPromptHandedOff?: (delivered: Promise<unknown>) => void
  readonly desktopDelivery: DesktopNoteMenuDelivery
}): React.JSX.Element {
  const t = useTranslate()
  const viewActive = useAppStateViewActive()
  const now = useNow(30_000, viewActive)
  const ownershipSnapshot = useWindowOwnershipSnapshot()
  const thisWindowKey = currentWindowKey()
  const sessionId = desktopDelivery.kind === 'active' ? desktopDelivery.sessionId : null
  const targetsSnapshot = useNoteTargetDiscoverySession(sessionId)
  const hostId = desktopDelivery.kind === 'active' ? desktopDelivery.display.hostId : undefined
  const agentRows = useWorktreeAgentRows(worktreeId, desktopDelivery.kind === 'active', hostId)
  const orderedTargets = useMemo(
    () => orderDesktopTargets(targetsSnapshot.items, agentRows),
    [agentRows, targetsSnapshot.items]
  )
  const showWindowLabels = useMemo(() => {
    const keys = new Set(targetsSnapshot.items.map((item) => item.windowKey))
    return (
      targetsSnapshot.partial ||
      keys.size > 1 ||
      targetsSnapshot.items.some((item) => item.windowKey !== thisWindowKey)
    )
  }, [targetsSnapshot.items, targetsSnapshot.partial, thisWindowKey])

  const handleSelectTarget = (item: DesktopNoteTargetItem): void => {
    if (
      desktopDelivery.kind !== 'active' ||
      !isDesktopNoteTargetSelectable(targetsSnapshot, item)
    ) {
      return
    }
    const pending = toast.loading(
      translate('auto.components.editor.ReviewNotesSendMenuContent.50f7e753ea', 'Sending notes...')
    )
    void deliverCapturedNoteBatch({
      batch: desktopDelivery.batch,
      targetItem: item,
      getState: () => useAppStore.getState()
    }).then((outcome) => {
      if (outcome.kind === 'delivered') {
        track('agent_prompt_sent', {
          agent_kind: agentKindForAgentType(item.agentType as AgentType | undefined),
          launch_source: launchSource,
          request_kind: 'followup'
        })
        toast.success(
          translate('auto.components.editor.ReviewNotesSendMenuContent.bb9c69a0c9', 'Notes sent.'),
          { id: pending }
        )
        return
      }
      if (outcome.kind === 'unconfirmed') {
        toast.info(noteUnconfirmedMessage(outcome.stage), { id: pending })
        return
      }
      if (outcome.kind === 'batch_invalid') {
        toast.info(noteBatchVerificationMessage(outcome.reason), { id: pending })
        return
      }
      toast.info(noteRefusalMessage(outcome.reason, outcome.noteConflict), { id: pending })
    })
  }

  return (
    <>
      <DropdownMenuLabel>
        {t('auto.components.editor.ReviewNotesSendMenuContent.03378aea75', 'Send notes to')}
      </DropdownMenuLabel>
      {desktopDelivery.kind === 'unavailable' ? (
        <DesktopNoteUnavailableNotice
          reason={desktopDelivery.reason}
          onRetry={desktopDelivery.onRetry}
        />
      ) : desktopDelivery.kind === 'batch_error' ? (
        <DesktopNoteBatchErrorNotice reason={desktopDelivery.reason} />
      ) : targetsSnapshot.status === 'loading' ? (
        <DesktopNoteTargetsLoadingNotice />
      ) : targetsSnapshot.status === 'error' ? (
        <DesktopNoteTargetsErrorNotice
          sessionId={desktopDelivery.sessionId}
          owner={desktopDelivery.owner}
          snapshot={targetsSnapshot}
        />
      ) : (
        <>
          {targetsSnapshot.partial ? (
            <DesktopNotePartialTargetsBanner
              sessionId={desktopDelivery.sessionId}
              owner={desktopDelivery.owner}
              refreshing={targetsSnapshot.refreshing}
            />
          ) : null}
          {orderedTargets.map(({ item, row }) => {
            const resolvedAgentType = (item.agentType ?? row?.agentType) as AgentType | undefined
            const typeLabel = formatAgentTypeLabel(resolvedAgentType)
            const displayName = item.name.trim() || typeLabel
            const dotState = item.state ?? (row ? agentRowDisplayDotState(row) : 'idle')
            const activityTs =
              item.lastActivityAt ??
              (row
                ? (lastEnteredDoneAt(row) ?? (row.startedAt > 0 ? row.startedAt : undefined))
                : undefined)
            const timeAgo =
              activityTs && activityTs > 0 ? formatReviewNoteTimeAgo(activityTs, now, t) : null
            const windowLabel = showWindowLabels
              ? formatWindowLabel(item.windowKey, ownershipSnapshot, t)
              : null
            const disabledReason = item.disabledReason
              ? agentSendDisabledReasonLabel(item.disabledReason, t)
              : undefined
            const disabled = Boolean(disabledReason)
            const secondaryParts = [
              ...(item.name.trim() ? [typeLabel] : []),
              agentStateLabel(dotState, t),
              ...(timeAgo ? [timeAgo] : []),
              ...(item.subtitle?.trim() ? [item.subtitle.trim()] : []),
              ...(disabledReason ? [disabledReason] : [])
            ]
            return (
              <DropdownMenuItem
                key={item.targetKey}
                disabled={disabled}
                onSelect={() => handleSelectTarget(item)}
                title={disabledReason ?? displayName}
                data-note-target-kind={item.target.kind}
                data-note-target-window={item.windowKey}
                data-note-target-status={disabled ? 'disabled' : 'eligible'}
                className="min-w-[240px] gap-2 rounded-[7px] px-2 py-1.5 text-[12px] leading-5 font-medium"
              >
                <AgentStateDot
                  state={dotState}
                  size="sm"
                  className="shrink-0"
                  title={disabledReason ? null : undefined}
                />
                <AgentTypeIcon agentType={resolvedAgentType} size={14} />
                <span className="grid max-w-[300px] min-w-0 flex-1 text-left">
                  <span className="flex items-center gap-1.5">
                    <span className="min-w-0 flex-1 truncate">{displayName}</span>
                    {windowLabel ? (
                      <span className="shrink-0 rounded bg-secondary px-1 py-0.5 text-3xs font-normal text-secondary-foreground">
                        {windowLabel}
                      </span>
                    ) : null}
                  </span>
                  <span className="truncate text-2xs font-normal text-muted-foreground">
                    {secondaryParts.join(' · ')}
                  </span>
                </span>
              </DropdownMenuItem>
            )
          })}
        </>
      )}
      <DropdownMenuSeparator />
      <DropdownMenuLabel>
        {t('auto.components.editor.ReviewNotesSendMenuContent.a49800405b', 'New agent')}
      </DropdownMenuLabel>
      <QuickLaunchAgentMenuItems
        worktreeId={worktreeId}
        groupId={groupId}
        onFocusTerminal={focusTerminalTabSurface}
        prompt={prompt}
        promptDelivery={promptDelivery}
        launchSource={launchSource}
        canSendPrompt={canSendPrompt}
        onPromptDelivered={onPromptDelivered}
        onPromptHandedOff={onPromptHandedOff}
        disabled={!prompt.trim()}
      />
    </>
  )
}
