import type { BackendWindowHostCoreCall } from '../../../shared/backend/backend-window-host-contract'
import {
  explicitOpenFileCommitResultSchema,
  explicitOpenFileListResultSchema,
  explicitOpenFileWaitPublishedResultSchema,
  type ExplicitOpenFileResult,
  type ExplicitOpenRefusalReason
} from '../../../shared/window-ownership/window-open-file'
import { windowRouteResultSchema } from '../../../shared/window-ownership/window-request-route'
import type { DesktopWindowOwnershipCore } from './desktop-window-ownership-core'
import type { RequestDocument } from './window-request-broker'

export type ExplicitOpenClickSession = {
  readonly opSignal: AbortSignal
  readonly remaining: () => number
  readonly isStillCurrent: () => boolean
  readonly preCommitAbort: () => ExplicitOpenFileResult
  readonly postCommitOutcome: (
    mutatedLayout: boolean,
    fallbackRefusal: ExplicitOpenRefusalReason
  ) => ExplicitOpenFileResult
  readonly dispose: () => void
}

/** Track per-source-document click superseding and shared total deadline across explicit-open phases. */
export function createExplicitOpenClickTracker() {
  let nextClickSeq = 1
  const latestClickBySource = new WeakMap<
    RequestDocument,
    { readonly seq: number; readonly controller: AbortController }
  >()
  return (
    source: RequestDocument,
    budgetMs: number,
    backend: AbortSignal | undefined
  ): ExplicitOpenClickSession => {
    const clickSeq = nextClickSeq++
    latestClickBySource.get(source)?.controller.abort()
    const clickController = new AbortController()
    latestClickBySource.set(source, { seq: clickSeq, controller: clickController })
    const deadline = Date.now() + budgetMs
    const remaining = (): number => Math.max(0, deadline - Date.now())
    const deadlineController = new AbortController()
    const deadlineTimer = setTimeout(() => deadlineController.abort(), budgetMs)
    deadlineTimer.unref?.()
    const opSignal = AbortSignal.any([
      source.lifetime,
      clickController.signal,
      deadlineController.signal,
      ...(backend ? [backend] : [])
    ])
    const isSuperseded = (): boolean =>
      clickController.signal.aborted || latestClickBySource.get(source)?.seq !== clickSeq
    const isStillCurrent = (): boolean =>
      !opSignal.aborted &&
      latestClickBySource.get(source)?.seq === clickSeq &&
      source.isCurrent() &&
      remaining() > 0
    return {
      opSignal,
      remaining,
      isStillCurrent,
      preCommitAbort: () => ({
        status: 'notExecuted',
        reason: isSuperseded() ? 'cancelled' : remaining() <= 0 ? 'timeout' : 'window_unavailable'
      }),
      postCommitOutcome: (mutatedLayout, fallbackRefusal) => {
        if (mutatedLayout) {
          return {
            status: 'unknown',
            stage: 'dispatched',
            reason: isSuperseded() ? 'cancelled' : remaining() <= 0 ? 'timeout' : 'unconfirmed'
          }
        }
        return {
          status: 'notExecuted',
          reason: isSuperseded() ? 'cancelled' : remaining() <= 0 ? 'timeout' : fallbackRefusal
        }
      },
      dispose: () => clearTimeout(deadlineTimer)
    }
  }
}

export function createBackendExplicitOpenBridge(
  invoke: (call: BackendWindowHostCoreCall, signal?: AbortSignal) => Promise<unknown>,
  getRouteSignal: () => AbortSignal,
  isUnavailable: () => boolean
): Pick<
  DesktopWindowOwnershipCore,
  | 'resolveWindowRoute'
  | 'listExplicitOpenWindows'
  | 'commitExplicitOpenFile'
  | 'waitExplicitOpenTargetPublished'
> {
  return {
    resolveWindowRoute: async (args, signal) => {
      const current = getRouteSignal()
      if (isUnavailable() || current.aborted || signal.aborted) {
        return { ok: false, reason: 'window_unavailable' }
      }
      const raw = await invoke({ call: 'windowRoute', args }, signal)
      const result = windowRouteResultSchema.safeParse(raw)
      return !result.success || isUnavailable() || current.aborted || signal.aborted
        ? { ok: false, reason: 'stale_layout' }
        : result.data
    },
    listExplicitOpenWindows: async (args, signal) => {
      const current = getRouteSignal()
      if (isUnavailable() || current.aborted || signal.aborted) {
        return { ok: false, reason: 'window_unavailable' }
      }
      const raw = await invoke({ call: 'listExplicitOpenWindows', args }, signal)
      const result = explicitOpenFileListResultSchema.safeParse(raw)
      return !result.success || isUnavailable() || current.aborted || signal.aborted
        ? { ok: false, reason: 'stale_layout' }
        : result.data
    },
    commitExplicitOpenFile: async (args, signal) => {
      const current = getRouteSignal()
      if (isUnavailable() || current.aborted || signal.aborted) {
        return { status: 'notExecuted', reason: 'window_unavailable' }
      }
      try {
        const raw = await invoke({ call: 'commitExplicitOpenFile', args }, signal)
        const result = explicitOpenFileCommitResultSchema.safeParse(raw)
        return result.success
          ? result.data
          : { status: 'unknown', stage: 'commit', reason: 'unconfirmed' }
      } catch {
        return { status: 'unknown', stage: 'commit', reason: 'lost' }
      }
    },
    waitExplicitOpenTargetPublished: async (args, signal) => {
      const current = getRouteSignal()
      if (isUnavailable() || current.aborted || signal.aborted) {
        return { ok: false, reason: signal.aborted ? 'cancelled' : 'window_unavailable' }
      }
      try {
        const raw = await invoke({ call: 'waitExplicitOpenTargetPublished', args }, signal)
        const result = explicitOpenFileWaitPublishedResultSchema.safeParse(raw)
        if (!result.success) {
          return { ok: false, reason: 'stale_layout' }
        }
        if (isUnavailable() || current.aborted || signal.aborted) {
          return { ok: false, reason: signal.aborted ? 'cancelled' : 'stale_layout' }
        }
        return result.data
      } catch {
        return { ok: false, reason: signal.aborted ? 'cancelled' : 'window_unavailable' }
      }
    }
  }
}
