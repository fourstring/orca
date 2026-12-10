import React, { useEffect, useMemo } from 'react'
import { toast } from 'sonner'
import { AgentTypeIcon } from '@/components/agent/icons/agent-type-icon'
import { AgentStateDot, agentStateLabel } from '@/components/agent/status/AgentStateDot'
import {
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator
} from '@/components/ui/dropdown-menu'
import { track } from '@/diagnostics/telemetry/telemetry'
import { translate } from '@/i18n/i18n'
import { useTranslate, type Translate } from '@/i18n/use-translate'
import { agentSendDisabledReasonLabel } from '@/lib/agent-session/messaging/agent-send-disabled-reason-label'
import {
  activeAgentNotesSendFailureMessage,
  type ActiveAgentNotesSendResult
} from '@/lib/agent-session/messaging/terminal/active-agent-note-send-result'
import { agentKindForAgentType } from '@/lib/agent-status/aggregation/worktree-agent-status'
import {
  selectRunningAgentTargets,
  subscribeGlobalAgentDirectoryUpdates,
  useGlobalAgentDirectoryStore
} from '@/window-bus/global-agent-directory-store'
import { isTuiAgent } from '../../../../../shared/agent-launch/catalog/tui-agent-config'
import { formatAgentTypeLabel } from '../../../../../shared/agent-status/presentation/agent-type-label'
import type { GlobalAgentTargetRecord } from '../../../../../shared/multi-window/global-agent-directory-types'
import type { LaunchSource } from '../../../../../shared/telemetry/schemas/telemetry-property-schemas'
import {
  deliverReviewNotesToWindowTarget,
  type ReviewNotesDeliveryMode
} from './cross-window-review-notes-client'

type RunNotesSend = (
  send: () => Promise<ActiveAgentNotesSendResult>,
  onSent: () => void,
  options?: { explicitTarget?: boolean; structured?: boolean }
) => void

export function getCrossWindowNotesTargetBlockedReason(
  target: GlobalAgentTargetRecord,
  mode: ReviewNotesDeliveryMode,
  t: Translate
): string | null {
  if (target.activityState === 'exited') {
    return t('editor.agentSelection.agentExited', 'Agent exited')
  }
  // Quoting into a structured chat composer never submits to a blocked PTY.
  if (mode === 'add-to-chat' && target.kind === 'structured-chat') {
    return null
  }
  if (target.inputBlockedReason?.trim()) {
    return agentSendDisabledReasonLabel(target.inputBlockedReason, t)
  }
  if (target.activityState === 'blocked') {
    return agentSendDisabledReasonLabel('Agent needs permission', t)
  }
  if (target.activityState === 'waiting') {
    return t('editor.agentSelection.waitingForInput', 'Waiting for input')
  }
  return null
}

export function formatReviewNotesTimeAgo(
  ts: number,
  now: number,
  t: Translate = translate
): string {
  const delta = Math.max(0, now - ts)
  if (delta < 60_000) {
    return t('auto.components.editor.ReviewNotesSendMenu.justNow', 'just now')
  }
  const minutes = Math.floor(delta / 60_000)
  if (minutes < 60) {
    return t('auto.components.editor.ReviewNotesSendMenu.minutesAgo', '{{minutes}}m ago', {
      minutes
    })
  }
  const hours = Math.floor(minutes / 60)
  if (hours < 24) {
    return t('auto.components.editor.ReviewNotesSendMenu.hoursAgo', '{{hours}}h ago', {
      hours
    })
  }
  return t('auto.components.editor.ReviewNotesSendMenu.daysAgo', '{{days}}d ago', {
    days: Math.floor(hours / 24)
  })
}

function CrossWindowAgentTargetMenuItem({
  target,
  showWorkspace,
  now,
  hasPrompt,
  mode,
  t,
  onSelect
}: {
  target: GlobalAgentTargetRecord
  showWorkspace: boolean
  now: number
  hasPrompt: boolean
  mode: ReviewNotesDeliveryMode
  t: Translate
  onSelect: (target: GlobalAgentTargetRecord) => void
}): React.JSX.Element {
  const typeLabel = formatAgentTypeLabel(target.agentId)
  const title = target.displayTitle.trim() || typeLabel
  const dotState = target.activityState === 'exited' ? 'interrupted' : target.activityState
  const blockedReason = getCrossWindowNotesTargetBlockedReason(target, mode, t)
  const timeAgo =
    Number.isFinite(target.lastActiveAt) && target.lastActiveAt > 0
      ? formatReviewNotesTimeAgo(target.lastActiveAt, now, t)
      : null
  const workspaceTag = showWorkspace
    ? target.branchName && target.branchName !== target.workspaceLabel
      ? `${target.workspaceLabel} (${target.branchName})`
      : target.workspaceLabel
    : null
  const secondaryParts = [
    ...(workspaceTag ? [workspaceTag] : []),
    ...(title !== typeLabel ? [typeLabel] : []),
    agentStateLabel(dotState, t),
    ...(timeAgo ? [timeAgo] : [])
  ]
  const disabled = !hasPrompt || blockedReason !== null

  return (
    <DropdownMenuItem
      disabled={disabled}
      onSelect={() => onSelect(target)}
      title={blockedReason ?? title}
      data-cross-window-notes-target={target.targetKey}
      className="min-w-[240px] gap-2 rounded-[7px] px-2 py-1.5 text-[12px] leading-5 font-medium"
    >
      <AgentStateDot
        state={dotState}
        size="sm"
        className="shrink-0"
        title={blockedReason ? null : undefined}
      />
      <AgentTypeIcon agentType={target.agentId} size={14} />
      <span className="grid max-w-[300px] min-w-0 flex-1 text-left">
        <span className="truncate">{title}</span>
        <span className="truncate text-[11px] font-normal text-muted-foreground">
          {blockedReason ?? secondaryParts.join(' · ')}
        </span>
      </span>
    </DropdownMenuItem>
  )
}

export function CrossWindowNotesTargetMenuItems({
  worktreeId,
  prompt,
  hasPrompt,
  mode,
  launchSource,
  now,
  canSendPrompt,
  onPromptDelivered,
  runNotesSend
}: {
  worktreeId: string
  prompt: string
  hasPrompt: boolean
  mode: ReviewNotesDeliveryMode
  launchSource: LaunchSource
  now: number
  canSendPrompt?: () => boolean
  onPromptDelivered?: () => void
  runNotesSend: RunNotesSend
}): React.JSX.Element {
  const t = useTranslate()
  const targets = useGlobalAgentDirectoryStore(selectRunningAgentTargets)

  useEffect(() => subscribeGlobalAgentDirectoryUpdates(), [])

  const { currentWorkspaceAgents, otherWorkspaceAgents } = useMemo(() => {
    const current: GlobalAgentTargetRecord[] = []
    const other: GlobalAgentTargetRecord[] = []
    for (const agent of targets) {
      if (agent.worktreeId === worktreeId) {
        current.push(agent)
      } else {
        other.push(agent)
      }
    }
    return { currentWorkspaceAgents: current, otherWorkspaceAgents: other }
  }, [targets, worktreeId])

  const handleSelectTarget = (target: GlobalAgentTargetRecord): void => {
    if (!hasPrompt || getCrossWindowNotesTargetBlockedReason(target, mode, t) !== null) {
      return
    }
    if (mode === 'add-to-chat') {
      void deliverReviewNotesToWindowTarget(target.hostWindowId, {
        targetKey: target.targetKey,
        prompt,
        mode: 'add-to-chat',
        launchSource
      })
        .then((result) => {
          if (result.status !== 'sent') {
            toast.info(
              activeAgentNotesSendFailureMessage(result.status, {
                explicitTarget: true,
                code: result.code,
                subject: 'selection'
              })
            )
          }
        })
        .catch(() => {
          toast.error(
            activeAgentNotesSendFailureMessage('status-unavailable', {
              explicitTarget: true,
              code: 'runtime-unverifiable',
              subject: 'selection'
            })
          )
        })
      return
    }

    if (canSendPrompt && !canSendPrompt()) {
      return
    }
    runNotesSend(
      () =>
        deliverReviewNotesToWindowTarget(target.hostWindowId, {
          targetKey: target.targetKey,
          prompt,
          mode: 'send',
          launchSource
        }),
      () => {
        onPromptDelivered?.()
        track('agent_prompt_sent', {
          agent_kind: agentKindForAgentType(
            isTuiAgent(target.agentId) ? target.agentId : undefined
          ),
          launch_source: launchSource,
          request_kind: 'followup'
        })
      },
      { explicitTarget: true, structured: target.kind === 'structured-chat' }
    )
  }

  return (
    <>
      {currentWorkspaceAgents.map((agent) => (
        <CrossWindowAgentTargetMenuItem
          key={agent.targetKey}
          target={agent}
          showWorkspace={false}
          now={now}
          hasPrompt={hasPrompt}
          mode={mode}
          t={t}
          onSelect={handleSelectTarget}
        />
      ))}
      {otherWorkspaceAgents.length > 0 ? (
        <>
          {currentWorkspaceAgents.length > 0 ? <DropdownMenuSeparator /> : null}
          <DropdownMenuLabel>
            {t('editor.agentSelection.otherWorkspaces', 'Other workspaces')}
          </DropdownMenuLabel>
          {otherWorkspaceAgents.map((agent) => (
            <CrossWindowAgentTargetMenuItem
              key={agent.targetKey}
              target={agent}
              showWorkspace
              now={now}
              hasPrompt={hasPrompt}
              mode={mode}
              t={t}
              onSelect={handleSelectTarget}
            />
          ))}
        </>
      ) : null}
    </>
  )
}
