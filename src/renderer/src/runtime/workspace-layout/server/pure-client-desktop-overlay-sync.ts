// Incrementally push desktop-only view content (local webview pages and unsaved editor drafts) for a
// frozen pure-client paired server to main's separate desktop overlay store, debounced per tab (M1, S3).

import type { AppState } from '@/store/types'
import type {
  PureClientDesktopBrowserTabMeta,
  PureClientDesktopOverlayPatch
} from '../../../../../shared/workspace-session/pure-client-desktop-overlay'
import {
  diffBrowserOverlayEntries,
  diffDraftOverlayEntries,
  rollbackFailedOverlayDrafts,
  snapshotOverlayDraftUndo,
  type AdoptedOverlayDraftSeed,
  type TrackedDraft,
  type TrackedPages
} from './pure-client-desktop-overlay-diff'
import {
  flushPureClientDesktopOverlays,
  flushPureClientAdoptedDraftRemoval,
  forgetPureClientDepartedDrafts,
  seedPureClientAdoptedDrafts
} from './pure-client-desktop-overlay-registry'
import { createPureClientFreezeController } from './pure-client-freeze-controller'

export {
  createPureClientFreezeController,
  flushPureClientDesktopOverlays,
  flushPureClientAdoptedDraftRemoval,
  forgetPureClientDepartedDrafts,
  seedPureClientAdoptedDrafts
}

export const DEFAULT_OVERLAY_SYNC_DEBOUNCE_MS = 500

export type PureClientDesktopOverlaySyncOptions = {
  readonly debounceMs?: number
  readonly readStateForUnload?: () => AppState | null
  readonly sendPatch?: (
    environmentId: string,
    patch: PureClientDesktopOverlayPatch
  ) => void | boolean | Promise<boolean | void>
}

export function createPureClientDesktopOverlaySync(
  environmentId: string,
  options?: PureClientDesktopOverlaySyncOptions
): {
  sync: (state: AppState, force?: boolean) => void
  flush: (state: AppState) => void
  flushAsync: (state: AppState, readLatestState?: () => AppState | undefined) => Promise<boolean>
  forgetDraftKeys: (tabKeys: readonly string[]) => void
  seedAdoptedDrafts: (seeds: readonly AdoptedOverlayDraftSeed[]) => void
  dispose: (flushStateBeforeDispose?: AppState) => void
} {
  const debounceMs = options?.debounceMs ?? DEFAULT_OVERLAY_SYNC_DEBOUNCE_MS
  const sendPatch =
    options?.sendPatch ??
    ((envId: string, patch: PureClientDesktopOverlayPatch) =>
      window.api?.session?.savePureClientDesktopOverlay?.(envId, patch))

  let lastSeenPages: AppState['browserPagesByWorkspace'] | null = null
  let lastSeenHandles: AppState['remoteBrowserPageHandlesByPageId'] | null = null
  let lastSeenAnnotations: AppState['browserAnnotationsByPageId'] | null = null
  let lastSeenBrowserTabs: AppState['browserTabsByWorktree'] | null = null
  let lastSeenOpenFiles: AppState['openFiles'] | null = null
  let lastSeenDrafts: AppState['editorDrafts'] | null = null
  let flushedPages: AppState['browserPagesByWorkspace'] | null = null
  let flushedHandles: AppState['remoteBrowserPageHandlesByPageId'] | null = null
  let flushedAnnotations: AppState['browserAnnotationsByPageId'] | null = null
  let flushedBrowserTabs: AppState['browserTabsByWorktree'] | null = null
  let flushedOpenFiles: AppState['openFiles'] | null = null
  let flushedDrafts: AppState['editorDrafts'] | null = null

  let initializedSent = false
  let pendingState: AppState | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let inFlight: Promise<boolean> = Promise.resolve(true)
  let needsResendAfterFailure = false
  let disposed = false
  const sentDrafts = new Map<string, TrackedDraft>()
  const sentPages = new Map<string, TrackedPages>()
  const sentMeta = new Map<string, PureClientDesktopBrowserTabMeta>()

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  const flushState = (state: AppState): void => {
    if (disposed) {
      return
    }
    clearTimer()
    pendingState = null
    const prevDraftSnapshot = new Map(sentDrafts)
    let draftPatch: Pick<PureClientDesktopOverlayPatch, 'draftsSet' | 'draftsRemove'> = {}
    if (
      !initializedSent ||
      needsResendAfterFailure ||
      state.openFiles !== flushedOpenFiles ||
      state.editorDrafts !== flushedDrafts
    ) {
      flushedOpenFiles = state.openFiles
      flushedDrafts = state.editorDrafts
      draftPatch = diffDraftOverlayEntries(state, environmentId, sentDrafts, !initializedSent)
    }
    let browserPatch: Pick<
      PureClientDesktopOverlayPatch,
      'browserPagesSet' | 'browserPagesRemove' | 'browserTabMetaSet' | 'browserTabMetaRemove'
    > = {}
    if (
      !initializedSent ||
      state.browserPagesByWorkspace !== flushedPages ||
      state.remoteBrowserPageHandlesByPageId !== flushedHandles ||
      state.browserAnnotationsByPageId !== flushedAnnotations ||
      state.browserTabsByWorktree !== flushedBrowserTabs
    ) {
      flushedPages = state.browserPagesByWorkspace
      flushedHandles = state.remoteBrowserPageHandlesByPageId
      flushedAnnotations = state.browserAnnotationsByPageId
      flushedBrowserTabs = state.browserTabsByWorktree
      browserPatch = diffBrowserOverlayEntries(state, environmentId, sentPages, sentMeta)
    }
    const patch: PureClientDesktopOverlayPatch = { ...draftPatch, ...browserPatch }
    initializedSent = true
    if (Object.keys(patch).length === 0) {
      needsResendAfterFailure = false
      return
    }
    needsResendAfterFailure = false
    const draftUndo = snapshotOverlayDraftUndo(patch, prevDraftSnapshot)
    // Dispatch synchronously (IPC wire order + beforeunload safety), then track settlement for flushAsync.
    let started: Promise<boolean>
    try {
      started = Promise.resolve(sendPatch(environmentId, patch)).then(
        (result) => {
          if (result === false) {
            rollbackFailedOverlayDrafts(sentDrafts, draftUndo, patch)
            needsResendAfterFailure = true
            flushedOpenFiles = null
            flushedDrafts = null
            return false
          }
          return true
        },
        () => {
          rollbackFailedOverlayDrafts(sentDrafts, draftUndo, patch)
          needsResendAfterFailure = true
          flushedOpenFiles = null
          flushedDrafts = null
          return false
        }
      )
    } catch {
      rollbackFailedOverlayDrafts(sentDrafts, draftUndo, patch)
      needsResendAfterFailure = true
      flushedOpenFiles = null
      flushedDrafts = null
      started = Promise.resolve(false)
    }
    inFlight = inFlight.then(
      () => started,
      () => started
    )
  }

  const flush = (state: AppState): void => {
    if (
      pendingState !== null ||
      needsResendAfterFailure ||
      state.browserPagesByWorkspace !== flushedPages ||
      state.remoteBrowserPageHandlesByPageId !== flushedHandles ||
      state.browserAnnotationsByPageId !== flushedAnnotations ||
      state.browserTabsByWorktree !== flushedBrowserTabs ||
      state.openFiles !== flushedOpenFiles ||
      state.editorDrafts !== flushedDrafts
    ) {
      lastSeenPages = state.browserPagesByWorkspace
      lastSeenHandles = state.remoteBrowserPageHandlesByPageId
      lastSeenAnnotations = state.browserAnnotationsByPageId
      lastSeenBrowserTabs = state.browserTabsByWorktree
      lastSeenOpenFiles = state.openFiles
      lastSeenDrafts = state.editorDrafts
      flushState(state)
    }
  }

  const onBeforeUnload = (): void => {
    const state = options?.readStateForUnload?.()
    if (state) {
      flush(state)
    }
  }
  const hasUnloadListener =
    Boolean(options?.readStateForUnload) &&
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function'
  if (hasUnloadListener) {
    window.addEventListener('beforeunload', onBeforeUnload)
  }

  return {
    sync: (state, force = false) => {
      if (
        !force &&
        state.browserPagesByWorkspace === lastSeenPages &&
        state.remoteBrowserPageHandlesByPageId === lastSeenHandles &&
        state.browserAnnotationsByPageId === lastSeenAnnotations &&
        state.browserTabsByWorktree === lastSeenBrowserTabs &&
        state.openFiles === lastSeenOpenFiles &&
        state.editorDrafts === lastSeenDrafts
      ) {
        return
      }
      lastSeenPages = state.browserPagesByWorkspace
      lastSeenHandles = state.remoteBrowserPageHandlesByPageId
      lastSeenAnnotations = state.browserAnnotationsByPageId
      lastSeenBrowserTabs = state.browserTabsByWorktree
      lastSeenOpenFiles = state.openFiles
      lastSeenDrafts = state.editorDrafts
      if (force || debounceMs <= 0) {
        flushState(state)
        return
      }
      pendingState = state
      clearTimer()
      timer = setTimeout(() => {
        timer = null
        if (pendingState) {
          flushState(pendingState)
        }
      }, debounceMs)
    },
    flush,
    flushAsync: async (state, readLatestState) => {
      flush(state)
      let ok = await inFlight
      if (!disposed && (!ok || needsResendAfterFailure)) {
        flushState(readLatestState?.() ?? state)
        ok = await inFlight
      }
      if (ok) {
        needsResendAfterFailure = false
      }
      return ok
    },
    forgetDraftKeys: (tabKeys) => {
      for (const tabKey of tabKeys) {
        sentDrafts.delete(tabKey)
      }
    },
    seedAdoptedDrafts: (seeds) => {
      for (const seed of seeds) {
        sentDrafts.set(seed.tabKey, { draft: seed.draft, entry: seed.entry })
      }
      flushedOpenFiles = null
      flushedDrafts = null
    },
    dispose: (flushBeforeDispose) => {
      if (hasUnloadListener) {
        window.removeEventListener('beforeunload', onBeforeUnload)
      }
      if (flushBeforeDispose) {
        flush(flushBeforeDispose)
      }
      disposed = true
      clearTimer()
      pendingState = null
    }
  }
}
