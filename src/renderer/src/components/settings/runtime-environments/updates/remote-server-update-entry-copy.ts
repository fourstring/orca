import {
  isRemoteServerBatchUpdatable,
  type RemoteServerUpdateEntry
} from '../../../../../../shared/remote-runtime/host-updates/remote-server-update-coordinator'
import { translate } from '@/i18n/i18n'
import type { Translate } from '@/i18n/use-translate'
import { getRemoteServerManualUpdateHelp } from './RemoteServerUpdateStatus'

export function getRemoteServerVersionDescription(
  entry: RemoteServerUpdateEntry,
  t: Translate = translate
): string {
  if (entry.currentVersion && entry.targetVersion && entry.currentVersion !== entry.targetVersion) {
    return `${entry.currentVersion} → ${entry.targetVersion}`
  }
  if (entry.currentVersion) {
    return `v${entry.currentVersion}`
  }
  return t(
    'auto.components.settings.RemoteServerUpdateDialog.versionUnavailable',
    'Version unavailable'
  )
}

export function getRemoteServerEntryHelp(
  entry: RemoteServerUpdateEntry,
  t: Translate = translate
): string | null {
  if (entry.error) {
    return entry.error
  }
  if (entry.phase === 'manual') {
    return getRemoteServerManualUpdateHelp(entry, t)
  }
  if (entry.phase === 'restarting') {
    return t(
      'auto.components.settings.RemoteServerUpdateDialog.restartingHelp',
      'Waiting for the replacement server to reconnect on the new version.'
    )
  }
  return null
}

// Held rows count toward the restart warning but not Update all; both hide when nothing is
// batch-updatable. Update all also needs more than one offered row, as a lone row has its own button.
export function getRemoteServerBatchState(entries: readonly RemoteServerUpdateEntry[]): {
  eligible: RemoteServerUpdateEntry[]
  liveTabCount: number
  liveLeafCount: number
  activeChatCount: number
  unconfirmableActiveChatCount: number
  showUpdateAll: boolean
  showRestartWarning: boolean
} {
  const offered = entries.filter((entry) => entry.phase === 'available' || entry.phase === 'failed')
  const eligible = offered.filter(isRemoteServerBatchUpdatable)
  const liveTabCount = offered.reduce((total, entry) => total + entry.liveTabCount, 0)
  const liveLeafCount = offered.reduce((total, entry) => total + entry.liveLeafCount, 0)
  const unconfirmableActiveChatCount = offered.reduce(
    (total, entry) => total + (entry.unconfirmableActiveChatCount ?? 0),
    0
  )
  const activeChatCount = offered.reduce(
    (total, entry) =>
      total +
      (entry.activeChatCount ??
        (entry.confirmActiveChatIds?.length ?? 0) + (entry.unconfirmableActiveChatCount ?? 0)),
    0
  )
  return {
    eligible,
    liveTabCount,
    liveLeafCount,
    activeChatCount,
    unconfirmableActiveChatCount,
    showUpdateAll: offered.length > 1 && eligible.length > 0,
    showRestartWarning:
      (eligible.length > 0 && (liveTabCount > 0 || liveLeafCount > 0)) ||
      activeChatCount > 0 ||
      unconfirmableActiveChatCount > 0
  }
}
