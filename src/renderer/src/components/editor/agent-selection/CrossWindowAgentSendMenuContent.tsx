import React, { useMemo, useRef, useState } from 'react'
import { AlertTriangle, GitBranch, MessageSquarePlus, Plus, Search, Send, X } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { MENU_LABEL_CLASS } from '@/components/ui/menu-item'
import { AgentTypeIcon } from '@/components/agent/icons/agent-type-icon'
import { AgentStateDot, agentStateLabel } from '@/components/agent/status/AgentStateDot'
import { agentSendDisabledReasonLabel } from '@/lib/agent-session/messaging/agent-send-disabled-reason-label'
import { cn } from '@/lib/class-names'
import { useTranslate, type Translate } from '@/i18n/use-translate'
import { formatAgentTypeLabel } from '../../../../../shared/agent-status/presentation/agent-type-label'
import type {
  CrossWindowSelectionDeliveryMode,
  GlobalAgentTargetRecord
} from '../../../../../shared/multi-window/global-agent-directory-types'

const ROOT_CLASS = 'flex w-full min-w-[288px] flex-col text-popover-foreground outline-hidden'
const ROW_BASE =
  'flex w-full min-w-0 rounded-[7px] px-2 py-1.5 text-left outline-hidden select-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset'
const ROW_ACTIVE = 'bg-black/8 text-foreground dark:bg-white/14'
const ROW_IDLE = 'text-foreground hover:bg-black/8 dark:hover:bg-white/14'

export type CrossWindowAgentSendMenuContentProps = {
  targets: readonly GlobalAgentTargetRecord[]
  currentWorktreeId: string | null
  deliveryMode: CrossWindowSelectionDeliveryMode
  onDeliveryModeChange?: (mode: CrossWindowSelectionDeliveryMode) => void
  onSelectTarget: (target: GlobalAgentTargetRecord, mode: CrossWindowSelectionDeliveryMode) => void
  onRequestNewAgent?: (mode: CrossWindowSelectionDeliveryMode) => void
  newAgentMenuSlot?: React.ReactNode
  disabled?: boolean
  className?: string
}

type TargetEntry = { target: GlobalAgentTargetRecord; blockedReason: string | null }

const getBlockedReason = (target: GlobalAgentTargetRecord, t: Translate): string | null =>
  target.inputBlockedReason?.trim()
    ? agentSendDisabledReasonLabel(target.inputBlockedReason, t)
    : target.activityState === 'blocked'
      ? agentSendDisabledReasonLabel('Agent needs permission', t)
      : target.activityState === 'waiting'
        ? t('editor.agentSelection.waitingForInput', 'Waiting for input')
        : target.activityState === 'exited'
          ? t('editor.agentSelection.agentExited', 'Agent exited')
          : null

const matchesQuery = (target: GlobalAgentTargetRecord, q: string): boolean =>
  !q ||
  q
    .split(/\s+/)
    .every((token) =>
      `${target.displayTitle} ${target.workspaceLabel} ${target.branchName ?? ''} ${target.agentId} ${formatAgentTypeLabel(target.agentId)}`
        .toLowerCase()
        .includes(token)
    )

function AgentTargetRow(props: {
  entry: TargetEntry
  showWorkspace: boolean
  highlighted: boolean
  disabled: boolean
  t: Translate
  onSelect: () => void
  onHover: () => void
}): React.JSX.Element {
  const { entry, showWorkspace, highlighted, disabled, t, onSelect, onHover } = props
  const { target, blockedReason } = entry
  const dotState = target.activityState === 'exited' ? 'interrupted' : target.activityState
  const typeLabel = formatAgentTypeLabel(target.agentId)
  const title = target.displayTitle.trim() || typeLabel
  const kindLabel =
    target.kind === 'structured-chat'
      ? t('editor.agentSelection.kindChat', 'Chat')
      : t('editor.agentSelection.kindTerminal', 'Terminal')

  const dimClass = disabled ? 'opacity-55' : undefined
  return (
    <button
      type="button"
      role="option"
      aria-selected={highlighted}
      aria-disabled={disabled || undefined}
      disabled={disabled}
      data-target-key={target.targetKey}
      data-nav-key={disabled ? undefined : target.targetKey}
      data-selected={highlighted ? 'true' : undefined}
      title={blockedReason ?? title}
      onClick={() => !disabled && onSelect()}
      onPointerMove={() => !disabled && onHover()}
      className={cn(
        ROW_BASE,
        'items-start gap-2',
        disabled ? 'cursor-not-allowed' : highlighted ? ROW_ACTIVE : ROW_IDLE
      )}
    >
      <div className={cn('mt-1 flex shrink-0 items-center gap-1.5', dimClass)}>
        <AgentStateDot state={dotState} size="sm" title={null} />
        <AgentTypeIcon agentType={target.agentId} size={14} className="shrink-0" />
      </div>
      <div className="min-w-0 flex-1">
        <div className={cn('flex min-w-0 items-center gap-1.5', dimClass)}>
          <span className="min-w-0 flex-1 truncate text-xs leading-4 font-medium">{title}</span>
          <Badge variant="referenceLabel" className="shrink-0">
            {kindLabel}
          </Badge>
        </div>
        {showWorkspace ? (
          <div
            className={cn(
              'mt-0.5 flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground',
              dimClass
            )}
          >
            <span className="min-w-0 truncate">{target.workspaceLabel}</span>
            {target.branchName ? (
              <Badge variant="referenceLabel" className="max-w-[128px] shrink-0 gap-0.5 font-mono">
                <GitBranch className="size-2.5 shrink-0" aria-hidden />
                <span className="truncate">{target.branchName}</span>
              </Badge>
            ) : null}
          </div>
        ) : null}
        <div
          className={cn(
            'mt-0.5 flex min-w-0 items-center gap-1 text-2xs',
            blockedReason ? 'text-status-warning-text' : 'text-muted-foreground'
          )}
        >
          {blockedReason ? <AlertTriangle className="size-3 shrink-0" aria-hidden /> : null}
          <span className="min-w-0 truncate">
            {blockedReason ?? `${typeLabel} · ${agentStateLabel(dotState, t)}`}
          </span>
        </div>
      </div>
    </button>
  )
}

/** Pure controlled cross-window agent target menu for sending or quoting editor selections. */
export function CrossWindowAgentSendMenuContent({
  targets,
  currentWorktreeId,
  deliveryMode,
  onDeliveryModeChange,
  onSelectTarget,
  onRequestNewAgent,
  newAgentMenuSlot,
  disabled = false,
  className
}: CrossWindowAgentSendMenuContentProps): React.JSX.Element {
  const t = useTranslate()
  const [query, setQuery] = useState('')
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)

  const showSearch = targets.length > 8
  const normalizedQuery = showSearch ? query.trim().toLowerCase() : ''
  const hasNewAgentAction = !newAgentMenuSlot && Boolean(onRequestNewAgent) && !disabled

  const { groups, navigableKeys } = useMemo(() => {
    const current: TargetEntry[] = []
    const other: TargetEntry[] = []
    for (const target of targets) {
      if (!matchesQuery(target, normalizedQuery)) {
        continue
      }
      const entry = { target, blockedReason: getBlockedReason(target, t) }
      ;(currentWorktreeId !== null && target.worktreeId === currentWorktreeId
        ? current
        : other
      ).push(entry)
    }
    const items = [
      {
        key: 'current',
        label: t('editor.agentSelection.currentWorkspace', 'Current workspace'),
        items: current,
        showWorkspace: false
      },
      {
        key: 'other',
        label: t('editor.agentSelection.otherWorkspaces', 'Other workspaces'),
        items: other,
        showWorkspace: true
      }
    ].filter((g) => g.items.length > 0)
    const keys = disabled
      ? []
      : [...current, ...other].filter((e) => !e.blockedReason).map((e) => e.target.targetKey)
    if (hasNewAgentAction) {
      keys.push('__new_agent__')
    }
    return { groups: items, navigableKeys: keys }
  }, [targets, normalizedQuery, currentWorktreeId, disabled, hasNewAgentAction, t])

  const effectiveActiveKey = navigableKeys.includes(activeKey ?? '')
    ? activeKey
    : normalizedQuery
      ? (navigableKeys[0] ?? null)
      : null

  const navButton = (key: string): HTMLButtonElement | null =>
    rootRef.current?.querySelector<HTMLButtonElement>(`[data-nav-key="${CSS.escape(key)}"]`) ?? null

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (
      event.key === 'Enter' &&
      effectiveActiveKey &&
      !disabled &&
      !(event.target instanceof HTMLButtonElement)
    ) {
      event.preventDefault()
      event.stopPropagation()
      navButton(effectiveActiveKey)?.click()
      return
    }
    if ((event.key !== 'ArrowDown' && event.key !== 'ArrowUp') || !navigableKeys.length) {
      return
    }
    event.preventDefault()
    event.stopPropagation()
    const step = event.key === 'ArrowDown' ? 1 : -1
    const i = effectiveActiveKey ? navigableKeys.indexOf(effectiveActiveKey) : -1
    const next =
      navigableKeys[
        i === -1
          ? step === 1
            ? 0
            : navigableKeys.length - 1
          : (i + step + navigableKeys.length) % navigableKeys.length
      ] ?? null
    setActiveKey(next)
    if (next) {
      navButton(next)?.scrollIntoView({ block: 'nearest' })
    }
  }

  const isEmpty = targets.length === 0
  const clearSearch = (): void => {
    setQuery('')
    setActiveKey(null)
    searchInputRef.current?.focus()
  }

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      data-slot="cross-window-agent-send-menu-content"
      onKeyDown={handleKeyDown}
      className={cn(ROOT_CLASS, className)}
    >
      <ToggleGroup
        type="single"
        variant="segmented-card"
        value={deliveryMode}
        onValueChange={(next) =>
          (next === 'add-to-chat' || next === 'send') && onDeliveryModeChange?.(next)
        }
        aria-label={t('editor.agentSelection.deliveryMode', 'Delivery mode')}
        className="mb-1.5"
      >
        <ToggleGroupItem
          value="add-to-chat"
          disabled={disabled}
          className="gap-1.5 px-2 text-xs font-medium"
        >
          <MessageSquarePlus className="size-3.5 shrink-0" aria-hidden />
          {t('components.native-chat.addSelectionToChat', 'Add to chat')}
        </ToggleGroupItem>
        <ToggleGroupItem
          value="send"
          disabled={disabled}
          className="gap-1.5 px-2 text-xs font-medium"
        >
          <Send className="size-3.5 shrink-0" aria-hidden />
          {t('editor.agentSelection.sendToAgent', 'Send to agent')}
        </ToggleGroupItem>
      </ToggleGroup>

      {showSearch ? (
        <div
          className="relative mb-1.5 flex items-center"
          onPointerDown={(e) => e.stopPropagation()}
        >
          <Search
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <Input
            ref={searchInputRef}
            density="compact"
            inset="leadingIcon"
            adornment={query ? 'clearButton' : 'none'}
            focusFeedback="border"
            value={query}
            disabled={disabled}
            placeholder={t('editor.agentSelection.searchPlaceholder', 'Filter agents…')}
            aria-label={t('editor.agentSelection.searchLabel', 'Filter agents')}
            onChange={(e) => {
              setQuery(e.target.value)
              setActiveKey(null)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && query) {
                e.preventDefault()
                e.stopPropagation()
                clearSearch()
              } else if (e.key !== 'Escape') {
                e.stopPropagation()
              }
            }}
          />
          {query ? (
            <button
              type="button"
              aria-label={t('editor.agentSelection.clearFilter', 'Clear filter')}
              onClick={clearSearch}
              className="absolute top-1/2 right-1.5 flex size-5 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <X className="size-3" aria-hidden />
            </button>
          ) : null}
        </div>
      ) : null}

      <div
        role="listbox"
        aria-label={t('editor.agentSelection.targetListLabel', 'Running agents')}
        className="max-h-[360px] space-y-0.5 overflow-x-hidden overflow-y-auto scrollbar-sleek"
      >
        {groups.map((group, groupIndex) => (
          <React.Fragment key={group.key}>
            {groupIndex > 0 ? (
              <div className="my-1 h-px bg-menu-separator" role="separator" />
            ) : null}
            <div className={cn(MENU_LABEL_CLASS, 'flex items-center justify-between px-2')}>
              <span>{group.label}</span>
              <span className="font-normal tabular-nums text-muted-foreground/80">
                {group.items.length}
              </span>
            </div>
            {group.items.map((entry) => (
              <AgentTargetRow
                key={entry.target.targetKey}
                entry={entry}
                showWorkspace={group.showWorkspace}
                highlighted={effectiveActiveKey === entry.target.targetKey}
                disabled={disabled || entry.blockedReason !== null}
                t={t}
                onSelect={() => onSelectTarget(entry.target, deliveryMode)}
                onHover={() => setActiveKey(entry.target.targetKey)}
              />
            ))}
          </React.Fragment>
        ))}

        {groups.length === 0 ? (
          <div className="px-2.5 py-3 text-center text-xs text-muted-foreground">
            <p className="font-medium">
              {isEmpty
                ? t('editor.agentSelection.emptyTitle', 'No running agents')
                : t('editor.agentSelection.noMatches', 'No matching agents')}
            </p>
            <p className="mt-0.5 text-2xs opacity-80">
              {isEmpty
                ? t('editor.agentSelection.emptyHint', 'Launch a new agent in this workspace.')
                : t('editor.agentSelection.clearSearchHint', 'Try another name or branch.')}
            </p>
          </div>
        ) : null}
      </div>

      <div className="my-1 h-px bg-menu-separator" role="separator" />

      <div className={cn(MENU_LABEL_CLASS, 'px-2')}>
        {t('editor.agentSelection.newAgentSection', 'New agent in this workspace')}
      </div>
      {newAgentMenuSlot ?? (
        <button
          type="button"
          disabled={disabled || !onRequestNewAgent}
          data-new-agent-action="true"
          data-nav-key={hasNewAgentAction ? '__new_agent__' : undefined}
          data-selected={effectiveActiveKey === '__new_agent__' ? 'true' : undefined}
          onClick={() => onRequestNewAgent?.(deliveryMode)}
          onPointerMove={() => hasNewAgentAction && setActiveKey('__new_agent__')}
          className={cn(
            ROW_BASE,
            'items-center gap-2 text-xs font-medium',
            isEmpty
              ? 'bg-secondary text-secondary-foreground hover:bg-accent'
              : effectiveActiveKey === '__new_agent__'
                ? ROW_ACTIVE
                : ROW_IDLE,
            (disabled || !onRequestNewAgent) && 'cursor-not-allowed opacity-50'
          )}
        >
          <span
            className={cn(
              'flex size-5 shrink-0 items-center justify-center rounded-md',
              isEmpty ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground'
            )}
          >
            <Plus className="size-3.5" aria-hidden />
          </span>
          <span className="min-w-0 flex-1 truncate">
            {deliveryMode === 'send'
              ? t('editor.agentSelection.startAndSend', 'Start agent and send selection')
              : t('editor.agentSelection.startAndAddToChat', 'Start agent with draft')}
          </span>
        </button>
      )}
    </div>
  )
}
