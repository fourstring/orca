import type { PureClientDesktopOverlayPatch } from '../../../shared/workspace-session/pure-client-desktop-overlay'
import type { OverlayDraftMutationGuards } from './remote-server-desktop-overlay-mutate'
import type { RemoteServerDesktopOverlayStore } from './remote-server-desktop-overlay-store'
import type { PersistedOpenFile } from '../../../shared/workspace-session/workspace-session-state-types'
import {
  mergeRemoteWindowEditorDrafts,
  type RemoteDraftHandoffSource
} from './remote-server-overlay-editor-drafts'
import {
  emptyOverlayBucket,
  isOverlayBucketEmpty,
  MIGRATED_WINDOW_KEY,
  sameOverlayDraft,
  type PersistedServerOverlay
} from './remote-server-desktop-overlay-parse'

export function transferOverlayDraftInEntry(
  entry: PersistedServerOverlay,
  fromWindowKey: string,
  toWindowKey: string,
  tabKey: string,
  file: PersistedOpenFile,
  isWindowLive?: (key: string) => boolean
): boolean {
  let changed = false
  for (const [otherKey, otherBucket] of Object.entries(entry.byWindow)) {
    if (otherKey === toWindowKey) {
      continue
    }
    if (
      otherKey === fromWindowKey ||
      otherKey === MIGRATED_WINDOW_KEY ||
      (isWindowLive && !isWindowLive(otherKey))
    ) {
      if (tabKey in otherBucket.drafts) {
        delete otherBucket.drafts[tabKey]
        changed = true
        if (isOverlayBucketEmpty(otherBucket)) {
          delete entry.byWindow[otherKey]
        }
      }
    }
  }
  const targetBucket = entry.byWindow[toWindowKey] ?? emptyOverlayBucket()
  if (!sameOverlayDraft(targetBucket.drafts[tabKey], file)) {
    targetBucket.drafts[tabKey] = file
    changed = true
  }
  entry.byWindow[toWindowKey] = targetBucket
  return changed
}

export function restoreOverlayDraftIfAbsentInEntry(
  entry: PersistedServerOverlay,
  windowKey: string,
  tabKey: string,
  file: PersistedOpenFile
): boolean {
  const bucket = entry.byWindow[windowKey] ?? emptyOverlayBucket()
  if (tabKey in bucket.drafts) {
    return false
  }
  bucket.drafts[tabKey] = file
  entry.byWindow[windowKey] = bucket
  return true
}

export function clearOverlayDraftInEntry(
  entry: PersistedServerOverlay,
  fromWindowKey: string,
  tabKey: string,
  isWindowLive?: (key: string) => boolean
): boolean {
  let changed = false
  for (const [otherKey, otherBucket] of Object.entries(entry.byWindow)) {
    if (
      otherKey !== fromWindowKey &&
      otherKey !== MIGRATED_WINDOW_KEY &&
      isWindowLive?.(otherKey)
    ) {
      continue
    }
    if (tabKey in otherBucket.drafts) {
      delete otherBucket.drafts[tabKey]
      changed = true
      if (isOverlayBucketEmpty(otherBucket)) {
        delete entry.byWindow[otherKey]
      }
    }
  }
  return changed
}

export function readWindowOverlayDraftsForWorkspace(
  entry: PersistedServerOverlay,
  windowKey: string,
  worktreeId: string,
  isWindowLive?: (key: string) => boolean
): Map<string, PersistedOpenFile> {
  const out = new Map<string, PersistedOpenFile>()
  const ownBucket = entry.byWindow[windowKey]
  if (ownBucket) {
    for (const [tabKey, file] of Object.entries(ownBucket.drafts)) {
      if (file.worktreeId === worktreeId && file.dirtyDraftContent !== undefined) {
        out.set(tabKey, file)
      }
    }
  }
  const migrated = entry.byWindow[MIGRATED_WINDOW_KEY]
  if (!migrated) {
    return out
  }
  for (const [tabKey, file] of Object.entries(migrated.drafts)) {
    if (file.worktreeId !== worktreeId || file.dirtyDraftContent === undefined || out.has(tabKey)) {
      continue
    }
    const ownedByOtherLive = Object.entries(entry.byWindow).some(
      ([otherKey, otherBucket]) =>
        otherKey !== windowKey &&
        otherKey !== MIGRATED_WINDOW_KEY &&
        (isWindowLive ? isWindowLive(otherKey) : true) &&
        tabKey in otherBucket.drafts
    )
    if (!ownedByOtherLive) {
      out.set(tabKey, file)
    }
  }
  return out
}

export function createPureClientOverlayDraftOps(deps: {
  readonly overlay: RemoteServerDesktopOverlayStore
  readonly canAccept: (envId: string) => boolean
  readonly isKnownPureOrFrozen: (envId: string) => boolean
  readonly ensureOverlayMigrated: (envId: string) => void
  readonly getLiveWindowKeys: () => readonly string[] | undefined
}) {
  const { overlay, canAccept, isKnownPureOrFrozen, ensureOverlayMigrated, getLiveWindowKeys } = deps
  const getLiveWindowCheck = (): ((key: string) => boolean) | undefined => {
    const liveSet = new Set(getLiveWindowKeys() ?? [])
    return liveSet.size > 0 ? (key: string) => liveSet.has(key) : undefined
  }
  let handoffSource: RemoteDraftHandoffSource | undefined
  return {
    get handoffGuard(): RemoteDraftHandoffSource | undefined {
      return handoffSource
    },
    setHandoffSource: (source: RemoteDraftHandoffSource | undefined): void => {
      handoffSource = source
    },
    clearEnvironmentHandoffs: (
      envId: string,
      options?: { readonly dropUncertain?: boolean }
    ): void => {
      handoffSource?.clearEnvironment?.(envId, options)
    },
    canAccept,
    readWindowForWorkspace: (
      envId: string,
      windowKey: string,
      worktreeId: string
    ): Map<string, PersistedOpenFile> | undefined =>
      overlay.getWindowDraftsForWorkspace(envId, windowKey, worktreeId, getLiveWindowCheck()),
    readMergedForWindow: (envId: string, windowKey: string, worktreeId: string) =>
      mergeRemoteWindowEditorDrafts(
        overlay.getWindowDraftsForWorkspace(envId, windowKey, worktreeId, getLiveWindowCheck()),
        handoffSource?.readActiveDraftsForWindow(envId, windowKey, worktreeId)
      ),
    sessionReaders: (envId: string, getSession?: () => RemoteServerUpstreamSession) => ({
      readOverlay: () => overlay.getMerged(envId),
      readWindowEditorDrafts: (windowKey: string, workspaceKey: string) =>
        mergeRemoteWindowEditorDrafts(
          overlay.getWindowDraftsForWorkspace(envId, windowKey, workspaceKey, getLiveWindowCheck()),
          handoffSource?.readActiveDraftsForWindow(envId, windowKey, workspaceKey)
        ),
      ...(getSession
        ? {
            onBeforeFanout: (
              applied: Exclude<RemoteCacheApplyResult, { kind: 'resync' }>,
              fromSnapshot = false
            ) => {
              const s = getSession()
              handoffSource?.reconcileBeforeFanout?.({
                envId,
                statusIdentity: s.statusIdentity,
                touchedWorkspaces:
                  fromSnapshot || applied.kind === 'reset'
                    ? 'all'
                    : applied.kind === 'records'
                      ? new Set(applied.workspaces.map((e) => e.key))
                      : new Set([applied.key]),
                authoritativeForUnmoved: fromSnapshot || applied.kind !== 'records',
                cache: s.cache
              })
            },
            onReconcileWorkspace: (workspaceKey: string) => {
              const s = getSession()
              handoffSource?.reconcileBeforeFanout?.({
                envId,
                statusIdentity: s.statusIdentity,
                touchedWorkspaces: new Set([workspaceKey]),
                authoritativeForUnmoved: true,
                cache: s.cache
              })
            }
          }
        : {})
    }),
    applyPatch: (
      envId: string,
      windowKey: string,
      patch: PureClientDesktopOverlayPatch,
      preserveRemovedBrowserTab?: (browserTabId: string) => boolean,
      draftGuards?: OverlayDraftMutationGuards
    ): boolean => {
      if (!canAccept(envId)) {
        return false
      }
      if (isKnownPureOrFrozen(envId)) {
        ensureOverlayMigrated(envId)
      }
      return overlay.applyPatch(
        envId,
        windowKey,
        patch,
        getLiveWindowCheck(),
        preserveRemovedBrowserTab,
        draftGuards
      )
    },
    transfer: (
      envId: string,
      from: string,
      to: string,
      tabKey: string,
      file: PersistedOpenFile
    ): boolean => {
      if (!canAccept(envId)) {
        return false
      }
      if (isKnownPureOrFrozen(envId)) {
        ensureOverlayMigrated(envId)
      }
      return overlay.transferDraft(envId, from, to, tabKey, file, getLiveWindowCheck())
    },
    restoreIfAbsent: (
      envId: string,
      windowKey: string,
      tabKey: string,
      file: PersistedOpenFile
    ): boolean => {
      if (!canAccept(envId)) {
        return false
      }
      if (isKnownPureOrFrozen(envId)) {
        ensureOverlayMigrated(envId)
      }
      return overlay.restoreDraftIfAbsent(envId, windowKey, tabKey, file)
    },
    clear: (envId: string, from: string, tabKey: string): boolean =>
      canAccept(envId) && overlay.clearDraft(envId, from, tabKey, getLiveWindowCheck())
  }
}
import type { RemoteCacheApplyResult } from './remote-server-layout-cache'
import type { RemoteServerUpstreamSession } from './remote-server-upstream-session'
