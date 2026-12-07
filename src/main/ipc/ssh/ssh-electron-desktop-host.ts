import { powerMonitor, type BrowserWindow } from 'electron'
import type { SshDesktopHost } from '../../ssh/application/ssh-desktop-host'
import { windowRegistry } from '../../window/registry/managed-window-registry'
import {
  broadcastWorkbenchDataFanout,
  hasLiveWorkbenchWindowTarget,
  isLiveWorkbenchWindowCandidate
} from '../../window/renderer-relays/workbench-data-fanout'
import { notifyReposChanged } from '../repos/repos-changed-notification'

const SSH_WORKBENCH_FANOUT_CHANNELS: ReadonlySet<string> = new Set([
  'ssh:state-changed',
  'ssh:port-forwards-changed',
  'ssh:detected-ports-changed',
  'ssh:target-removed'
])

export function createElectronSshDesktopHost(
  getMainWindow: () => BrowserWindow | null
): SshDesktopHost {
  const livePrimaryWindow = (): BrowserWindow | null => {
    const primary = windowRegistry.getPrimaryWindow()
    if (isLiveWorkbenchWindowCandidate(primary)) {
      return primary
    }
    const bound = getMainWindow()
    return isLiveWorkbenchWindowCandidate(bound) ? bound : null
  }
  return {
    publish(channel, payload) {
      if (SSH_WORKBENCH_FANOUT_CHANNELS.has(channel)) {
        return broadcastWorkbenchDataFanout(channel, [payload], {
          fallbackWindow: getMainWindow()
        })
      }
      // Credential prompts and legacy PTY bridge relays fail closed to primary-window unicast.
      const win = livePrimaryWindow()
      if (!win) {
        return false
      }
      try {
        win.webContents.send(channel, payload)
        return true
      } catch {
        return false
      }
    },
    hasDocument: () => hasLiveWorkbenchWindowTarget(getMainWindow()),
    reposChanged: () => notifyReposChanged(livePrimaryWindow()),
    onHostResume(listener) {
      powerMonitor.on('resume', listener)
      // macOS/Windows lock without sleep can still drop VPN routes.
      powerMonitor.on('unlock-screen', listener)
      return () => {
        powerMonitor.off('resume', listener)
        powerMonitor.off('unlock-screen', listener)
      }
    },
    async clearTargetBrowserStorage(targetId) {
      const [partitions, storage] = await Promise.all([
        import('../../browser/routing/local-host-partitions/local-ssh-browser-partitions'),
        import('../../browser/routing/partitions/browser-route-partition-storage-runtime')
      ])
      await partitions.releaseLocalSshBrowserPartitionsForTarget(targetId)
      await storage.clearBrowserRoutePartitionStorageForLocalSshTarget(targetId)
      // A prepare can re-register during removal; sweep again after the release/clear race.
      await new Promise((resolve) => setTimeout(resolve, 500))
      await partitions.releaseLocalSshBrowserPartitionsForTarget(targetId)
      await storage.clearBrowserRoutePartitionStorageForLocalSshTarget(targetId)
    }
  }
}
