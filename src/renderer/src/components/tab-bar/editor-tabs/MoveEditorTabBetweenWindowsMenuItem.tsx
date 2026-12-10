import { useSyncExternalStore } from 'react'
import { AppWindow, PanelRight } from 'lucide-react'
import {
  isAuxiliarySlotTransferBlocked,
  subscribeAuxiliarySlotTransferBlocked
} from '@/app-shell/multi-window/auxiliary-deck-persistence-gate'
import { ContextMenuItem, ContextMenuSeparator } from '@/components/ui/context-menu'
import { useTranslate } from '@/i18n/use-translate'
import { useAppStore } from '@/store/index'
import { editorTabWorkspace } from '@/store/slices/editor/tabs/workspace-editor-files'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import {
  isAuxiliaryWorkbenchWindow,
  isPrimaryWorkbenchWindow,
  readCurrentWindowSlotKey
} from '@/store/slices/right-sidebar/right-sidebar-dock-mode'
import {
  isTransferableEditorFileTab,
  moveEditorTabToOtherWindow,
  type EditorTabTransferDirection
} from '@/window-bus/editor-tab-cross-window-transfer'
import {
  isEditorTabFileTransferInFlight,
  isPrimaryAuxiliarySlotRedocking,
  subscribeEditorTabTransferLocks,
  subscribePrimaryAuxiliarySlotRedocking
} from '@/window-bus/editor-tab-transfer-locks'
import { useWindowTopologyStore } from '@/window-bus/window-topology-store'

type TransferableTabMenuFile = Pick<
  OpenFile,
  | 'id'
  | 'filePath'
  | 'language'
  | 'worktreeId'
  | 'mode'
  | 'diffSource'
  | 'branchCompare'
  | 'commitCompare'
>

export function useEditorTabCrossWindowMoveDirection(
  file: TransferableTabMenuFile,
  unifiedTabId: string
): EditorTabTransferDirection | null {
  const isPrimary = isPrimaryWorkbenchWindow()
  const isAuxiliary = isAuxiliaryWorkbenchWindow()
  const slotKey = readCurrentWindowSlotKey()
  const placementWorkspaceId = useAppStore(
    (s) => editorTabWorkspace(s.unifiedTabsByWorktree, unifiedTabId) ?? file.worktreeId
  )
  const hasDetachedSidebar = useWindowTopologyStore(
    (s) => s.detachedWindowBySurfaceKind['right-sidebar'] !== undefined
  )
  const hasPrimaryTarget = useWindowTopologyStore(
    (s) => !s.hasSnapshot || Object.values(s.windowsById).some((entry) => entry?.role === 'primary')
  )
  const primaryRedockingSidebar = useSyncExternalStore(
    subscribePrimaryAuxiliarySlotRedocking,
    () => isPrimary && isPrimaryAuxiliarySlotRedocking('right-sidebar'),
    () => false
  )
  const auxiliaryBlocked = useSyncExternalStore(
    subscribeAuxiliarySlotTransferBlocked,
    () => isAuxiliary && isAuxiliarySlotTransferBlocked(slotKey),
    () => false
  )

  if (isPrimary) {
    if (
      !hasDetachedSidebar ||
      primaryRedockingSidebar ||
      !isTransferableEditorFileTab(file, placementWorkspaceId, 'to-auxiliary')
    ) {
      return null
    }
    return 'to-auxiliary'
  }
  if (isAuxiliary) {
    if (
      !hasPrimaryTarget ||
      auxiliaryBlocked ||
      !isTransferableEditorFileTab(file, placementWorkspaceId, 'to-primary')
    ) {
      return null
    }
    return 'to-primary'
  }
  return null
}

export function MoveEditorTabBetweenWindowsMenuItem({
  file,
  unifiedTabId,
  isPinned,
  direction,
  trailingSeparator = false
}: {
  file: TransferableTabMenuFile
  unifiedTabId: string
  isPinned: boolean
  direction: EditorTabTransferDirection | null
  trailingSeparator?: boolean
}): React.JSX.Element | null {
  const t = useTranslate()
  const isTransferInFlight = useSyncExternalStore(
    subscribeEditorTabTransferLocks,
    () => isEditorTabFileTransferInFlight(file.id),
    () => false
  )
  if (!direction) {
    return null
  }

  const label =
    direction === 'to-auxiliary'
      ? t('multiWindow.tabTransfer.moveToSidebarWindow', 'Move to Sidebar Window')
      : t('multiWindow.tabTransfer.moveToMainWindow', 'Move to Main Window')

  return (
    <>
      <ContextMenuItem
        disabled={isTransferInFlight}
        onSelect={() => {
          void moveEditorTabToOtherWindow({
            fileId: file.id,
            unifiedTabId,
            isPinned
          })
        }}
      >
        {direction === 'to-auxiliary' ? (
          <PanelRight className="size-3.5" />
        ) : (
          <AppWindow className="size-3.5" />
        )}
        {label}
      </ContextMenuItem>
      {trailingSeparator ? <ContextMenuSeparator /> : null}
    </>
  )
}
