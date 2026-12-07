import { Suspense, useCallback, useLayoutEffect } from 'react'
import type React from 'react'
import { createPortal } from 'react-dom'
import { WindowControls } from '@/app-shell/chrome/WindowControls'
import {
  MAC_TRAFFIC_LIGHTS_WIDTH,
  WINDOW_CONTROLS_HEIGHT,
  WINDOW_CONTROLS_WIDTH,
  hasCustomTitleBar,
  supportsLinuxTilingWindowMode
} from '@/app-shell/chrome/app-window-chrome'
import {
  isPairedWebClientWindow,
  shouldRenderDesktopWindowChrome
} from '@/app-shell/chrome/desktop-window-chrome'
import { getRendererAppPlatform } from '@/app-shell/platform/renderer-app-platform'
import { lazyWithRetry as lazy } from '@/app-shell/startup/lazy-with-retry'
import { ConfirmationDialogProvider } from '@/components/dismiss/confirmation/confirmation-dialog'
import { RecoverableRenderErrorBoundary } from '@/components/error-boundaries/RecoverableRenderErrorBoundary'
import { LinkRoutingPreferenceDialogProvider } from '@/components/link-actions/link-routing-preference-dialog'
import { AddToChatPointMenuHost } from '@/components/native-chat/selection-quotes/AddToChatPointMenuHost'
import { ManagedSignInGate } from '@/components/orca-profiles/ManagedSignInGate'
import RightSidebar from '@/components/right-sidebar/RightSidebar'
import { getDefaultRightSidebarActivityItems } from '@/components/right-sidebar/activity-bar/right-sidebar-default-activity-items'
import PinnedTabCloseDialog from '@/components/terminal-pane/layout/close/PinnedTabCloseDialog'
import { Button } from '@/components/ui/button'
import { Toaster } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import { useAppStore } from '@/store/index'
import type { AppState } from '@/store/types'
import { selectWorkspaceByHostTarget } from '@/store/workspaces/selection/workspace-host-target'
import {
  toggleAuxiliaryWorkspacePin,
  useAuxiliaryWorkspaceContextStore
} from '@/window-bus/workspace-context-sync'
import {
  LOCAL_EXECUTION_HOST_ID,
  parseExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import type {
  AuxiliaryWorkspaceBinding,
  DetachedSurfaceKind,
  WindowSlotKey
} from '../../../../shared/multi-window/window-descriptor-types'
import { isManagedAuthBlocked } from '../../../../shared/orca-profiles/orca-managed-auth-gate'
import { hostWorktreeTarget } from '../../../../shared/worktree/host-qualified-identity'
import { AuxiliaryTitlebarStrip, type AuxiliaryTitlebarPlatform } from './AuxiliaryTitlebarStrip'
import { useAuxiliaryShellServices } from './use-auxiliary-shell-services'
import { useAuxiliaryStartupHydration } from './use-auxiliary-startup-hydration'

const LazyTabGroupSplitLayout = lazy(() => import('@/components/tab-group/TabGroupSplitLayout'))
const LazyEditorPanel = lazy(() => import('@/components/editor/EditorPanel'))
const LazyEditorAutosaveController = lazy(
  () => import('@/components/editor/autosave/EditorAutosaveController')
)

export type AuxiliaryWorkbenchRootProps = {
  slotKey?: WindowSlotKey
  surfaceKind?: DetachedSurfaceKind | null
  bindingOverride?: AuxiliaryWorkspaceBinding
  onTogglePinOverride?: () => void
  onRequestRedockOverride?: () => void
  platform?: AuxiliaryTitlebarPlatform
  trailingControls?: React.ReactNode
  skipRuntimeServices?: boolean
  mountToasterPortal?: boolean
}

const SUB_HEADER_CHROME_RESET_STYLE: React.CSSProperties & Record<`--${string}`, string> = {
  '--window-controls-width': '0px',
  '--window-controls-height': '0px',
  '--collapsed-sidebar-header-width': '0px'
}

function selectActiveEnvironmentLabel(state: AppState, hostId: string | null): string | null {
  const parsed = parseExecutionHostId(hostId)
  if (!parsed || parsed.kind === 'local') {
    return null
  }
  if (parsed.kind === 'ssh') {
    const label =
      state.sshTargetLabels.get(parsed.targetId) ??
      state.removedSshTargetLabels.get(parsed.targetId) ??
      parsed.targetId
    return `SSH \u00B7 ${label}`
  }
  const env = state.runtimeEnvironments.find((entry) => entry.id === parsed.environmentId)
  return env?.name ?? parsed.environmentId
}

export function AuxiliaryWorkbenchRoot({
  slotKey: slotKeyProp,
  surfaceKind: surfaceKindProp,
  bindingOverride,
  onTogglePinOverride,
  onRequestRedockOverride,
  platform,
  trailingControls,
  skipRuntimeServices = false,
  mountToasterPortal = !skipRuntimeServices
}: AuxiliaryWorkbenchRootProps = {}): React.JSX.Element {
  const t = useTranslate()
  const bootstrap = typeof window !== 'undefined' ? window.api?.windows?.bootstrap : undefined
  const slotKey: WindowSlotKey = slotKeyProp ?? bootstrap?.slotKey ?? 'right-sidebar'
  const surfaceKind: DetachedSurfaceKind | null =
    surfaceKindProp !== undefined ? surfaceKindProp : (bootstrap?.surfaceKind ?? 'right-sidebar')

  useAuxiliaryStartupHydration(slotKey, surfaceKind, { enabled: !skipRuntimeServices })
  useAuxiliaryShellServices(slotKey, surfaceKind, { enabled: !skipRuntimeServices })

  const tilingWindowMode = useAppStore(
    (s) => supportsLinuxTilingWindowMode && s.settings?.linuxTilingWindowMode === true
  )
  const managedAuthBlocked = useAppStore(
    (s) =>
      isManagedAuthBlocked(s.orcaProfileAuthStatus) ||
      (window.api?.orcaProfiles?.initialManagedDevice === true && s.orcaProfileAuthStatus === null)
  )
  const windowControlsWidth = tilingWindowMode ? '46px' : WINDOW_CONTROLS_WIDTH
  const windowControlsHeight = WINDOW_CONTROLS_HEIGHT

  useLayoutEffect(() => {
    if (skipRuntimeServices) {
      return
    }
    const root = document.documentElement.style
    root.setProperty('--window-controls-width', windowControlsWidth)
    root.setProperty('--window-controls-height', windowControlsHeight)
    root.setProperty('--mac-traffic-lights-width', MAC_TRAFFIC_LIGHTS_WIDTH)
  }, [skipRuntimeServices, windowControlsHeight, windowControlsWidth])

  const liveBinding = useAuxiliaryWorkspaceContextStore((s) => s.context.binding)
  const seededFromStartup = useAuxiliaryWorkspaceContextStore((s) => s.seededFromStartup)
  const binding = bindingOverride ?? liveBinding
  const bindingReady = bindingOverride !== undefined || skipRuntimeServices || seededFromStartup

  const activeWorktreeId = useAppStore((s) => s.activeWorktreeId)
  const activeExecutionHostId = useAppStore((s) => s.activeWorkspaceExecutionHostId)
  const activeWorkspace = useAppStore((s) =>
    s.activeWorktreeId
      ? (selectWorkspaceByHostTarget(
          s,
          hostWorktreeTarget({
            id: s.activeWorktreeId,
            hostId: s.activeWorkspaceExecutionHostId ?? LOCAL_EXECUTION_HOST_ID
          })
        ) ?? null)
      : null
  )
  const environmentLabel = useAppStore((s) =>
    selectActiveEnvironmentLabel(s, activeExecutionHostId)
  )

  const activeLayout = useAppStore((s) =>
    s.activeWorktreeId ? (s.layoutByWorktree[s.activeWorktreeId] ?? null) : null
  )
  const focusedGroupId = useAppStore((s) =>
    s.activeWorktreeId ? s.activeGroupIdByWorktree[s.activeWorktreeId] : undefined
  )
  const activeTabCount = useAppStore((s) =>
    s.activeWorktreeId ? (s.unifiedTabsByWorktree[s.activeWorktreeId]?.length ?? 0) : 0
  )
  const hasDirectActiveOpenFile = useAppStore((s) =>
    Boolean(
      s.activeFileId &&
      s.openFiles.some(
        (f) =>
          f.id === s.activeFileId && (!s.activeWorktreeId || f.worktreeId === s.activeWorktreeId)
      )
    )
  )
  const hasOpenEditorDeck =
    (Boolean(activeWorktreeId) && Boolean(activeLayout) && activeTabCount > 0) ||
    hasDirectActiveOpenFile

  const rightSidebarOpen = useAppStore((s) => s.rightSidebarOpen)
  const rightSidebarTab = useAppStore((s) => s.rightSidebarTab)
  const rightSidebarExplorerView = useAppStore((s) => s.rightSidebarExplorerView)
  const activityBarPosition = useAppStore((s) => s.activityBarPosition)
  const setRightSidebarOpen = useAppStore((s) => s.setRightSidebarOpen)
  const toggleRightSidebar = useAppStore((s) => s.toggleRightSidebar)
  const hasDesktopChrome = shouldRenderDesktopWindowChrome({
    platform: platform ?? getRendererAppPlatform(),
    isWebClient: isPairedWebClientWindow()
  })

  const defaultSidebarItems = getDefaultRightSidebarActivityItems({
    t,
    explorerShortcut: '',
    sourceControlShortcut: '',
    checksShortcut: '',
    portsShortcut: ''
  })
  const surfaceTitle =
    defaultSidebarItems.find((item) => item.id === rightSidebarTab)?.title ??
    t('auto.components.right.sidebar.index.8bc2bbc3a0', 'Explorer')

  const handleTogglePin = useCallback(() => {
    if (onTogglePinOverride) {
      onTogglePinOverride()
      return
    }
    if (!useAuxiliaryWorkspaceContextStore.getState().seededFromStartup) {
      return
    }
    toggleAuxiliaryWorkspacePin(slotKey)
  }, [onTogglePinOverride, slotKey])

  const handleRequestRedock = useCallback(() => {
    if (onRequestRedockOverride) {
      onRequestRedockOverride()
      return
    }
    void Promise.resolve(window.api?.windows?.requestRedock?.(slotKey)).catch(() => undefined)
  }, [onRequestRedockOverride, slotKey])

  const showsRightSidebarSurface = surfaceKind === 'right-sidebar'
  const isSidebarSolo = showsRightSidebarSurface && rightSidebarOpen && !hasOpenEditorDeck
  const hideDesktopTopTitlebarSpacer = activityBarPosition === 'top' && hasDesktopChrome

  return (
    <div
      className="app-layout flex !h-full min-h-0 !w-full flex-col overflow-hidden bg-background text-foreground"
      data-slot="auxiliary-workbench-root"
      data-auxiliary-slot={slotKey}
      data-linux-tiling-window-mode={tilingWindowMode || undefined}
    >
      <TooltipProvider>
        {managedAuthBlocked ? (
          <ManagedSignInGate />
        ) : (
          <ConfirmationDialogProvider>
            <AddToChatPointMenuHost />
            <LinkRoutingPreferenceDialogProvider>
              <div
                className="app-shell-frame flex min-h-0 flex-1 flex-col overflow-hidden"
                data-shell-card=""
              >
                <AuxiliaryTitlebarStrip
                  className="-mr-(--shell-card-inset) !w-auto"
                  surfaceTitle={surfaceTitle}
                  workspaceName={activeWorkspace?.displayName ?? null}
                  branchName={activeWorkspace?.branch || null}
                  environmentLabel={environmentLabel}
                  binding={binding}
                  bindingReady={bindingReady}
                  sidebarOpen={showsRightSidebarSurface ? rightSidebarOpen : undefined}
                  onToggleSidebar={showsRightSidebarSurface ? toggleRightSidebar : undefined}
                  platform={platform}
                  trailingControls={trailingControls}
                  onTogglePin={handleTogglePin}
                  onRequestRedock={handleRequestRedock}
                />

                <div
                  className="relative flex min-h-0 flex-1 flex-row overflow-hidden"
                  style={SUB_HEADER_CHROME_RESET_STYLE}
                >
                  {hasOpenEditorDeck ? (
                    <div
                      className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden [&_div[data-terminal-focus-release-surface='true']]:[-webkit-app-region:no-drag]"
                      data-workspace-shell-content=""
                      data-shell-card-inset-left=""
                      data-shell-card-right-connected={
                        showsRightSidebarSurface && rightSidebarOpen ? '' : undefined
                      }
                      data-testid="auxiliary-editor-deck"
                    >
                      <Suspense fallback={null}>
                        <LazyEditorAutosaveController />
                      </Suspense>

                      <RecoverableRenderErrorBoundary
                        boundaryId="auxiliary.editor-deck"
                        surface="workspace-shell"
                        resetKey={activeWorktreeId ?? 'none'}
                        title={t('auto.App.5a9519aef0', 'The workspace workbench hit an error.')}
                        description={t(
                          'auto.App.98d4ea2823',
                          'Terminal, browser, or editor rendering failed in this workspace. Retry to remount it.'
                        )}
                      >
                        <Suspense fallback={null}>
                          {activeWorktreeId && activeLayout && activeTabCount > 0 ? (
                            <LazyTabGroupSplitLayout
                              layout={activeLayout}
                              worktreeId={activeWorktreeId}
                              focusedGroupId={focusedGroupId}
                              isWorktreeActive
                              editorOnly
                            />
                          ) : (
                            <LazyEditorPanel isVisible isCmdSaveOwner />
                          )}
                        </Suspense>
                      </RecoverableRenderErrorBoundary>
                    </div>
                  ) : !rightSidebarOpen && showsRightSidebarSurface ? (
                    <div
                      className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center"
                      data-workspace-shell-content=""
                      data-shell-card-inset-left=""
                      data-testid="auxiliary-collapsed-recovery"
                    >
                      <p className="max-w-[280px] text-xs text-muted-foreground">
                        {t(
                          'multiWindow.recovery.sidebarHiddenDescription',
                          'Sidebar is hidden and no files are open in this window.'
                        )}
                      </p>
                      <div className="flex items-center gap-2">
                        <Button
                          type="button"
                          variant="default"
                          size="sm"
                          onClick={() => setRightSidebarOpen(true)}
                        >
                          {t('multiWindow.titlebar.showSidebar', 'Show sidebar')}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={handleRequestRedock}
                        >
                          {t(
                            'multiWindow.titlebar.dockBackToMainWindow',
                            'Dock back to main window'
                          )}
                        </Button>
                      </div>
                    </div>
                  ) : null}

                  {showsRightSidebarSurface ? (
                    <div
                      data-testid="auxiliary-surface-slot"
                      data-auxiliary-sidebar-solo={isSidebarSolo ? '' : undefined}
                      className={cn(
                        'flex min-h-0 shrink-0 flex-row [&_.right-sidebar-header-drag]:[-webkit-app-region:no-drag]',
                        rightSidebarOpen &&
                          '[&_[data-right-sidebar-open]]:border-t [&_[data-right-sidebar-open]]:border-sidebar-border',
                        hideDesktopTopTitlebarSpacer && '[&_.right-sidebar-header-drag]:hidden',
                        isSidebarSolo &&
                          '-mr-(--shell-card-inset) min-w-0 flex-1 [&_[data-right-sidebar-open]]:!mr-0 [&_[data-right-sidebar-open]]:!w-full [&_[data-right-sidebar-open]>:first-child]:!border-l-0 [&_[data-right-sidebar-open]>.panel-drag-handle]:hidden'
                      )}
                    >
                      <RecoverableRenderErrorBoundary
                        boundaryId="auxiliary.right-sidebar"
                        surface="right-sidebar"
                        resetKey={
                          rightSidebarTab === 'explorer'
                            ? `${rightSidebarTab}:${rightSidebarExplorerView}`
                            : rightSidebarTab
                        }
                        title={t('auto.App.ed6b168d00', 'The right sidebar hit an error.')}
                        description={t(
                          'auto.App.8d1e160ed1',
                          'Retry the sidebar or switch tabs to reload this surface.'
                        )}
                      >
                        <RightSidebar />
                      </RecoverableRenderErrorBoundary>
                    </div>
                  ) : null}
                </div>
              </div>
            </LinkRoutingPreferenceDialogProvider>
          </ConfirmationDialogProvider>
        )}

        {mountToasterPortal
          ? createPortal(
              <Toaster closeButton toastOptions={{ className: 'font-sans text-sm' }} />,
              document.body
            )
          : null}
      </TooltipProvider>

      {!managedAuthBlocked ? <PinnedTabCloseDialog /> : null}

      {managedAuthBlocked && trailingControls ? (
        <div className="fixed top-0 right-0 z-50 flex h-(--app-header-height) items-center [-webkit-app-region:no-drag]">
          {trailingControls}
        </div>
      ) : !skipRuntimeServices && !trailingControls && hasCustomTitleBar ? (
        <WindowControls closeOnly={tilingWindowMode} />
      ) : null}
    </div>
  )
}
