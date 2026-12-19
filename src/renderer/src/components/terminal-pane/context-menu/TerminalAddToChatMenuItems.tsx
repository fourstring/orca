import { Quote } from 'lucide-react'
import { DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { useTranslate } from '@/i18n/use-translate'
import { AddToChatSubmenu } from '../../native-chat/selection-quotes/AddToChatMenu'
import type { TerminalAddToCurrentChatAction } from '../clipboard/terminal-current-chat-target'

export function TerminalAddToChatMenuItems({
  addToCurrentChat,
  addToChat
}: {
  addToCurrentChat: TerminalAddToCurrentChatAction | null
  addToChat: { worktreeId: string; quote: string } | null
}): React.JSX.Element {
  const t = useTranslate()
  return (
    <>
      <DropdownMenuItem
        disabled={!addToChat || !addToCurrentChat || addToCurrentChat.disabledReason !== undefined}
        title={
          addToCurrentChat?.disabledReason ??
          addToCurrentChat?.label ??
          (addToChat
            ? t('components.native-chat.noCurrentChatAvailable', 'No active chat in this workspace')
            : undefined)
        }
        onSelect={() => {
          if (addToChat && addToCurrentChat && !addToCurrentChat.disabledReason) {
            addToCurrentChat.onSelect()
          }
        }}
      >
        <Quote />
        {t('components.native-chat.addSelectionToCurrentChat', 'Add to current chat')}
      </DropdownMenuItem>
      {addToChat ? (
        <AddToChatSubmenu {...addToChat} launchSource="terminal_context_menu" />
      ) : (
        <DropdownMenuItem disabled>
          <Quote />
          {t('components.native-chat.addSelectionToChat', 'Add to chat')}
        </DropdownMenuItem>
      )}
    </>
  )
}
