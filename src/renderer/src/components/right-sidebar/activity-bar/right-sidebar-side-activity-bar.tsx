import React, { useState } from 'react'
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable'
import type { CheckStatus as CoarseCheckStatus } from '../../../../../shared/github/pull-requests/pull-request-types'
import type {
  ActiveRightSidebarTab,
  ActivityBarPosition
} from '../../../../../shared/ui-chrome/ui-chrome-types'
import { ContextMenu, ContextMenuTrigger } from '@/components/ui/context-menu'
import { TooltipProvider } from '@/components/ui/tooltip'
import { TopActivityOverflowMenu, type ActivityBarItem } from './activity-bar-buttons'
import { ActivityBarPositionMenuHost } from './lazy-activity-bar-position-menu'
import { SortableActivityButton } from './sortable-activity-button'
import { useActivityBarContextPlugin } from './use-activity-bar-context-plugin'

type CheckStatus = CoarseCheckStatus | 'cancelled'

export function RightSidebarSideActivityBar({
  visibleItems,
  orderedItems,
  hiddenActiveItem,
  effectiveTab,
  onSelectTab,
  checksStatus,
  activityBarPosition,
  onChangeActivityBarPosition,
  isBotPage
}: {
  visibleItems: ActivityBarItem[]
  orderedItems: ActivityBarItem[]
  hiddenActiveItem?: ActivityBarItem
  effectiveTab: ActiveRightSidebarTab
  onSelectTab: (tab: ActiveRightSidebarTab, fromKeyboard: boolean) => void
  checksStatus: CheckStatus | null
  activityBarPosition: ActivityBarPosition
  onChangeActivityBarPosition: (position: ActivityBarPosition) => void
  isBotPage: boolean
}): React.JSX.Element {
  const contextPlugin = useActivityBarContextPlugin()
  const [sideContextMenuOpen, setSideContextMenuOpen] = useState(false)

  return (
    <ContextMenu onOpenChange={setSideContextMenuOpen}>
      <ContextMenuTrigger
        asChild
        onContextMenu={contextPlugin.onContextMenu}
        onPointerDown={contextPlugin.onPointerDown}
      >
        <div className="flex w-10 min-w-[40px] flex-col items-center border-l border-border bg-sidebar side-activity-bar-windows-inset">
          <TooltipProvider>
            <SortableContext
              items={visibleItems.map((item) => item.id)}
              strategy={verticalListSortingStrategy}
            >
              {visibleItems.map((item) => (
                <SortableActivityButton
                  key={item.id}
                  item={item}
                  layout="side"
                  active={effectiveTab === item.id}
                  onClick={(fromKeyboard) => onSelectTab(item.id, fromKeyboard)}
                  statusIndicator={item.id === 'checks' ? checksStatus : null}
                />
              ))}
            </SortableContext>
            {hiddenActiveItem && (
              <TopActivityOverflowMenu
                items={[hiddenActiveItem]}
                activeTab={effectiveTab}
                onSelect={onSelectTab}
                checksStatus={checksStatus}
                arrangementItems={orderedItems}
                activityBarPosition={activityBarPosition}
                onChangeActivityBarPosition={onChangeActivityBarPosition}
                isBotPage={isBotPage}
              />
            )}
          </TooltipProvider>
        </div>
      </ContextMenuTrigger>
      <ActivityBarPositionMenuHost
        open={sideContextMenuOpen}
        currentPosition={activityBarPosition}
        onChangePosition={onChangeActivityBarPosition}
        pluginKey={contextPlugin.pluginKey}
        itemId={contextPlugin.itemId}
        items={orderedItems}
        isBotPage={isBotPage}
      />
    </ContextMenu>
  )
}
