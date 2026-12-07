import { useCallback, useRef, useState } from 'react'
import type React from 'react'
import { GitBranch, Link2, PictureInPicture2, Pin } from 'lucide-react'
import { hasCustomTitleBar, isMac, shortcutPlatform } from '@/app-shell/chrome/app-window-chrome'
import { SidebarToggleIcon } from '@/components/icons/SidebarToggleIcon'
import { WorktreeHostContextBadge } from '@/components/sidebar/workspace-card/host/WorktreeHostContextBadge'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import type { AuxiliaryWorkspaceBinding } from '../../../../shared/multi-window/window-descriptor-types'

export type AuxiliaryTitlebarPlatform = 'darwin' | 'win32' | 'linux'

export type AuxiliaryTitlebarStripProps = {
  surfaceTitle: string
  workspaceName: string | null
  branchName?: string | null
  environmentLabel?: string | null
  binding: AuxiliaryWorkspaceBinding
  bindingReady?: boolean
  onTogglePin: () => void
  onRequestRedock: () => void
  sidebarOpen?: boolean
  onToggleSidebar?: () => void
  platform?: AuxiliaryTitlebarPlatform
  isFullScreen?: boolean
  trailingControls?: React.ReactNode
  className?: string
}

const MAC_TRAFFIC_LIGHT_WIDTH_PX = 80
const CUSTOM_WINDOW_CONTROLS_WIDTH_PX = 138
const IDENTITY_MIN_CONTENT_BUDGET_PX = 110
const ENV_BADGE_MIN_CONTENT_BUDGET_PX = 240
const BRANCH_BADGE_MIN_CONTENT_BUDGET_PX = 280
const FULL_BINDING_PILL_MIN_CONTENT_BUDGET_PX = 380
const SURFACE_TITLE_WITH_WORKSPACE_MIN_CONTENT_BUDGET_PX = 460

function resolveDefaultPlatform(): AuxiliaryTitlebarPlatform {
  if (isMac) {
    return 'darwin'
  }
  return shortcutPlatform === 'win32' ? 'win32' : 'linux'
}

function useMeasuredHeaderWidth(): {
  headerRef: (node: HTMLElement | null) => void
  stripWidth: number | null
} {
  const [stripWidth, setStripWidth] = useState<number | null>(null)
  const observerRef = useRef<ResizeObserver | null>(null)
  const widthRef = useRef<number | null>(null)

  const headerRef = useCallback((node: HTMLElement | null) => {
    observerRef.current?.disconnect()
    observerRef.current = null

    const commitWidth = (width: number | null): void => {
      if (Object.is(widthRef.current, width)) {
        return
      }
      widthRef.current = width
      setStripWidth(width)
    }

    if (!node || typeof ResizeObserver === 'undefined') {
      commitWidth(node ? node.getBoundingClientRect().width : null)
      return
    }

    const updateWidth = (): void => {
      commitWidth(node.getBoundingClientRect().width)
    }
    updateWidth()
    const observer = new ResizeObserver(updateWidth)
    observer.observe(node)
    observerRef.current = observer
  }, [])

  return { headerRef, stripWidth }
}

/** Pure controlled titlebar strip for detached auxiliary workbench windows. */
export function AuxiliaryTitlebarStrip({
  surfaceTitle,
  workspaceName,
  branchName = null,
  environmentLabel = null,
  binding,
  bindingReady = true,
  onTogglePin,
  onRequestRedock,
  sidebarOpen,
  onToggleSidebar,
  platform,
  isFullScreen = false,
  trailingControls,
  className
}: AuxiliaryTitlebarStripProps): React.JSX.Element {
  const t = useTranslate()
  const { headerRef, stripWidth } = useMeasuredHeaderWidth()
  const resolvedPlatform = platform ?? resolveDefaultPlatform()
  const isDarwin = resolvedPlatform === 'darwin'
  const isPinned = binding.mode === 'pin'
  const trimmedWorkspaceName = workspaceName?.trim() || null
  const trimmedBranchName = branchName?.trim() || null
  const trimmedEnvironmentLabel = environmentLabel?.trim() || null
  const reservesCustomWindowControlsSpacer =
    !trailingControls && !isDarwin && (platform !== undefined || hasCustomTitleBar)

  const chromeAllowance =
    (isDarwin && !isFullScreen ? MAC_TRAFFIC_LIGHT_WIDTH_PX : 0) +
    (onToggleSidebar ? 32 : 0) +
    (trailingControls || reservesCustomWindowControlsSpacer ? CUSTOM_WINDOW_CONTROLS_WIDTH_PX : 0)
  const contentBudget = stripWidth === null ? null : Math.max(0, stripWidth - chromeAllowance)

  const showIdentity = contentBudget === null || contentBudget >= IDENTITY_MIN_CONTENT_BUDGET_PX
  const showSurfaceTitle =
    !trimmedWorkspaceName ||
    contentBudget === null ||
    contentBudget >= SURFACE_TITLE_WITH_WORKSPACE_MIN_CONTENT_BUDGET_PX
  const showBranchBadge =
    Boolean(trimmedBranchName) &&
    (contentBudget === null || contentBudget >= BRANCH_BADGE_MIN_CONTENT_BUDGET_PX)
  const showEnvironmentBadge =
    Boolean(trimmedEnvironmentLabel) &&
    (contentBudget === null || contentBudget >= ENV_BADGE_MIN_CONTENT_BUDGET_PX)
  const compactBindingPill =
    contentBudget !== null && contentBudget < FULL_BINDING_PILL_MIN_CONTENT_BUDGET_PX

  const bindingLabel = isPinned
    ? t('multiWindow.titlebar.pinned', 'Pinned')
    : t('multiWindow.titlebar.followPrimary', 'Follow primary')
  const bindingAriaLabel = isPinned
    ? t(
        'multiWindow.titlebar.unpinAriaLabel',
        'Pinned to current workspace. Click to follow primary window.'
      )
    : t(
        'multiWindow.titlebar.pinAriaLabel',
        'Following primary window. Click to pin to current workspace.'
      )
  const redockLabel = t('multiWindow.titlebar.dockBackToMainWindow', 'Dock back to main window')
  const sidebarToggleLabel = sidebarOpen
    ? t('multiWindow.titlebar.hideSidebar', 'Hide sidebar')
    : t('multiWindow.titlebar.showSidebar', 'Show sidebar')

  const bindingButton = (
    <Button
      type="button"
      variant={isPinned ? 'secondary-pill' : 'outline'}
      size={compactBindingPill ? 'icon-toolbar' : 'pill'}
      aria-pressed={isPinned}
      aria-label={bindingAriaLabel}
      data-testid="auxiliary-workspace-binding-pill"
      data-binding-mode={binding.mode}
      onClick={onTogglePin}
    >
      {isPinned ? (
        <Pin className={compactBindingPill ? 'size-3.5' : undefined} aria-hidden />
      ) : (
        <Link2 className={compactBindingPill ? 'size-3.5' : undefined} aria-hidden />
      )}
      {!compactBindingPill ? <span className="max-w-[116px] truncate">{bindingLabel}</span> : null}
    </Button>
  )

  return (
    <header
      ref={headerRef}
      data-slot="auxiliary-titlebar-strip"
      data-platform={resolvedPlatform}
      className={cn(
        'titlebar w-full shrink-0 gap-2 overflow-hidden',
        (!isDarwin || isFullScreen) && (compactBindingPill ? 'pl-2' : 'pl-3'),
        !trailingControls && !reservesCustomWindowControlsSpacer && 'pr-2.5',
        className
      )}
    >
      {isDarwin && !isFullScreen ? (
        <div className="titlebar-traffic-light-pad" aria-hidden />
      ) : null}

      <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
        {showIdentity ? (
          <>
            {showSurfaceTitle ? (
              <span
                className={cn(
                  'max-w-[108px] shrink-0 truncate text-xs font-medium',
                  trimmedWorkspaceName ? 'text-muted-foreground' : 'text-foreground'
                )}
                title={surfaceTitle}
              >
                {surfaceTitle}
              </span>
            ) : null}

            {trimmedWorkspaceName ? (
              <>
                {showSurfaceTitle ? (
                  <span className="h-3.5 w-px shrink-0 bg-border" aria-hidden />
                ) : null}
                <span
                  className={cn(
                    'max-w-[148px] shrink truncate text-xs font-medium text-foreground',
                    showBranchBadge || showEnvironmentBadge ? 'min-w-[3.25rem]' : 'min-w-0'
                  )}
                  title={trimmedWorkspaceName}
                >
                  {trimmedWorkspaceName}
                </span>
              </>
            ) : null}

            {showBranchBadge && trimmedBranchName ? (
              <Badge
                variant="compactSubtle"
                className="min-w-0 max-w-[160px] shrink"
                title={trimmedBranchName}
              >
                <GitBranch className="size-3 shrink-0" aria-hidden />
                <span className="min-w-0 truncate font-mono">{trimmedBranchName}</span>
              </Badge>
            ) : null}

            {showEnvironmentBadge && trimmedEnvironmentLabel ? (
              <WorktreeHostContextBadge
                label={trimmedEnvironmentLabel}
                title={trimmedEnvironmentLabel}
                className="min-w-[3rem] max-w-[7.5rem] shrink"
              />
            ) : null}
          </>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1.5 [-webkit-app-region:no-drag]">
        {!bindingReady ? null : compactBindingPill ? (
          <Tooltip>
            <TooltipTrigger asChild>{bindingButton}</TooltipTrigger>
            <TooltipContent side="bottom" sideOffset={6}>
              {bindingLabel}
            </TooltipContent>
          </Tooltip>
        ) : (
          bindingButton
        )}

        {onToggleSidebar ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost-muted"
                size="icon-toolbar"
                aria-pressed={sidebarOpen}
                aria-label={sidebarToggleLabel}
                data-testid="auxiliary-sidebar-toggle-button"
                onClick={onToggleSidebar}
              >
                <SidebarToggleIcon side="right" size={14} />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom" sideOffset={6}>
              {sidebarToggleLabel}
            </TooltipContent>
          </Tooltip>
        ) : null}

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost-muted"
              size="icon-toolbar"
              aria-label={redockLabel}
              data-testid="auxiliary-redock-button"
              onClick={onRequestRedock}
            >
              <PictureInPicture2 className="size-3.5" aria-hidden />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom" sideOffset={6}>
            {redockLabel}
          </TooltipContent>
        </Tooltip>
      </div>

      {trailingControls ? (
        <div
          data-slot="auxiliary-titlebar-trailing"
          className="flex h-full shrink-0 items-center [-webkit-app-region:no-drag]"
        >
          <span className="h-4 w-px shrink-0 bg-border/70" aria-hidden />
          {trailingControls}
        </div>
      ) : reservesCustomWindowControlsSpacer ? (
        <div
          className="window-controls-titlebar-spacer w-[var(--window-controls-width,138px)]"
          aria-hidden
        />
      ) : null}
    </header>
  )
}
