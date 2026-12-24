import type { AppState } from '@/store/types'
import { setPureClientPartitionFrozen } from '../../web-session-tabs-sync/frame-drawn/frame-drawn-server-workspace-set'
import { syncPureClientPartitionFreeze } from './server-layout-stream-policy'
import { registerActivePureClientOverlay } from './pure-client-desktop-overlay-registry'
import { createPureClientDesktopOverlaySync } from './pure-client-desktop-overlay-sync'

export function createPureClientFreezeController(
  environmentId: string,
  getState: () => AppState
): {
  settle: (live: boolean, hasPendingHandover: boolean) => void
  onStoreChange: (state: AppState, live: boolean) => void
  unfreeze: (notifyMain: boolean) => void
  close: (returnWorkspaces: boolean) => void
} {
  let handoverReported = false
  let frozen = false
  let closed = false
  let stopFreezeWatch: (() => void) | null = null
  const overlaySync = createPureClientDesktopOverlaySync(environmentId, {
    readStateForUnload: () => (frozen ? getState() : null)
  })
  const activateLocalFreeze = (): void => {
    if (closed || !handoverReported || frozen) {
      return
    }
    frozen = true
    registerActivePureClientOverlay(environmentId, {
      flushAsync: overlaySync.flushAsync,
      forgetDraftKeys: overlaySync.forgetDraftKeys,
      seedAdoptedDrafts: overlaySync.seedAdoptedDrafts,
      flushNow: overlaySync.flush,
      getLatestState: getState
    })
    setPureClientPartitionFrozen(environmentId, true)
    overlaySync.sync(getState(), true)
  }
  const clearFreezeWatch = (): void => {
    stopFreezeWatch?.()
    stopFreezeWatch = null
  }
  return {
    settle: (live, hasPendingHandover) => {
      if (!live || hasPendingHandover || handoverReported) {
        return
      }
      handoverReported = true
      clearFreezeWatch()
      stopFreezeWatch =
        window.api?.session?.onPureClientFrozenChanged?.((event) => {
          if (event.environmentId !== environmentId) {
            return
          }
          if (event.frozen) {
            activateLocalFreeze()
          } else if (frozen) {
            frozen = false
            registerActivePureClientOverlay(environmentId, null)
            setPureClientPartitionFrozen(environmentId, false)
          }
        }) ?? null
      const report = window.api?.session?.setPureClientFrozen?.(environmentId, true)
      if (!report) {
        activateLocalFreeze()
        return
      }
      void Promise.resolve(report)
        .then((confirmed) => {
          // R4-1: stay unfrozen locally while main waits on another window's pending handover.
          if (confirmed !== false) {
            activateLocalFreeze()
          }
        })
        .catch(() => {})
    },
    onStoreChange: (state, live) => {
      if (live && frozen) {
        overlaySync.sync(state)
      }
    },
    unfreeze: (notifyMain) => {
      if (handoverReported || frozen) {
        handoverReported = false
        frozen = false
        registerActivePureClientOverlay(environmentId, null)
        clearFreezeWatch()
        overlaySync.dispose()
        syncPureClientPartitionFreeze(environmentId, false, notifyMain)
      }
    },
    close: (returnWorkspaces) => {
      closed = true
      registerActivePureClientOverlay(environmentId, null)
      clearFreezeWatch()
      overlaySync.dispose(!returnWorkspaces && frozen ? getState() : undefined)
    }
  }
}
