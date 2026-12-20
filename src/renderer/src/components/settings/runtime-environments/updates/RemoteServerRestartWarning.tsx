import { AlertTriangle } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'

export function RemoteServerRestartWarning({
  showLiveWarning,
  liveTabCount,
  liveLeafCount,
  activeChatCount,
  unconfirmableActiveChatCount = 0
}: {
  showLiveWarning: boolean
  liveTabCount: number
  liveLeafCount: number
  activeChatCount: number
  unconfirmableActiveChatCount?: number
}): React.JSX.Element {
  const t = useTranslate()
  const confirmableActiveChatCount = Math.max(0, activeChatCount - unconfirmableActiveChatCount)
  const liveTabLabel =
    liveTabCount === 1
      ? t('auto.components.settings.RemoteServerUpdateDialog.liveTabOne', '1 live tab')
      : t('auto.components.settings.RemoteServerUpdateDialog.liveTabs', '{{value0}} live tabs', {
          value0: liveTabCount
        })
  const liveLeafLabel =
    liveLeafCount === 1
      ? t('auto.components.settings.RemoteServerUpdateDialog.livePaneOne', '1 live pane')
      : t('auto.components.settings.RemoteServerUpdateDialog.livePanes', '{{value0}} live panes', {
          value0: liveLeafCount
        })
  return (
    <div className="flex gap-2 rounded-lg border border-border bg-muted/40 p-3 text-xs">
      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <div className="space-y-1">
        {showLiveWarning ? (
          <p>
            {t(
              'auto.components.settings.RemoteServerUpdateDialog.restartWarning',
              'Updating restarts these servers. {{value0}} and {{value1}} may briefly disconnect.',
              { value0: liveTabLabel, value1: liveLeafLabel }
            )}
          </p>
        ) : null}
        {confirmableActiveChatCount > 0 ? (
          <p>
            {t(
              'auto.components.settings.RemoteServerUpdateDialog.activeChatsWarning',
              '{{count}} active chats are running on servers below. Restarting stops their current turns; they are skipped by Update all until they finish or you confirm per server.',
              {
                count: confirmableActiveChatCount,
                defaultValue_one:
                  '{{count}} active chat is running on a server below. Restarting stops its current turn; it is skipped by Update all until it finishes or you confirm on that server.'
              }
            )}
          </p>
        ) : null}
        {unconfirmableActiveChatCount > 0 ? (
          <p>
            {t(
              'auto.components.settings.RemoteServerUpdateDialog.unconfirmableChatsWarning',
              '{{count}} additional active sessions (such as Quick Chat or starting chats) are running on servers below. Stop or close them before restarting.',
              {
                count: unconfirmableActiveChatCount,
                defaultValue_one:
                  '{{count}} additional active session (such as Quick Chat or a starting chat) is running on a server below. Stop or close it before restarting.'
              }
            )}
          </p>
        ) : null}
      </div>
    </div>
  )
}
