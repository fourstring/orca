import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from 'react'
import { AlertCircle, AlertTriangle, ShieldAlert } from 'lucide-react'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import { keepFocusPressProps } from '@/lib/overlay-interaction/focus-keeping-press'
import { recomputeOn } from '@/lib/recompute-on'
import { getLspRuntimeClient, type LspRuntimeClient } from '@/runtime/lsp/lsp-runtime-client'
import { isLspPathInsideOrEqual } from '@/runtime/lsp/lsp-session-state-store'
import { useAppStore } from '@/store/index'
import { useAppStoreFields } from '@/store/use-app-store-keys'
import type { LspSessionStatusSnapshot } from '../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { STATUS_BAR_CONTEXT_MENU_EXEMPT_PROPS } from '../../status-bar/composition/status-bar-context-menu-policy'
import { EditorLspStatusPopoverContent } from './EditorLspStatusPopoverContent'
import {
  buildLspTargetFromPrimitives,
  buildRestartSessionScope,
  filterLspSessionsForTarget,
  selectActiveLspEditorTarget,
  type ActiveLspEditorTarget,
  type ActiveLspEditorTargetState
} from './lsp-active-editor-target'
import { isFloatingWorkspaceEditorFocused } from './lsp-editor-surface-eligibility'
import {
  getAggregateLspSummary,
  runLspRestartWithPending,
  type LspEffectiveLifecycleState
} from './lsp-status-presentation'

const EMPTY_SESSIONS: readonly LspSessionStatusSnapshot[] = []
const BULK_PENDING_KEY = '__bulk__'
const PENDING_FEEDBACK_DELAY_MS = 200

function getEmptySessions(): readonly LspSessionStatusSnapshot[] {
  return EMPTY_SESSIONS
}

function StatusTriggerIcon({
  state,
  hasRestrictedWorkspace
}: {
  state: LspEffectiveLifecycleState
  hasRestrictedWorkspace: boolean
}): React.JSX.Element {
  return state === 'starting' || state === 'indexing' ? (
    <LoadingSpinner className="size-3 shrink-0" />
  ) : state === 'error' ? (
    <AlertCircle className="size-3 shrink-0 text-destructive" aria-hidden="true" />
  ) : state === 'degraded' ? (
    <AlertTriangle className="size-3 shrink-0 text-status-warning-text" aria-hidden="true" />
  ) : hasRestrictedWorkspace ? (
    <ShieldAlert className="size-3 shrink-0 text-status-warning-text" aria-hidden="true" />
  ) : (
    <span className="size-1.5 shrink-0 rounded-full bg-status-success" aria-hidden="true" />
  )
}

export type LspStatusClient = Pick<
  LspRuntimeClient,
  'getSessionsForScope' | 'subscribeSessions' | 'restartSession'
> &
  Partial<Pick<LspRuntimeClient, 'getTrackedOpenDocuments'>>

export function EditorLspStatusIndicator({
  client,
  floatingTerminalOpen = false
}: {
  client?: LspStatusClient
  floatingTerminalOpen?: boolean
} = {}): React.JSX.Element | null {
  const runtimeClient = client ?? getLspRuntimeClient()
  const [pinnedFloatingFocus, setPinnedFloatingFocus] = useState(false)
  const forceFloatingFocus = floatingTerminalOpen && pinnedFloatingFocus
  const selectTarget = useCallback(
    (state: ActiveLspEditorTargetState) =>
      selectActiveLspEditorTarget(state, floatingTerminalOpen, forceFloatingFocus),
    [floatingTerminalOpen, forceFloatingFocus]
  )
  const targetPrimitives = useAppStoreFields(
    [
      'activeTabType',
      'activeFileId',
      'openFiles',
      'activeWorktreeId',
      'activeWorkspaceExecutionHostId',
      'repos',
      'worktreesByRepo',
      'detectedWorktreesByRepo',
      'folderWorkspaces',
      'projectGroups',
      'floatingWorkspacePath',
      'runtimeEnvironments',
      'restoredRuntimeHostIdByWorkspaceSessionKey',
      'runtimeEnvironmentCatalogHydrated',
      'removedRuntimeEnvironmentIds',
      'unifiedTabsByWorktree',
      'groupsByWorktree',
      'activeGroupIdByWorktree',
      'activeFileIdByWorktree',
      'keybindingSnapshot',
      'markdownViewMode',
      'editorViewMode',
      'editorDrafts',
      'settings'
    ],
    selectTarget
  )
  const resolveCurrentTarget = useCallback(() => {
    if (!targetPrimitives) {
      return null
    }
    let openDocLanguageId: string | undefined
    if (targetPrimitives.needsOpenDocLanguageLookup && runtimeClient.getTrackedOpenDocuments) {
      const prelim = buildLspTargetFromPrimitives(targetPrimitives)
      const tracked = runtimeClient
        .getTrackedOpenDocuments(prelim.route)
        .find(
          (doc) =>
            !doc.isShadowDocument &&
            isLspPathInsideOrEqual(doc.filePath, prelim.filePath) &&
            isLspPathInsideOrEqual(prelim.filePath, doc.filePath)
        )
      openDocLanguageId = tracked?.languageId
    }
    return buildLspTargetFromPrimitives(targetPrimitives, openDocLanguageId)
  }, [runtimeClient, targetPrimitives])
  const getSessionsSnapshot = useCallback(() => {
    const currentTarget = resolveCurrentTarget()
    return currentTarget ? runtimeClient.getSessionsForScope(currentTarget.scope) : EMPTY_SESSIONS
  }, [resolveCurrentTarget, runtimeClient])
  const rawSessions = useSyncExternalStore(
    runtimeClient.subscribeSessions,
    getSessionsSnapshot,
    getEmptySessions
  )
  const target = useMemo(
    () => recomputeOn([rawSessions], resolveCurrentTarget),
    [resolveCurrentTarget, rawSessions]
  )
  const sessions = useMemo(
    () => filterLspSessionsForTarget(rawSessions, target),
    [rawSessions, target]
  )

  if (!target || sessions.length === 0) {
    return null
  }

  return (
    <VisibleLspStatusPopover
      key={target.worktreeId}
      target={target}
      sessions={sessions}
      runtimeClient={runtimeClient}
      floatingTerminalOpen={floatingTerminalOpen}
      onPinnedFloatingFocusChange={setPinnedFloatingFocus}
    />
  )
}

function VisibleLspStatusPopover({
  target,
  sessions,
  runtimeClient,
  floatingTerminalOpen,
  onPinnedFloatingFocusChange
}: {
  target: ActiveLspEditorTarget
  sessions: readonly LspSessionStatusSnapshot[]
  runtimeClient: LspStatusClient
  floatingTerminalOpen: boolean
  onPinnedFloatingFocusChange: (pinned: boolean) => void
}): React.JSX.Element {
  const t = useTranslate()
  const [popoverOpen, setPopoverOpen] = useState(false)
  const [restartingKeys, setRestartingKeys] = useState<ReadonlySet<string>>(() => new Set())
  const [visiblePendingKeys, setVisiblePendingKeys] = useState<ReadonlySet<string>>(() => new Set())
  const [restartError, setRestartError] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const pendingTimersRef = useRef<Map<string, number>>(new Map())

  useEffect(() => {
    mountedRef.current = true
    const timers = pendingTimersRef.current
    return () => {
      mountedRef.current = false
      for (const timer of timers.values()) {
        window.clearTimeout(timer)
      }
      timers.clear()
      onPinnedFloatingFocusChange(false)
    }
  }, [onPinnedFloatingFocusChange])

  const beginPendingKey = useCallback((key: string) => {
    setRestartingKeys((prev) => {
      const next = new Set(prev)
      next.add(key)
      return next
    })
    const existingTimer = pendingTimersRef.current.get(key)
    if (existingTimer !== undefined) {
      window.clearTimeout(existingTimer)
    }
    const timer = window.setTimeout(() => {
      pendingTimersRef.current.delete(key)
      if (!mountedRef.current) {
        return
      }
      setVisiblePendingKeys((prev) => {
        const next = new Set(prev)
        next.add(key)
        return next
      })
    }, PENDING_FEEDBACK_DELAY_MS)
    pendingTimersRef.current.set(key, timer)
  }, [])

  const endPendingKey = useCallback((key: string) => {
    const timer = pendingTimersRef.current.get(key)
    if (timer !== undefined) {
      window.clearTimeout(timer)
      pendingTimersRef.current.delete(key)
    }
    if (!mountedRef.current) {
      return
    }
    setRestartingKeys((prev) => {
      if (!prev.has(key)) {
        return prev
      }
      const next = new Set(prev)
      next.delete(key)
      return next
    })
    setVisiblePendingKeys((prev) => {
      if (!prev.has(key)) {
        return prev
      }
      const next = new Set(prev)
      next.delete(key)
      return next
    })
  }, [])

  const restartFailureFallback = t(
    'editor.lspStatus.restartFailed',
    'Failed to restart language server'
  )

  const handleRestartSession = useCallback(
    async (session: LspSessionStatusSnapshot) => {
      if (restartingKeys.has(session.sessionKey)) {
        return
      }
      setRestartError(null)
      beginPendingKey(session.sessionKey)
      await runLspRestartWithPending({
        run: async () => {
          await runtimeClient.restartSession(target.route, {
            ...buildRestartSessionScope(target.worktreeId, session.projectRoot),
            sessionKey: session.sessionKey,
            serverId: session.serverId
          })
        },
        restartFailureFallback,
        isMounted: () => mountedRef.current,
        onError: setRestartError,
        onFinally: () => endPendingKey(session.sessionKey)
      })
    },
    [beginPendingKey, endPendingKey, restartFailureFallback, restartingKeys, runtimeClient, target]
  )

  const handleRestartAll = useCallback(async () => {
    if (sessions.length === 0 || restartingKeys.has(BULK_PENDING_KEY)) {
      return
    }
    setRestartError(null)
    beginPendingKey(BULK_PENDING_KEY)
    await runLspRestartWithPending({
      run: async () => {
        const results = await Promise.allSettled(
          sessions.map((session) =>
            runtimeClient.restartSession(target.route, {
              ...buildRestartSessionScope(target.worktreeId, session.projectRoot),
              sessionKey: session.sessionKey,
              serverId: session.serverId
            })
          )
        )
        const rejected = results.find(
          (result): result is PromiseRejectedResult => result.status === 'rejected'
        )
        if (rejected) {
          throw rejected.reason
        }
      },
      restartFailureFallback,
      isMounted: () => mountedRef.current,
      onError: setRestartError,
      onFinally: () => endPendingKey(BULK_PENDING_KEY)
    })
  }, [
    beginPendingKey,
    endPendingKey,
    restartFailureFallback,
    restartingKeys,
    runtimeClient,
    sessions,
    target
  ])

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      setPopoverOpen(nextOpen)
      onPinnedFloatingFocusChange(
        nextOpen &&
          floatingTerminalOpen &&
          isFloatingWorkspaceEditorFocused(useAppStore.getState(), floatingTerminalOpen)
      )
      if (!nextOpen) {
        setRestartError(null)
      }
    },
    [floatingTerminalOpen, onPinnedFloatingFocusChange]
  )

  const summary = getAggregateLspSummary(sessions, t)
  const isBulkRestartDisabled =
    restartingKeys.has(BULK_PENDING_KEY) ||
    sessions.some((session) => restartingKeys.has(session.sessionKey))
  const isBulkRestartPendingVisible =
    visiblePendingKeys.has(BULK_PENDING_KEY) ||
    sessions.some((session) => visiblePendingKeys.has(session.sessionKey))

  return (
    <Popover open={popoverOpen} onOpenChange={handleOpenChange}>
      <Tooltip open={popoverOpen ? false : undefined}>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <button
              type="button"
              data-lsp-status-trigger=""
              data-lsp-state={summary.overallState}
              {...keepFocusPressProps}
              {...STATUS_BAR_CONTEXT_MENU_EXEMPT_PROPS}
              className={cn(
                'inline-flex min-w-0 cursor-pointer items-center gap-1.5 rounded px-1 py-0.5 text-muted-foreground transition-colors hover:bg-accent/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                summary.overallState === 'error' && 'text-destructive hover:text-destructive',
                summary.overallState === 'degraded' &&
                  'text-status-warning-text hover:text-status-warning-text'
              )}
              aria-label={summary.ariaLabel}
            >
              <StatusTriggerIcon
                state={summary.overallState}
                hasRestrictedWorkspace={summary.hasRestrictedWorkspace}
              />
              <span
                className={cn(
                  'max-w-64 truncate text-2xs font-medium',
                  summary.progressPercentage !== null && 'tabular-nums'
                )}
              >
                {summary.triggerText}
              </span>
              {summary.overallState === 'ready' && summary.hasRestrictedWorkspace ? (
                <span className="shrink-0 text-2xs font-medium text-status-warning-text">
                  {t('editor.lspStatus.restrictedSuffix', '· Restricted')}
                </span>
              ) : null}
            </button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={6} className="max-w-80">
          <div className="flex flex-col gap-0.5">
            <span className="font-medium">{summary.tooltipHeading}</span>
            {summary.tooltipDetail ? (
              <span className="text-muted-foreground">{summary.tooltipDetail}</span>
            ) : null}
          </div>
        </TooltipContent>
      </Tooltip>

      <PopoverContent
        side="top"
        align="end"
        sideOffset={8}
        data-keeps-focus=""
        {...STATUS_BAR_CONTEXT_MENU_EXEMPT_PROPS}
        className="w-[23rem] max-w-[calc(100vw-2rem)]"
        onOpenAutoFocus={(event) => event.preventDefault()}
      >
        <EditorLspStatusPopoverContent
          sessions={sessions}
          restartingKeys={restartingKeys}
          visiblePendingKeys={visiblePendingKeys}
          isBulkRestartDisabled={isBulkRestartDisabled}
          isBulkRestartPendingVisible={isBulkRestartPendingVisible}
          restartError={restartError}
          onRestartSession={(session) => void handleRestartSession(session)}
          onRestartAll={() => void handleRestartAll()}
        />
      </PopoverContent>
    </Popover>
  )
}
