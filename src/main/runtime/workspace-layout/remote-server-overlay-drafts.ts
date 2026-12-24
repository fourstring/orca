import {
  normalizeExecutionHostId,
  parseExecutionHostId,
  toRuntimeExecutionHostId
} from '../../../shared/execution-host/execution-host'
import {
  workspaceIdentityOf,
  type WorkspaceIdentity
} from '../../../shared/window-ownership/window-claims'
import type { WorkspaceShare } from '../../../shared/window-ownership/window-group-claims'
import type { EditorDraft } from '../../../shared/workspace-layout/persistence/workspace-layout-beside'
import type { PublishedWorkspaceLayout } from '../../../shared/workspace-layout/published-layout/workspace-layout-published'
import type { WorkspaceLayoutRecordChange } from '../../../shared/workspace-layout/published-layout/workspace-layout-records'
import type {
  PureClientDesktopOverlay,
  PureClientDesktopOverlayPatch
} from '../../../shared/workspace-session/pure-client-desktop-overlay'
import type { PersistedBrowserPage } from '../../../shared/workspace-session/workspace-session-state-types'
import { diffEditorDraftMaps } from '../terminal/surface/window-layout-editor-drafts'
import type { createWindowShareFrames } from '../terminal/surface/window-layout-share-frames'
import type { RemoteCacheApplyResult, RemoteServerLayoutCache } from './remote-server-layout-cache'
import type { RemoteServerLayoutManager } from './remote-server-layout-client'
import type {
  RemoteLayoutStructuralDelta,
  RemoteServerLayoutTransport
} from './remote-server-layout-types'
import {
  createEditorDraftOverlayGuards,
  visibleEditorDraftsForLayout,
  type RemoteWindowEditorDraftsReader
} from './remote-server-overlay-editor-drafts'

export { createEditorDraftOverlayGuards, type RemoteWindowEditorDraftsReader }

export type RemoteServerUpstreamSessionDeps = {
  readonly getTransport: () => RemoteServerLayoutTransport | null
  readonly isActive: () => boolean
  readonly shareForWindow: (windowKey: string, ws: WorkspaceIdentity) => WorkspaceShare
  readonly logFailure: (what: string, error: unknown) => void
  readonly readOverlay?: () => PureClientDesktopOverlay | null
  readonly readWindowEditorDrafts?: RemoteWindowEditorDraftsReader
  readonly onBeforeFanout?: (
    applied: Exclude<RemoteCacheApplyResult, { kind: 'resync' }>,
    fromSnapshot?: boolean
  ) => void
  readonly onReconcileWorkspace?: (workspaceKey: string) => void
  readonly onRefused: (code: string) => void
  readonly onCommitted: (delta: RemoteLayoutStructuralDelta) => void
}

/** Attach desktop-only browser pages and window-scoped editor drafts from the overlay onto fanned-out paired layouts. */
export function createRemoteOverlayDrafts(
  readOverlay?: () => PureClientDesktopOverlay | null,
  editorDrafts?: {
    readonly readDrafts: (workspaceKey: string) => ReadonlyMap<string, EditorDraft> | undefined
    readonly getProjectedLayout: (key: string) => PublishedWorkspaceLayout | undefined
  }
) {
  const lastSentDraftsByKey = new Map<string, Record<string, EditorDraft> | undefined>()
  return {
    attach: (key: string, layout: PublishedWorkspaceLayout): PublishedWorkspaceLayout => {
      let overlay: PureClientDesktopOverlay | null | undefined
      let browserPagesByWorkspace: Record<string, PersistedBrowserPage[]> | undefined
      if (readOverlay && layout.browserTabs.length > 0) {
        for (const tab of layout.browserTabs) {
          if (!tab.clientHost?.desktopOnly || layout.browserPagesByWorkspace?.[tab.id]?.length) {
            continue
          }
          overlay = overlay === undefined ? readOverlay() : overlay
          const pages = overlay?.browserPagesByWorkspace?.[tab.id]
          if (pages && pages.length > 0) {
            browserPagesByWorkspace ??= { ...layout.browserPagesByWorkspace }
            browserPagesByWorkspace[tab.id] = pages.every(
              (page) => page.browserRuntimeEnvironmentId === null
            )
              ? [...pages]
              : pages.map((page) => ({ ...page, browserRuntimeEnvironmentId: null }))
          }
        }
      }
      const attachedDrafts = visibleEditorDraftsForLayout(key, layout, editorDrafts?.readDrafts)
      if (editorDrafts) {
        lastSentDraftsByKey.set(key, attachedDrafts)
      }
      if (!browserPagesByWorkspace && !attachedDrafts) {
        return layout
      }
      return {
        ...layout,
        ...(browserPagesByWorkspace ? { browserPagesByWorkspace } : {}),
        ...(attachedDrafts ? { editorDrafts: attachedDrafts } : {})
      }
    },
    forget: (key: string) => {
      lastSentDraftsByKey.delete(key)
    },
    refilter: (key: string) => {
      if (!editorDrafts) {
        return undefined
      }
      const projected = editorDrafts.getProjectedLayout(key)
      const next = projected
        ? visibleEditorDraftsForLayout(key, projected, editorDrafts.readDrafts)
        : undefined
      const diff = diffEditorDraftMaps(lastSentDraftsByKey.get(key), next)
      lastSentDraftsByKey.set(key, next)
      return diff
    },
    sync: () => {}
  }
}

function upgradesDesktopOnlyRecordChange(
  shareFrames: ReturnType<typeof createWindowShareFrames>,
  key: string,
  share: WorkspaceShare,
  layout: PublishedWorkspaceLayout | undefined,
  change: WorkspaceLayoutRecordChange | null
): WorkspaceLayoutRecordChange | null {
  if (
    change?.change === 'records' &&
    share.kind !== 'none' &&
    layout &&
    change.browserTabs?.set?.some((tab) => tab.clientHost?.desktopOnly)
  ) {
    return { key, change: 'layout', layout: shareFrames.whole(key, share, layout) }
  }
  return change
}

export function projectRemoteOwnerChange(
  shareFrames: ReturnType<typeof createWindowShareFrames>,
  key: string,
  share: WorkspaceShare,
  layout: PublishedWorkspaceLayout | undefined
): WorkspaceLayoutRecordChange[] {
  if (share.kind === 'none' || !layout) {
    return shareFrames.drop(key) ? [{ key, change: 'removed' }] : []
  }
  const change = upgradesDesktopOnlyRecordChange(
    shareFrames,
    key,
    share,
    layout,
    shareFrames.ownerChange(key, share, layout)
  )
  return change ? [change] : []
}

/** Lazy predicate for desktop-only browser tabs still live on the server outside `windowKey`'s share (e.g. popped out to a booting window). */
export function createDesktopOnlyHeldOutsideWindowCheck(
  cache: RemoteServerLayoutCache | undefined,
  shareForWindow: (windowKey: string, ws: WorkspaceIdentity) => WorkspaceShare,
  envId: string,
  windowKey: string
): ((browserTabId: string) => boolean) | undefined {
  if (!cache?.hadLiveSnapshot) {
    return undefined
  }
  const hostId = toRuntimeExecutionHostId(envId)
  const shareByWorkspace = new Map<string, WorkspaceShare>()
  const heldByBrowserTab = new Map<string, boolean>()
  const shareOf = (workspaceKey: string): WorkspaceShare => {
    let share = shareByWorkspace.get(workspaceKey)
    if (!share) {
      share = shareForWindow(windowKey, workspaceIdentityOf(hostId, workspaceKey))
      shareByWorkspace.set(workspaceKey, share)
    }
    return share
  }
  return (browserTabId: string): boolean => {
    const cached = heldByBrowserTab.get(browserTabId)
    if (cached !== undefined) {
      return cached
    }
    let held = false
    for (const workspaceKey of cache.desktopOnlyBrowserTabWorkspaces(browserTabId)) {
      const share = shareOf(workspaceKey)
      if (share.kind === 'all') {
        continue
      }
      if (share.kind === 'none') {
        held = true
        break
      }
      const groupId = cache.desktopOnlyBrowserTabGroupId(workspaceKey, browserTabId)
      if (groupId !== undefined && !share.groupIds.has(groupId)) {
        held = true
        break
      }
    }
    heldByBrowserTab.set(browserTabId, held)
    return held
  }
}

export function isHiddenDesktopOnlyOverviewTab(
  published: PublishedWorkspaceLayout,
  browserTab: PublishedWorkspaceLayout['browserTabs'][number] | undefined,
  desktopOverlay: PureClientDesktopOverlay | null | undefined,
  ownHostClientId: string | null | undefined
): boolean {
  if (!browserTab?.clientHost?.desktopOnly) {
    return false
  }
  const wrongDesktop =
    ownHostClientId != null && browserTab.clientHost.browserHostClientId !== ownHostClientId
  const unbacked =
    desktopOverlay !== undefined &&
    !desktopOverlay?.browserPagesByWorkspace?.[browserTab.id]?.length &&
    !published.browserTabStates?.[browserTab.id] &&
    !published.browserPagesByWorkspace?.[browserTab.id]?.length
  return wrongDesktop || unbacked
}

export function remoteOverviewBrowserTitle(
  tab: { readonly kind: string; readonly customTitle?: string | null },
  browserTab: PublishedWorkspaceLayout['browserTabs'][number] | undefined,
  desktopOverlay: PureClientDesktopOverlay | null | undefined,
  fallback: string
): string {
  if (tab.kind !== 'browser' || tab.customTitle?.trim() || browserTab?.label?.trim()) {
    return fallback
  }
  return (
    (browserTab && desktopOverlay?.browserPagesByWorkspace?.[browserTab.id]?.[0]?.title?.trim()) ||
    fallback
  )
}

export function projectRemoteRecordChanges(
  shareFrames: ReturnType<typeof createWindowShareFrames>,
  shareOf: (key: string) => WorkspaceShare,
  getLayout: (key: string) => PublishedWorkspaceLayout | undefined,
  changes: readonly WorkspaceLayoutRecordChange[]
): WorkspaceLayoutRecordChange[] {
  const out: WorkspaceLayoutRecordChange[] = []
  for (const change of changes) {
    const projected = shareFrames.project(change)
    if (!projected) {
      continue
    }
    if (
      projected.change === 'records' &&
      projected.browserTabs?.set?.some((tab) => tab.clientHost?.desktopOnly)
    ) {
      const share = shareOf(change.key)
      const layout = share.kind !== 'none' ? getLayout(change.key) : undefined
      if (share.kind !== 'none' && layout) {
        out.push({
          key: change.key,
          change: 'layout',
          layout: shareFrames.whole(change.key, share, layout)
        })
        continue
      }
    }
    out.push(projected)
  }
  return out
}

export function runtimeEnvIdOf(hostId: string | null | undefined): string | null {
  const parsed = parseExecutionHostId(normalizeExecutionHostId(hostId) ?? '')
  return parsed?.kind === 'runtime' ? parsed.environmentId : null
}

export function applyRemoteDesktopOverlayPatch(
  layouts: Pick<RemoteServerLayoutManager, 'cacheFor' | 'shareForWindow' | 'partitions'>,
  envId: string,
  windowKey: string,
  patch: PureClientDesktopOverlayPatch,
  onDeferred?: (tabKey: string) => void
): boolean {
  const hasBrowserRemoval =
    (patch.browserPagesRemove?.length ?? 0) > 0 || (patch.browserTabMetaRemove?.length ?? 0) > 0
  const hasDraftMutation =
    Object.keys(patch.draftsSet ?? {}).length > 0 || (patch.draftsRemove?.length ?? 0) > 0
  return layouts.partitions.applyDesktopOverlayPatch(
    envId,
    windowKey,
    patch,
    hasBrowserRemoval
      ? createDesktopOnlyHeldOutsideWindowCheck(
          layouts.cacheFor(envId),
          layouts.shareForWindow,
          envId,
          windowKey
        )
      : undefined,
    hasDraftMutation
      ? createEditorDraftOverlayGuards(
          layouts.cacheFor(envId),
          layouts.shareForWindow,
          envId,
          windowKey,
          layouts.partitions.drafts.handoffGuard,
          onDeferred
        )
      : undefined
  )
}
