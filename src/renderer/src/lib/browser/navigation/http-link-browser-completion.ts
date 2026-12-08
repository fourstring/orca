import { showBrowserOpenFailure } from '../workspace/workspace-browser-open-failure-toast'
import { isAuxiliaryWorkbenchWindow } from '@/store/slices/right-sidebar/right-sidebar-dock-mode'
import { delegateOpenWorkspaceUrlInPrimaryBrowser } from '@/window-bus/right-sidebar-delegation-client'
import {
  captureBrowserLinkReveal,
  type BrowserLinkSelectionSubscriber
} from './browser-link-reveal'
import {
  isHttpLinkBackgroundOpen,
  prepareRemoteHttpLinkTab,
  resolveHttpLinkBrowserPlacement,
  showWorkspaceTabs,
  type HttpLinkBrowserTabState
} from './http-link-browser-placement'
import type { OpenHttpLinkOptions, WorkspaceHttpLinkBrowserOpener } from './http-link-destinations'
import type { HttpLinkSourceOwner } from './http-link-routing'

export function settleHttpLinkBrowserOpen(
  opening: Promise<string | null | void>,
  reveal: { dispose: () => void },
  background: boolean,
  onComplete?: OpenHttpLinkOptions['onBrowserOpenComplete']
): void {
  void opening
    .catch((error) => {
      showBrowserOpenFailure(error)
      return null
    })
    .then((pageId) => onComplete?.({ pageId: pageId ?? null, background }))
    .catch(showBrowserOpenFailure)
    .finally(reveal.dispose)
}

export function delegateHttpLinkBrowserOpenToPrimary(
  workspaceId: string,
  url: string,
  reveal: { dispose: () => void },
  onComplete?: OpenHttpLinkOptions['onBrowserOpenComplete']
): void {
  settleHttpLinkBrowserOpen(
    delegateOpenWorkspaceUrlInPrimaryBrowser({ workspaceId, url }).then((res) => {
      if (!res.ok) {
        throw new Error(res.message)
      }
      return null
    }),
    reveal,
    false,
    onComplete
  )
}

export function openRemoteHttpLinkInOrcaBrowser(input: {
  url: string
  worktreeId: string
  opts: OpenHttpLinkOptions
  openLinksInApp: boolean
  effectiveSourceOwner?: HttpLinkSourceOwner
  state: HttpLinkBrowserTabState | undefined
  getState: () => HttpLinkBrowserTabState | undefined
  storeSubscriber?: BrowserLinkSelectionSubscriber
  opener: WorkspaceHttpLinkBrowserOpener | null
}): 'orca-browser' | 'none' {
  const {
    url,
    worktreeId,
    opts,
    openLinksInApp,
    effectiveSourceOwner,
    state,
    getState,
    storeSubscriber,
    opener
  } = input
  if (isAuxiliaryWorkbenchWindow()) {
    const reveal = captureBrowserLinkReveal(
      () => getState() ?? state ?? {},
      storeSubscriber,
      opts.linkContext?.canReveal
    )
    delegateHttpLinkBrowserOpenToPrimary(worktreeId, url, reveal, opts.onBrowserOpenComplete)
    return 'orca-browser'
  }
  if (!opener || !state) {
    return 'none'
  }
  const foreground = opts.linkContext?.foreground === true
  const fields = foreground
    ? resolveHttpLinkBrowserPlacement(state, worktreeId)
    : prepareRemoteHttpLinkTab(state, worktreeId)
  if (foreground) {
    showWorkspaceTabs(state, worktreeId)
  }
  const reveal = captureBrowserLinkReveal(
    () => getState() ?? state,
    storeSubscriber,
    opts.linkContext?.canReveal
  )
  const opening = opener({
    workspaceId: worktreeId,
    url,
    intent: { kind: 'url' },
    ...fields,
    linkContext: { linkIntent: null, ...opts.linkContext, canReveal: reveal.canReveal },
    ...(opts.allowClientBrowserFallback ? { allowClientBrowserFallback: true } : {}),
    // Why: only links that already open in Orca may use a "This device" SSH host's desktop tab.
    ...(openLinksInApp ? { allowSshDeviceBrowser: true } : {}),
    ...(effectiveSourceOwner?.kind === 'runtime'
      ? { expectedRuntimeEnvironmentId: effectiveSourceOwner.runtimeEnvironmentId }
      : effectiveSourceOwner?.kind === 'ssh'
        ? { expectedSshConnectionId: effectiveSourceOwner.connectionId }
        : {})
  })
  settleHttpLinkBrowserOpen(
    opening,
    reveal,
    !foreground && isHttpLinkBackgroundOpen(state),
    opts.onBrowserOpenComplete
  )
  return 'orca-browser'
}
