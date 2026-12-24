import { useEffect, useState } from 'react'
import { AppWindow, SquareArrowOutUpRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger
} from '@/components/ui/context-menu'
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger
} from '@/components/ui/dropdown-menu'
import { preventSecondaryMenuSelection } from '@/components/ui/prevent-secondary-menu-selection'
import { useTranslate } from '@/i18n/use-translate'
import {
  executeExplicitOpenFileLink,
  formatExplicitWindowCandidateLabel,
  loadExplicitOpenFileWindowTargets,
  type ExplicitOpenFileMenuState,
  type ExplicitOpenFileSource
} from './explicit-open-file-link'

const SUB_CONTENT_CLASS = 'max-w-[calc(100vw-1rem)] whitespace-nowrap'

function useExplicitOpenFileWindowTargets(
  source: ExplicitOpenFileSource | undefined
): ExplicitOpenFileMenuState | null {
  const [menuState, setMenuState] = useState<ExplicitOpenFileMenuState | null>(null)
  useEffect(() => {
    if (!source) {
      setMenuState(null)
      return
    }
    const controller = new AbortController()
    setMenuState(null)
    void loadExplicitOpenFileWindowTargets(source, controller.signal).then((loaded) => {
      if (!controller.signal.aborted) {
        setMenuState(loaded)
      }
    })
    return () => {
      controller.abort()
    }
  }, [source])
  return menuState
}

/** Lazy on-demand window choices inside LinkActionPopover (never fetched on render or hover). */
export function LinkActionPopoverWindowTargets({
  source,
  onRun
}: {
  readonly source: ExplicitOpenFileSource | undefined
  readonly onRun: (run: () => void | Promise<void>) => void
}): React.JSX.Element | null {
  const t = useTranslate()
  const menuState = useExplicitOpenFileWindowTargets(source)
  if (!source || !menuState) {
    return null
  }
  if (menuState.kind === 'refused') {
    return (
      <div
        className="mt-1 border-t border-border px-1.5 py-1 text-xs leading-snug text-muted-foreground"
        data-open-in-window-section
        data-open-in-window-refusal={menuState.reason}
        role="status"
      >
        {menuState.message}
      </div>
    )
  }
  const { targets } = menuState
  const showExisting =
    targets.windows.length > 0 &&
    (targets.hasMultipleLiveWindows ||
      targets.windows.length > 1 ||
      targets.windows.some((candidate) => !candidate.isCurrent))
  if (!showExisting && !targets.canOpenNewWindow) {
    return null
  }
  const newWindowLabel = t('linkActions.openInWindow.newWindow', 'Open in New Window')
  const currentBadge = t('linkActions.openInWindow.currentBadge', 'Current')
  return (
    <div className="mt-1 border-t border-border pt-1" data-open-in-window-section>
      {showExisting ? (
        <>
          <div className="px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
            {t('linkActions.openInWindow.heading', 'Open in Window')}
          </div>
          {targets.windows.map((candidate) => {
            const label = formatExplicitWindowCandidateLabel(candidate, t)
            return (
              <Button
                key={candidate.windowKey}
                className="h-8 w-full justify-start gap-1.5 px-1.5 text-[13px] font-normal has-[>svg]:px-1.5"
                variant="ghost"
                data-target-window-key={candidate.windowKey}
                onClick={() =>
                  onRun(() =>
                    executeExplicitOpenFileLink({
                      source,
                      target: { kind: 'window', windowKey: candidate.windowKey },
                      targetLabel: label,
                      preResolved: targets.resolved,
                      t
                    })
                  )
                }
              >
                <AppWindow className="size-3.5 shrink-0" />
                <span className="min-w-0 flex-1 truncate text-left" title={label}>
                  {label}
                </span>
                {candidate.isCurrent ? (
                  <span className="shrink-0 rounded bg-secondary px-1 py-0.5 text-[10px] font-medium text-secondary-foreground">
                    {currentBadge}
                  </span>
                ) : null}
              </Button>
            )
          })}
        </>
      ) : null}
      {targets.canOpenNewWindow ? (
        <Button
          className="h-8 w-full justify-start gap-1.5 px-1.5 text-[13px] font-normal has-[>svg]:px-1.5"
          variant="ghost"
          data-target-window-key="new-window"
          onClick={() =>
            onRun(() =>
              executeExplicitOpenFileLink({
                source,
                target: { kind: 'new-window' },
                targetLabel: newWindowLabel,
                preResolved: targets.resolved,
                t
              })
            )
          }
        >
          <SquareArrowOutUpRight className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate text-left" title={newWindowLabel}>
            {newWindowLabel}
          </span>
        </Button>
      ) : null}
    </div>
  )
}

function LinkActionMenuWindowTargets({
  source,
  menuKind
}: {
  readonly source: ExplicitOpenFileSource | undefined
  readonly menuKind: 'dropdown' | 'context'
}): React.JSX.Element | null {
  const t = useTranslate()
  const menuState = useExplicitOpenFileWindowTargets(source)
  if (!source || !menuState) {
    return null
  }
  const Item = menuKind === 'context' ? ContextMenuItem : DropdownMenuItem
  const Separator = menuKind === 'context' ? ContextMenuSeparator : DropdownMenuSeparator
  const Sub = menuKind === 'context' ? ContextMenuSub : DropdownMenuSub
  const SubTrigger = menuKind === 'context' ? ContextMenuSubTrigger : DropdownMenuSubTrigger
  if (menuState.kind === 'refused') {
    return (
      <Item
        disabled
        className="max-w-64 whitespace-normal"
        data-open-in-window-refusal={menuState.reason}
      >
        <AppWindow className="size-3.5 shrink-0" />
        <span>{menuState.message}</span>
      </Item>
    )
  }
  const { targets } = menuState
  const showExisting =
    targets.windows.length > 0 &&
    (targets.hasMultipleLiveWindows ||
      targets.windows.length > 1 ||
      targets.windows.some((candidate) => !candidate.isCurrent))
  if (!showExisting && !targets.canOpenNewWindow) {
    return null
  }
  const newWindowLabel = t('linkActions.openInWindow.newWindow', 'Open in New Window')
  const currentBadge = t('linkActions.openInWindow.currentBadge', 'Current')
  if (!showExisting) {
    return (
      <Item
        data-target-window-key="new-window"
        onSelect={() =>
          void executeExplicitOpenFileLink({
            source,
            target: { kind: 'new-window' },
            targetLabel: newWindowLabel,
            preResolved: targets.resolved,
            t
          })
        }
      >
        <SquareArrowOutUpRight className="size-3.5 shrink-0" />
        {newWindowLabel}
      </Item>
    )
  }
  const subItems = (
    <>
      {targets.windows.map((candidate) => {
        const label = formatExplicitWindowCandidateLabel(candidate, t)
        return (
          <Item
            key={candidate.windowKey}
            data-target-window-key={candidate.windowKey}
            onSelect={() =>
              void executeExplicitOpenFileLink({
                source,
                target: { kind: 'window', windowKey: candidate.windowKey },
                targetLabel: label,
                preResolved: targets.resolved,
                t
              })
            }
          >
            <AppWindow className="size-3.5 shrink-0" />
            <span className="max-w-52 truncate" title={label}>
              {label}
            </span>
            {candidate.isCurrent ? (
              <span className="ml-auto shrink-0 rounded bg-secondary px-1 py-0.5 text-[10px] font-medium text-secondary-foreground">
                {currentBadge}
              </span>
            ) : null}
          </Item>
        )
      })}
      {targets.canOpenNewWindow ? (
        <>
          <Separator />
          <Item
            data-target-window-key="new-window"
            onSelect={() =>
              void executeExplicitOpenFileLink({
                source,
                target: { kind: 'new-window' },
                targetLabel: newWindowLabel,
                preResolved: targets.resolved,
                t
              })
            }
          >
            <SquareArrowOutUpRight className="size-3.5 shrink-0" />
            {newWindowLabel}
          </Item>
        </>
      ) : null}
    </>
  )
  return (
    <Sub>
      <SubTrigger className="[&>svg:last-child]:size-3.5" data-open-in-window-trigger>
        <AppWindow className="size-3.5 shrink-0" />
        {t('linkActions.openInWindow.heading', 'Open in Window')}
      </SubTrigger>
      {menuKind === 'context' ? (
        <ContextMenuSubContent
          className={SUB_CONTENT_CLASS}
          onPointerUpCapture={preventSecondaryMenuSelection}
        >
          {subItems}
        </ContextMenuSubContent>
      ) : (
        <DropdownMenuSubContent className={SUB_CONTENT_CLASS}>{subItems}</DropdownMenuSubContent>
      )}
    </Sub>
  )
}

/** Lazy on-demand window choices inside Native Chat and Terminal context menus (direct-open reachable). */
export function LinkActionDropdownWindowTargets({
  source
}: {
  readonly source: ExplicitOpenFileSource | undefined
}): React.JSX.Element | null {
  return <LinkActionMenuWindowTargets source={source} menuKind="dropdown" />
}

/** Lazy on-demand window choices inside Radix ContextMenu surfaces (e.g. File Explorer file menus). */
export function LinkActionContextWindowTargets({
  source
}: {
  readonly source: ExplicitOpenFileSource | undefined
}): React.JSX.Element | null {
  return <LinkActionMenuWindowTargets source={source} menuKind="context" />
}
