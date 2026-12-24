import {
  getEditorActiveViewReadiness,
  observeEditorActiveViewReady,
  subscribeEditorActiveViewReadiness,
  type EditorActiveViewReadiness
} from '@/components/editor/loading/editor-active-view-readiness'
import { applyTargetTabMarkdownViewMode } from '@/components/editor/view-state-handoff/tab-view-mode-actions'
import { lineRevealNeedsSourceView } from '@/components/editor/view-mode/markdown-preview-controls'
import { flashRevealedEditorView } from '@/components/tab-group/editor-reveal/editor-reveal-flash'
import { activateAndRevealWorkspace } from '@/lib/workspace/activation/worktree-activation'
import { useAppStore } from '@/store/index'
import { scheduleEditorLineReveal } from '@/store/slices/editor/focus/editor-focus-reveal'
import type { AppState } from '@/store/types'
import type {
  WindowDelivery,
  WindowReply,
  WindowRequest
} from '../../../../shared/window-ownership/window-request'
import {
  captureWaitSurfaceBaseline,
  evaluatePairedGitWorktreeDiscovery,
  findMatchingView,
  isTargetViewActive,
  isWorkspaceActiveWithView,
  resolveNavigateFailureReason,
  resolvePlacementSelection,
  shouldWaitForPairedGitWorktree,
  subscribeOpenFileState,
  workspaceMatchesHost,
  type MatchedOpenFileView
} from './window-open-file-paired-discovery'

type OpenFileDelivery = WindowDelivery & { request: Extract<WindowRequest, { op: 'openFile' }> }
type OpenFileDisplay = OpenFileDelivery['request']['display']
type WaitResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reply: WindowReply['result'] }

export type WindowOpenFileHandlerDeps = {
  readonly getState: () => AppState
  readonly subscribe: typeof subscribeOpenFileState
  readonly activateWorkspace: (workspaceKey: string, hostId: OpenFileDisplay['hostId']) => void
  readonly scheduleReveal: typeof scheduleEditorLineReveal
  readonly flashTab: (tabId: string) => void
  readonly getViewReadiness: (tabId: string, fileId: string) => EditorActiveViewReadiness | null
  readonly subscribeViewReadiness: (listener: () => void) => () => void
  readonly now: () => number
  readonly nextFrame: (callback: () => void) => () => void
}

const EXPIRED_REPLY = { status: 'unknown', stage: 'expired', reason: 'timeout' } as const
const CANCELLED_REPLY = { status: 'notExecuted', reason: 'cancelled' } as const

function defaultNextFrame(callback: () => void): () => void {
  if (typeof requestAnimationFrame === 'function' && typeof cancelAnimationFrame === 'function') {
    const id = requestAnimationFrame(callback)
    return () => cancelAnimationFrame(id)
  }
  const timer = setTimeout(callback, 0)
  return () => clearTimeout(timer)
}

/** Handle WP4b `openFile` deliveries: answer live active group for `placement` and verify real view for `navigate`. */
export function createWindowOpenFileRequestHandler(
  overrides: Partial<WindowOpenFileHandlerDeps> = {}
): (delivery: OpenFileDelivery) => Promise<WindowReply['result']> {
  const deps: WindowOpenFileHandlerDeps = {
    getState: () => useAppStore.getState(),
    subscribe: subscribeOpenFileState,
    activateWorkspace: (id, executionHostId) =>
      void activateAndRevealWorkspace(id, {
        providesInitialSurface: true,
        fromOwnerRouting: true,
        executionHostId
      }),
    scheduleReveal: scheduleEditorLineReveal,
    flashTab: flashRevealedEditorView,
    getViewReadiness: getEditorActiveViewReadiness,
    subscribeViewReadiness: subscribeEditorActiveViewReadiness,
    now: () => Date.now(),
    nextFrame: defaultNextFrame,
    ...overrides
  }
  let activeNavigationGeneration = 0
  let cancelActiveNavigation: (() => void) | null = null

  const waitUntil = <T>(
    evaluate: (state: AppState) => WaitResult<T> | null,
    expiresAt: number,
    generation: number,
    phase: 'view' | 'discovery' = 'view'
  ): Promise<WaitResult<T>> => {
    const remaining = expiresAt - deps.now()
    if (remaining <= 0) {
      return Promise.resolve({ ok: false, reply: EXPIRED_REPLY })
    }
    return new Promise<WaitResult<T>>((resolve) => {
      let settled = false
      let unsub: (() => void) | null = null
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (value: WaitResult<T>): void => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(timer)
        unsub?.()
        if (cancelActiveNavigation === cancel) {
          cancelActiveNavigation = null
        }
        resolve(value)
      }
      const cancel = (): void => finish({ ok: false, reply: CANCELLED_REPLY })
      cancelActiveNavigation = cancel
      const runStep = (state: AppState, timedOut: boolean): void => {
        const next: WaitResult<T> | null =
          generation !== activeNavigationGeneration
            ? { ok: false, reply: CANCELLED_REPLY }
            : !timedOut && deps.now() >= expiresAt
              ? { ok: false, reply: EXPIRED_REPLY }
              : (evaluate(state) ?? (timedOut ? { ok: false, reply: EXPIRED_REPLY } : null))
        if (next !== null) {
          finish(next)
        }
      }
      unsub = deps.subscribe((state) => runStep(state, false), phase)
      if (settled) {
        unsub()
        return
      }
      runStep(deps.getState(), false)
      if (!settled) {
        timer = setTimeout(() => runStep(deps.getState(), true), remaining)
      }
    })
  }

  return async (delivery): Promise<WindowReply['result']> => {
    const { request, expiresAt } = delivery
    const { display, action } = request
    const workspaceKey = display.workspaceKey
    if (action.kind === 'placement') {
      const placement = resolvePlacementSelection(deps.getState(), display)
      return placement.ok
        ? { status: 'selection', activeGroupId: placement.activeGroupId }
        : { status: 'notExecuted', reason: 'display_mismatch' }
    }

    const generation = ++activeNavigationGeneration
    cancelActiveNavigation?.()
    cancelActiveNavigation = null
    const findView = (state: AppState): WaitResult<MatchedOpenFileView> | null => {
      const matched = findMatchingView(state, workspaceKey, action.view, delivery.groupId)
      return matched ? { ok: true, value: matched } : null
    }
    const viewRes = findView(deps.getState()) ?? (await waitUntil(findView, expiresAt, generation))
    if (!viewRes.ok) {
      return viewRes.reply
    }
    const afterView = deps.getState()
    if (!workspaceMatchesHost(afterView, display)) {
      return { status: 'notExecuted', reason: 'display_mismatch' }
    }
    const wasAlreadyActive = isTargetViewActive(afterView, display, viewRes.value)
    if (shouldWaitForPairedGitWorktree(afterView, display)) {
      const baseline = captureWaitSurfaceBaseline(
        afterView,
        workspaceKey,
        viewRes.value.tab.groupId
      )
      const discoveryRes = await waitUntil<true>(
        (state) => {
          const v = evaluatePairedGitWorktreeDiscovery(
            state,
            display,
            action.view,
            delivery.groupId,
            baseline
          )
          return v.kind === 'wait'
            ? null
            : v.kind === 'ready'
              ? { ok: true, value: true }
              : { ok: false, reply: { status: 'notExecuted', reason: v.reason } }
        },
        expiresAt,
        generation,
        'discovery'
      )
      if (!discoveryRes.ok) {
        return discoveryRes.reply
      }
    }

    if (generation !== activeNavigationGeneration || deps.now() >= expiresAt) {
      return generation !== activeNavigationGeneration ? CANCELLED_REPLY : EXPIRED_REPLY
    }
    const failureReply = (): WindowReply['result'] => ({
      status: 'notExecuted',
      reason: resolveNavigateFailureReason(deps.getState(), display, action.view, delivery.groupId)
    })
    const beforeState = deps.getState()
    const verified = findMatchingView(beforeState, workspaceKey, action.view, delivery.groupId)
    if (!verified || !workspaceMatchesHost(beforeState, display)) {
      return failureReply()
    }
    const { tab, file } = verified
    if (beforeState.activeWorktreeId !== workspaceKey || beforeState.activeView !== 'terminal') {
      deps.activateWorkspace(workspaceKey, display.hostId)
    }
    const afterActivate = deps.getState()
    if (
      generation !== activeNavigationGeneration ||
      !isWorkspaceActiveWithView(afterActivate, display, action.view, delivery.groupId)
    ) {
      return failureReply()
    }
    afterActivate.focusGroup(workspaceKey, tab.groupId)
    afterActivate.activateTab(tab.id, { worktreeId: workspaceKey })
    const stillValid = (): boolean =>
      generation === activeNavigationGeneration &&
      deps.now() < expiresAt &&
      isTargetViewActive(deps.getState(), display, verified)
    if (!stillValid()) {
      return failureReply()
    }
    if (
      action.position &&
      file.mode === 'edit' &&
      lineRevealNeedsSourceView(file.filePath, file.language)
    ) {
      const latest = deps.getState()
      applyTargetTabMarkdownViewMode(latest, file, tab, 'source', latest.setMarkdownViewMode)
    }

    return new Promise<WindowReply['result']>((resolve) => {
      let settled = false
      let scheduledRevealCanApply: (() => boolean) | null = null
      let cancelPending = () => {}
      let unsub: (() => void) | null = null
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (result: WindowReply['result']): void => {
        if (settled) {
          return
        }
        settled = true
        cancelPending()
        clearTimeout(timer)
        unsub?.()
        if (result.status !== 'completed' && scheduledRevealCanApply) {
          const latest = deps.getState()
          if (latest.pendingEditorReveal?.canApply === scheduledRevealCanApply) {
            latest.setPendingEditorReveal?.(null)
          }
        }
        if (cancelActiveNavigation === cancel) {
          cancelActiveNavigation = null
        }
        resolve(result)
      }
      const cancel = (): void => finish(CANCELLED_REPLY)
      cancelActiveNavigation = cancel
      unsub = deps.subscribe(() => {
        if (!stillValid()) {
          finish(failureReply())
        }
      }, 'active')
      if (settled) {
        unsub()
        return
      }
      timer = setTimeout(() => finish(EXPIRED_REPLY), Math.max(1, expiresAt - deps.now()))
      if (!action.position) {
        const stopObserving = observeEditorActiveViewReady({
          tabId: tab.id,
          fileId: file.id,
          getViewReadiness: deps.getViewReadiness,
          subscribeViewReadiness: deps.subscribeViewReadiness,
          nextFrame: deps.nextFrame,
          stillValid,
          onReady: () => {
            if (wasAlreadyActive) {
              deps.flashTab(tab.id)
            }
            finish({ status: 'completed', stage: 'navigated', tabId: tab.id })
          },
          onFailed: () => finish({ status: 'notExecuted', reason: 'window_unavailable' }),
          onCancelled: () => finish(failureReply())
        })
        cancelPending = stopObserving
        if (settled) {
          stopObserving()
        }
        return
      }
      const { line, column } = action.position
      const canApplyReveal = (): boolean => !settled && stillValid()
      scheduledRevealCanApply = canApplyReveal
      deps.scheduleReveal(deps.getState, file.filePath, line, column, file.id, {
        viewStateId: tab.id,
        canApply: canApplyReveal,
        onApplied: () =>
          finish(
            canApplyReveal()
              ? { status: 'completed', stage: 'navigated', tabId: tab.id }
              : CANCELLED_REPLY
          )
      })
    })
  }
}
