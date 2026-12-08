import React, { useCallback, useState } from 'react'
import { PictureInPicture2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useTranslate } from '@/i18n/use-translate'
import { keepPaneFocusPressProps } from '@/lib/overlay-interaction/focus-keeping-press'
import { useAppStore } from '@/store/index'
import { canDetachRightSidebarInCurrentWindow } from '@/store/slices/right-sidebar/right-sidebar-dock-mode'
import { ORCA_MULTI_WINDOW_ENABLED } from '../../../../shared/multi-window/multi-window-switch'

export function DetachRightSidebarButton(): React.JSX.Element | null {
  const t = useTranslate()
  const [isDetaching, setIsDetaching] = useState(false)
  const canDetach = ORCA_MULTI_WINDOW_ENABLED && canDetachRightSidebarInCurrentWindow()

  const handleDetach = useCallback(() => {
    if (isDetaching || !canDetachRightSidebarInCurrentWindow()) {
      return
    }
    const state = useAppStore.getState()
    setIsDetaching(true)
    void Promise.resolve(
      window.api.windows.detachSurface({
        slotKey: 'right-sidebar',
        surfaceKind: 'right-sidebar',
        initialWorktreeId: state.activeWorktreeId,
        initialExecutionHostId: state.activeWorkspaceExecutionHostId
      })
    )
      .then((result) => {
        if (result.ok && result.windowId) {
          useAppStore.getState().markRightSidebarDetached({
            windowId: result.windowId,
            slotKey: 'right-sidebar'
          })
          return
        }
        toast.error(
          t(
            'multiWindow.rightSidebar.detachFailed',
            'Could not detach the sidebar into a new window.'
          )
        )
      })
      .catch(() => {
        toast.error(
          t(
            'multiWindow.rightSidebar.detachFailed',
            'Could not detach the sidebar into a new window.'
          )
        )
      })
      .finally(() => {
        setIsDetaching(false)
      })
  }, [isDetaching, t])

  if (!canDetach) {
    return null
  }

  const label = t('multiWindow.rightSidebar.detachToWindow', 'Detach sidebar to window')

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost-muted"
          size="icon-toolbar"
          disabled={isDetaching}
          aria-label={label}
          data-testid="detach-right-sidebar-button"
          onClick={handleDetach}
          {...keepPaneFocusPressProps}
        >
          <PictureInPicture2 className="size-3.5" aria-hidden />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={6}>
        {label}
      </TooltipContent>
    </Tooltip>
  )
}
