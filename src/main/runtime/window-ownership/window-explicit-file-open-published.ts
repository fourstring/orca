import { workspaceIdentityOf } from '../../../shared/window-ownership/window-claims'
import type {
  ExplicitOpenFileWaitPublishedCoreArgs,
  ExplicitOpenFileWaitPublishedResult
} from '../../../shared/window-ownership/window-open-file'
import type { SplitWorkspaceLayoutDeps } from './runtime-split-workspace-layout'
import type { GroupTransferContext } from './window-group-commit'

type CheckOutcome =
  | { readonly done: false }
  | { readonly done: true; readonly result: ExplicitOpenFileWaitPublishedResult }

/** Race a boolean wait against an optional AbortSignal, always cleaning up its abort listener. */
export async function waitWithAbortSignal(
  wait: () => Promise<boolean>,
  signal?: AbortSignal
): Promise<boolean> {
  if (signal?.aborted) {
    return false
  }
  if (!signal) {
    return wait()
  }
  const aborted = Promise.withResolvers<boolean>()
  const onAbort = (): void => aborted.resolve(false)
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    const ok = await Promise.race([wait(), aborted.promise])
    return !signal.aborted && ok
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/** Wait after commit/unlock for the paired session to publish the workspace to `windowKey`. */
export function waitExplicitOpenTargetPublished(
  deps: SplitWorkspaceLayoutDeps,
  ctx: GroupTransferContext,
  args: ExplicitOpenFileWaitPublishedCoreArgs,
  signal?: AbortSignal
): Promise<ExplicitOpenFileWaitPublishedResult> {
  const { display, windowKey, expectedDoc, timeoutMs } = args
  const ws = workspaceIdentityOf(display.hostId, display.workspaceKey)
  const check = (): CheckOutcome => {
    if (signal?.aborted) {
      return { done: true, result: { ok: false, reason: 'cancelled' } }
    }
    if (
      ctx.state.frozenForQuit ||
      ctx.state.closingWindows.has(windowKey) ||
      !ctx.ports.windows.isLive(windowKey) ||
      ctx.ports.windows.getDocumentGeneration?.(windowKey) !== expectedDoc
    ) {
      return { done: true, result: { ok: false, reason: 'window_unavailable' } }
    }
    if (!display.hostId.startsWith('runtime:')) {
      return { done: true, result: { ok: true } }
    }
    const remote = deps.remoteLayouts?.()
    if (!display.server || !remote?.isPureClientHost(display.hostId)) {
      return { done: true, result: { ok: false, reason: 'unsupported' } }
    }
    const session = remote.activeSessionOf?.(ws)
    if (
      !session ||
      session.cache.status === 'refused' ||
      session.cache.status === 'closed' ||
      session.statusIdentity !== `${display.server.pairingRevision}:${display.server.runtimeId}` ||
      session.cache.epoch !== display.server.epoch
    ) {
      return { done: true, result: { ok: false, reason: 'stale_layout' } }
    }
    if (
      session.cache.status === 'live' &&
      !ctx.state.isTransferring(ws) &&
      session.fanout.hasWorkspace(windowKey, display.workspaceKey)
    ) {
      return { done: true, result: { ok: true } }
    }
    return { done: false }
  }
  const immediate = check()
  if (immediate.done) {
    return Promise.resolve(immediate.result)
  }
  const session = deps.remoteLayouts?.()?.activeSessionOf?.(ws)
  if (!session?.fanout.onWorkspaceVisibilityChanged) {
    return Promise.resolve({ ok: false, reason: 'window_unavailable' })
  }
  return new Promise<ExplicitOpenFileWaitPublishedResult>((resolve) => {
    let settled = false
    let unsub = () => {}
    const finish = (result: ExplicitOpenFileWaitPublishedResult): void => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      unsub()
      signal?.removeEventListener('abort', onAbort)
      resolve(result)
    }
    const recheck = (): void => {
      const outcome = check()
      if (outcome.done) {
        finish(outcome.result)
      }
    }
    const onAbort = (): void => finish({ ok: false, reason: 'cancelled' })
    const timer = setTimeout(
      () => {
        const finalOutcome = check()
        finish(finalOutcome.done ? finalOutcome.result : { ok: false, reason: 'timeout' })
      },
      Math.max(1, timeoutMs)
    )
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
    unsub = session.fanout.onWorkspaceVisibilityChanged!(recheck)
    recheck()
  })
}
