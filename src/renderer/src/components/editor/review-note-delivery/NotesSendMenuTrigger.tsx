import React from 'react'
import { AlertCircle, Check, Send } from 'lucide-react'
import { DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { translate } from '@/i18n/i18n'
import { useTranslate, type Translate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import type { NoteReservationState } from '../../../../../shared/window-ownership/window-note-reservation'
import { SendNotesButton, type SendNotesButtonSize } from './SendNotesButton'

function enabledSendTooltip(t: Translate = translate): string {
  return t('auto.components.editor.NotesSendMenu.sendNotesToAgent', 'Send notes to an agent')
}

export function preventAgentSendTargetOutsideDismiss(
  event: CustomEvent<{ originalEvent: Event }>
): void {
  const target = event.detail.originalEvent.target
  if (!(target instanceof Element)) {
    return
  }
  if (
    target.closest(
      '[data-agent-send-target="eligible"], [data-agent-send-target="disabled"], [data-agent-send-target="sending"]'
    )
  ) {
    event.preventDefault()
  }
}

export function NoteScopeMenuRow({
  label,
  count
}: {
  label: string
  count: number
}): React.JSX.Element {
  return (
    <span className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] items-center gap-3">
      <span className="truncate">{label}</span>
      <span className="text-[11px] tabular-nums text-muted-foreground">{count}</span>
    </span>
  )
}

export function NotesSendMenuTrigger({
  batchTrigger,
  requestedCount,
  hasDeliverableNotes,
  lockedDeliveryState,
  canOpenMenu,
  disabledReason,
  triggerClassName,
  iconClassName
}: {
  readonly batchTrigger?: { size?: SendNotesButtonSize; flush?: boolean }
  readonly requestedCount: number
  readonly hasDeliverableNotes: boolean
  readonly lockedDeliveryState?: NoteReservationState
  readonly canOpenMenu: boolean
  readonly disabledReason?: string
  readonly triggerClassName?: string
  readonly iconClassName: string
}): React.JSX.Element {
  const t = useTranslate()
  if (batchTrigger) {
    return (
      <DropdownMenuTrigger asChild>
        <SendNotesButton
          count={requestedCount}
          sending={!hasDeliverableNotes && lockedDeliveryState === 'in_flight'}
          deliveryState={lockedDeliveryState}
          size={batchTrigger.size}
          flush={batchTrigger.flush}
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        />
      </DropdownMenuTrigger>
    )
  }
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className={cn(
              'inline-flex items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-muted-foreground',
              triggerClassName
            )}
            disabled={!canOpenMenu}
            aria-description={canOpenMenu ? undefined : disabledReason}
            aria-label={enabledSendTooltip(t)}
            data-note-delivery-state={lockedDeliveryState}
            onMouseDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
          >
            {lockedDeliveryState === 'unconfirmed' ? (
              <AlertCircle className={iconClassName} />
            ) : lockedDeliveryState === 'pending_cleanup' ? (
              <Check className={iconClassName} />
            ) : (
              <Send className={iconClassName} />
            )}
          </button>
        </DropdownMenuTrigger>
      </TooltipTrigger>
      {hasDeliverableNotes || disabledReason ? (
        <TooltipContent side="bottom" sideOffset={6}>
          {hasDeliverableNotes ? enabledSendTooltip(t) : disabledReason}
        </TooltipContent>
      ) : null}
    </Tooltip>
  )
}
