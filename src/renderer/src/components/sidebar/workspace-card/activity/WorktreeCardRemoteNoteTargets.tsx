import React, { useMemo } from 'react'
import { AlertCircle, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import { AgentStateDot } from '@/components/agent/status/AgentStateDot'
import { AgentTypeIcon } from '@/components/agent/icons/agent-type-icon'
import { cn } from '@/lib/class-names'
import { useTranslate } from '@/i18n/use-translate'
import { currentWindowKey } from '@/lib/workspace/ownership/window-ownership-client'
import { formatWindowLabel } from '@/lib/workspace/ownership/window-label'
import { agentSendDisabledReasonLabel } from '@/lib/agent-session/messaging/agent-send-disabled-reason-label'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import type { AgentType } from '../../../../../../shared/agent-status/contracts/agent-status-types'
import { formatAgentTypeLabel } from '../../../../../../shared/agent-status/presentation/agent-type-label'
import {
  notePairedRouteUnavailableMessage,
  notePartialTargetsMessage,
  noteRefusalMessage,
  refreshNoteTargetDiscoverySession
} from '@/runtime/window-ownership/note-source'
import type { WorktreeDesktopNotePickerState } from './use-worktree-agent-send-targets'

function stopPropagation(event: React.SyntheticEvent): void {
  event.stopPropagation()
}

function preventFocusAndStop(event: React.MouseEvent): void {
  event.preventDefault()
  event.stopPropagation()
}

export function WorktreeCardRemoteNoteTargets({
  picker,
  roots,
  compact,
  onSend
}: {
  readonly picker: WorktreeDesktopNotePickerState
  readonly roots: readonly string[]
  readonly compact: boolean
  readonly onSend: (selectionKey: string) => void
}): React.JSX.Element | null {
  const t = useTranslate()
  const projection = useAppStoreKey('agentStatusByPaneKey', (status) => status.projection)
  const thisWindow = currentWindowKey()

  const renderedPaneKeys = useMemo(() => {
    const keys = new Set<string>()
    const stack = [...roots]
    while (stack.length > 0) {
      const key = stack.pop()!
      if (keys.has(key)) {
        continue
      }
      keys.add(key)
      for (const childKey of projection.display.children(key).keys) {
        if (!keys.has(childKey)) {
          stack.push(childKey)
        }
      }
    }
    return keys
  }, [projection, roots])

  const unmatchedItems = useMemo(() => {
    const countsByRowKey = new Map<string, number>()
    for (const item of picker.snapshot.items) {
      countsByRowKey.set(item.rowPaneKey, (countsByRowKey.get(item.rowPaneKey) ?? 0) + 1)
    }
    return picker.snapshot.items.filter(
      (item) => !renderedPaneKeys.has(item.rowPaneKey) || countsByRowKey.get(item.rowPaneKey) !== 1
    )
  }, [picker.snapshot.items, renderedPaneKeys])

  const { snapshot, ownershipSnapshot } = picker
  const showLoading = snapshot.status === 'loading' && (roots.length === 0 || snapshot.refreshing)
  const showError = snapshot.status === 'error'
  const showPartial = snapshot.status === 'ready' && snapshot.partial
  const showWindowBadges =
    snapshot.items.some((item) => item.windowKey !== thisWindow) ||
    new Set(snapshot.items.map((item) => item.windowKey)).size > 1

  if (!showLoading && !showError && !showPartial && unmatchedItems.length === 0) {
    return null
  }

  return (
    <div className={cn('flex flex-col gap-0.5', compact && 'ms-2')} onClick={stopPropagation}>
      {showLoading ? (
        <div
          role="status"
          className="flex h-6 items-center gap-1.5 px-1 text-2xs text-muted-foreground"
        >
          <LoadingSpinner className="size-3 shrink-0" />
          <span className="truncate">
            {t('reviewNotes.targets.loading', 'Checking available agents…')}
          </span>
        </div>
      ) : null}
      {showError ? (
        <div
          data-note-targets-error={snapshot.errorReason ?? 'unavailable'}
          role="status"
          className="flex items-center justify-between gap-1.5 rounded-sm border border-border bg-muted/40 px-1.5 py-1 text-3xs text-muted-foreground"
          onMouseDown={preventFocusAndStop}
        >
          <span className="flex min-w-0 items-center gap-1">
            <AlertCircle className="size-3 shrink-0" />
            <span className="truncate">
              {snapshot.errorReason === 'paired_route_unavailable'
                ? notePairedRouteUnavailableMessage(t)
                : noteRefusalMessage(snapshot.errorReason ?? 'unavailable', undefined, t)}
            </span>
          </span>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-note-targets-refresh=""
            disabled={snapshot.refreshing}
            onClick={() => refreshNoteTargetDiscoverySession(picker.sessionId, picker.owner)}
          >
            <RefreshCw className="size-2.5" />
          </Button>
        </div>
      ) : null}
      {showPartial ? (
        <div
          data-note-targets-partial="true"
          role="status"
          className="flex items-center justify-between gap-1.5 rounded-sm border border-border bg-muted/40 px-1.5 py-1 text-3xs text-muted-foreground"
          onMouseDown={preventFocusAndStop}
        >
          <span className="min-w-0 truncate">{notePartialTargetsMessage(t)}</span>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-note-targets-refresh=""
            disabled={snapshot.refreshing}
            onClick={() => refreshNoteTargetDiscoverySession(picker.sessionId, picker.owner)}
          >
            <RefreshCw className="size-2.5" />
          </Button>
        </div>
      ) : null}
      {unmatchedItems.map((item) => {
        const agentType = item.agentType as AgentType | undefined
        const displayName = item.name.trim() || formatAgentTypeLabel(agentType)
        const isSending =
          picker.modeStatus === 'sending' &&
          (picker.sendingPaneKey === item.targetKey || picker.sendingPaneKey === item.rowPaneKey)
        const disabledReason = isSending
          ? t('auto.components.sidebar.WorktreeCardAgents.sendingTarget', 'Sending...')
          : item.disabledReason
            ? agentSendDisabledReasonLabel(item.disabledReason, t)
            : undefined
        const status: 'eligible' | 'disabled' | 'sending' = isSending
          ? 'sending'
          : disabledReason
            ? 'disabled'
            : 'eligible'
        const windowLabel = showWindowBadges
          ? formatWindowLabel(item.windowKey, ownershipSnapshot, t)
          : null
        return (
          <div
            key={item.targetKey}
            className={cn(
              'agent-disclosure-row flex h-6 min-w-0 items-center gap-1 rounded-sm px-1 text-[11px] leading-none text-muted-foreground worktree-agent-row-hover',
              status === 'eligible' && 'cursor-pointer',
              status === 'sending' && 'cursor-progress opacity-75',
              status === 'disabled' && 'cursor-default opacity-60'
            )}
            data-agent-send-target={status}
            data-sidebar-note-target="remote"
            data-note-target-kind={item.target.kind}
            data-note-target-window={item.windowKey}
            title={disabledReason ?? displayName}
            onMouseDown={preventFocusAndStop}
            onPointerDown={stopPropagation}
            onClick={(event) => {
              event.preventDefault()
              event.stopPropagation()
              if (status === 'eligible') {
                onSend(item.targetKey)
              }
            }}
          >
            <AgentStateDot
              state={item.state ?? 'idle'}
              size="sm"
              title={disabledReason ? null : undefined}
              tooltipSide="right"
            />
            <span className="inline-flex shrink-0" title={formatAgentTypeLabel(agentType)}>
              <AgentTypeIcon agentType={agentType} size={13} />
            </span>
            <span className="min-w-0 flex-1 truncate text-foreground/80">
              {displayName}
              {item.subtitle?.trim() ? (
                <span className="text-muted-foreground"> - {item.subtitle.trim()}</span>
              ) : null}
            </span>
            {windowLabel ? (
              <span className="shrink-0 rounded bg-secondary px-1 py-0.5 text-3xs font-normal text-secondary-foreground">
                {windowLabel}
              </span>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}
