import { Pin } from 'lucide-react'
import { AttachedWorktreeCards } from '@/components/sidebar/AttachedWorktreeCards'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useTranslate } from '@/i18n/use-translate'
import { useAppStore } from '@/store'
import {
  isAuxiliaryWorkbenchWindow,
  readCurrentWindowSlotKey
} from '@/store/slices/right-sidebar/right-sidebar-dock-mode'
import { useAppStoreWithHostStatuses } from '@/store/slices/runtime-status/views/use-runtime-status-view'
import { selectSidebarChildrenByParentIdentity } from '@/store/slices/worktrees/metadata/cross-store-lineage-parents'
import { selectFolderWorkspaces } from '@/store/workspaces/catalog/workspace-record-fields'
import {
  pinAuxiliaryWorkspaceToWorktree,
  useAuxiliaryWorkspaceContextStore
} from '@/window-bus/workspace-context-sync'
import { getAttachedWorktreesForFolderWorkspace } from './folder-workspace-attached-worktrees'
import { FolderWorkspaceEmptyState } from './folder-workspace-empty-state'

export default function FolderWorkspaceWorktreesPanel(): React.JSX.Element {
  const t = useTranslate()
  const executionHostId = useAppStore((s) => s.activeWorkspaceExecutionHostId)
  const activeWorktreeId = useAppStore((s) => s.activeWorktreeId)
  const activeWorkspaceKey = useAppStore((s) => s.activeWorkspaceKey)
  const folderWorkspaces = useAppStore((s) => selectFolderWorkspaces(s))
  const childrenByParentIdentity = useAppStoreWithHostStatuses(
    selectSidebarChildrenByParentIdentity
  )
  const pinnedWorktreeId = useAuxiliaryWorkspaceContextStore((s) =>
    s.context.binding.mode === 'pin' ? s.context.binding.worktreeId : null
  )
  const isAuxiliary = isAuxiliaryWorkbenchWindow()

  const { folderWorkspace, childWorktrees, lineageChildrenByParentIdentity } =
    getAttachedWorktreesForFolderWorkspace({
      executionHostId,
      activeWorkspaceKey,
      activeWorktreeId,
      folderWorkspaces,
      childrenByParentIdentity
    })

  if (!folderWorkspace) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-center text-sm text-muted-foreground">
        {t(
          'auto.components.rightSidebar.FolderWorkspaceWorktreesPanel.unavailable',
          'Workspaces are only shown for folder workspaces.'
        )}
      </div>
    )
  }

  const pinLabel = t('multiWindow.workspaces.pinInThisWindow', 'Pin in this window')

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      <div className="border-b border-border px-4 py-3">
        <div className="truncate text-sm font-medium text-foreground">{folderWorkspace.name}</div>
        <div className="mt-1 text-xs text-muted-foreground">
          {t(
            'auto.components.rightSidebar.FolderWorkspaceWorktreesPanel.attachedCount',
            '{{count}} attached worktrees',
            { count: childWorktrees.length, defaultValue_one: '{{count}} attached worktree' }
          )}
        </div>
      </div>

      {childWorktrees.length === 0 ? (
        <FolderWorkspaceEmptyState
          folderWorkspace={folderWorkspace}
          title={t(
            'auto.components.rightSidebar.FolderWorkspaceWorktreesPanel.emptyTitle',
            'No attached worktrees yet'
          )}
          copy={t(
            'auto.components.rightSidebar.FolderWorkspaceWorktreesPanel.emptyCopy',
            'Worktrees created from this workspace will show up here.'
          )}
        />
      ) : (
        <div className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto py-2 pl-1 pr-2">
          <div className="space-y-1">
            {isAuxiliary ? (
              childWorktrees.map((wt) => (
                <div key={wt.id} className="group/aux-wt relative">
                  <AttachedWorktreeCards
                    roots={[wt]}
                    lineageChildrenByParentIdentity={lineageChildrenByParentIdentity}
                    affiliateListMode
                  />
                  <div
                    data-pinned={pinnedWorktreeId === wt.id ? 'true' : undefined}
                    className="absolute top-1.5 right-1.5 opacity-0 group-hover/aux-wt:opacity-100 focus-within:opacity-100 data-[pinned=true]:opacity-100"
                  >
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          type="button"
                          variant={pinnedWorktreeId === wt.id ? 'secondary' : 'ghost-muted'}
                          size="icon-xs"
                          aria-label={pinLabel}
                          aria-pressed={pinnedWorktreeId === wt.id}
                          data-testid={`pin-attached-worktree-${wt.id}`}
                          onClick={(event) => {
                            event.stopPropagation()
                            pinAuxiliaryWorkspaceToWorktree(
                              readCurrentWindowSlotKey(),
                              wt.id,
                              wt.hostId ?? executionHostId
                            )
                          }}
                        >
                          <Pin className="size-3" aria-hidden />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent side="top" sideOffset={4}>
                        {pinLabel}
                      </TooltipContent>
                    </Tooltip>
                  </div>
                </div>
              ))
            ) : (
              <AttachedWorktreeCards
                roots={childWorktrees}
                lineageChildrenByParentIdentity={lineageChildrenByParentIdentity}
                affiliateListMode
              />
            )}
          </div>
        </div>
      )}
    </div>
  )
}
