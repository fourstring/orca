import { AgentSettingsMenuItem } from '@/components/agent/AgentSettingsMenuItem'
import { delegateOpenAgentSettingsInPrimary } from '@/components/editor/review-note-delivery/cross-window-review-notes-client'
import { useAppStore } from '@/store'
import { isAuxiliaryWorkbenchWindow } from '@/store/slices/right-sidebar/right-sidebar-dock-mode'

/** Opens Settings › Agents; ends every agent list in the + menu. */
export function OpenAgentSettingsMenuItem({
  variant
}: {
  variant?: 'launch' | 'create'
}): React.JSX.Element {
  const openSettingsPage = useAppStore((s) => s.openSettingsPage)
  const openSettingsTarget = useAppStore((s) => s.openSettingsTarget)
  return (
    <AgentSettingsMenuItem
      variant={variant}
      onSelect={() => {
        if (isAuxiliaryWorkbenchWindow()) {
          void delegateOpenAgentSettingsInPrimary()
          return
        }
        openSettingsTarget({ pane: 'agents', repoId: null })
        openSettingsPage()
      }}
    />
  )
}
