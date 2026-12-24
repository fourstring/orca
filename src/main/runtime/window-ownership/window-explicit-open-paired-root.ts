import type { BackendWindowHostCoreCall } from '../../../shared/backend/backend-window-host-contract'
import type {
  ExplicitOpenFileCommitCoreArgs,
  ExplicitOpenFileCommitResult,
  ExplicitOpenFileListCoreArgs,
  ExplicitOpenFileListResult,
  ExplicitOpenFileWaitPublishedCoreArgs,
  ExplicitOpenFileWaitPublishedResult,
  ExplicitOpenRefusalReason
} from '../../../shared/window-ownership/window-open-file'
import type {
  WindowRouteQuery,
  WindowRouteResult
} from '../../../shared/window-ownership/window-request-route'
import type {
  RuntimeSplitWorkspaces,
  SplitWorkspaceLayoutDeps
} from './runtime-split-workspace-layout'
import {
  listExplicitOpenFileWindows,
  verifyExplicitOpenAuthorization,
  type ExplicitOpenAuth
} from './window-explicit-file-open'
import type { GroupTransferContext } from './window-group-commit'
import type { WindowOwnershipService } from './window-ownership'
import { resolveWindowRequestPlacement } from './window-request-placement'
import {
  resolvePairedCrossWorkspaceTargetRow,
  type ReusablePairedTargetRow
} from './window-paired-target-lookup'

export { resolvePairedCrossWorkspaceTargetRow }
export type {
  CatalogWorkspaceRow,
  ReusablePairedTargetRow,
  PairedTargetLookupOutcome
} from './window-paired-target-lookup'

export async function verifyCommitWithPairedRoot(
  deps: SplitWorkspaceLayoutDeps,
  ctx: GroupTransferContext,
  args: ExplicitOpenFileCommitCoreArgs,
  startedAt: number,
  signal?: AbortSignal
): Promise<
  | {
      readonly ok: true
      readonly auth: ExplicitOpenAuth
      readonly effectiveArgs: ExplicitOpenFileCommitCoreArgs
      readonly reuseTargetRow?: ReusablePairedTargetRow
    }
  | { readonly ok: false; readonly reason: ExplicitOpenRefusalReason }
> {
  const remaining = () =>
    args.budgetMs !== undefined ? Math.max(0, args.budgetMs - (Date.now() - startedAt)) : undefined
  const lookup = await resolvePairedCrossWorkspaceTargetRow(deps, ctx, {
    source: args.source,
    origin: args.origin,
    display: args.display,
    file: args.file,
    budgetMs: remaining(),
    signal
  })
  if (lookup.kind === 'refused') {
    return { ok: false, reason: lookup.reason }
  }
  const verified = verifyExplicitOpenAuthorization(
    deps,
    ctx,
    args,
    lookup.kind === 'resolved' ? lookup.row : undefined
  )
  if (!verified.ok) {
    return verified
  }
  const afterMs = remaining()
  if (afterMs !== undefined && afterMs <= 0) {
    return { ok: false, reason: 'timeout' }
  }
  return {
    ok: true,
    auth: verified.auth,
    effectiveArgs: afterMs !== undefined ? { ...args, budgetMs: afterMs } : args,
    ...(lookup.kind === 'resolved' ? { reuseTargetRow: lookup.reuseRow } : {})
  }
}

export async function listExplicitOpenFileWindowsAsync(
  deps: SplitWorkspaceLayoutDeps,
  ctx: GroupTransferContext,
  args: ExplicitOpenFileListCoreArgs,
  signal?: AbortSignal
): Promise<ExplicitOpenFileListResult> {
  const lookup = await resolvePairedCrossWorkspaceTargetRow(deps, ctx, { ...args, signal })
  if (lookup.kind === 'refused') {
    return { ok: false, reason: lookup.reason }
  }
  return listExplicitOpenFileWindows(
    deps,
    ctx,
    args,
    lookup.kind === 'resolved' ? lookup.row : undefined
  )
}

export async function resolveWindowRouteAsync(
  deps: SplitWorkspaceLayoutDeps,
  ctx: GroupTransferContext,
  query: WindowRouteQuery,
  signal?: AbortSignal
): Promise<WindowRouteResult> {
  if (
    query.intent.op !== 'openFile' ||
    !query.origin ||
    query.origin.display.workspaceKey === query.display.workspaceKey
  ) {
    return resolveWindowRequestPlacement(deps, ctx, query)
  }
  const lookup = await resolvePairedCrossWorkspaceTargetRow(deps, ctx, {
    source: query.source,
    origin: { display: query.origin.display, sourceTabId: query.origin.sourceTabId },
    display: query.display,
    signal
  })
  if (lookup.kind === 'refused') {
    const reason =
      lookup.reason === 'cancelled'
        ? 'window_unavailable'
        : lookup.reason === 'unauthorized_resource'
          ? 'no_share'
          : 'stale_layout'
    return { ok: false, reason }
  }
  return resolveWindowRequestPlacement(
    deps,
    ctx,
    query,
    lookup.kind === 'resolved' ? lookup.row : undefined
  )
}

async function waitReadySettled(
  own: WindowOwnershipService,
  signal?: AbortSignal
): Promise<boolean> {
  if (signal?.aborted) {
    return false
  }
  await own.ready
  if (signal?.aborted) {
    return false
  }
  await own.waitForOwnershipSettled()
  return !signal?.aborted
}

export async function runWindowRouteCoreCall(
  own: WindowOwnershipService,
  split: RuntimeSplitWorkspaces,
  query: WindowRouteQuery,
  signal?: AbortSignal
): Promise<WindowRouteResult> {
  return (await waitReadySettled(own, signal))
    ? split.resolveWindowRouteAsync(query, signal)
    : { ok: false, reason: 'window_unavailable' }
}

export async function runListExplicitOpenCoreCall(
  own: WindowOwnershipService,
  split: RuntimeSplitWorkspaces,
  args: ExplicitOpenFileListCoreArgs,
  signal?: AbortSignal
): Promise<ExplicitOpenFileListResult> {
  return (await waitReadySettled(own, signal))
    ? split.explicitOpen.listAsync(args, signal)
    : { ok: false, reason: 'cancelled' }
}

export async function runCommitExplicitOpenCoreCall(
  own: WindowOwnershipService,
  split: RuntimeSplitWorkspaces,
  args: ExplicitOpenFileCommitCoreArgs,
  signal?: AbortSignal
): Promise<ExplicitOpenFileCommitResult> {
  return (await waitReadySettled(own, signal))
    ? split.explicitOpen.commit(args, signal)
    : { status: 'notExecuted', reason: 'cancelled' }
}

export async function runWaitExplicitOpenPublishedCoreCall(
  own: WindowOwnershipService,
  split: RuntimeSplitWorkspaces,
  args: ExplicitOpenFileWaitPublishedCoreArgs,
  signal?: AbortSignal
): Promise<ExplicitOpenFileWaitPublishedResult> {
  if (signal?.aborted) {
    return { ok: false, reason: 'cancelled' }
  }
  await own.ready
  return signal?.aborted
    ? { ok: false, reason: 'cancelled' }
    : split.explicitOpen.waitForPublished(args, signal)
}

export async function handleExplicitOpenBackendCall(
  own: WindowOwnershipService,
  split: RuntimeSplitWorkspaces,
  req: BackendWindowHostCoreCall,
  signal: AbortSignal | undefined,
  flushFifo: () => Promise<void>
): Promise<{ readonly handled: true; readonly result: unknown } | { readonly handled: false }> {
  if (req.call === 'windowRoute') {
    return { handled: true, result: await runWindowRouteCoreCall(own, split, req.args, signal) }
  }
  if (req.call === 'listExplicitOpenWindows') {
    return {
      handled: true,
      result: await runListExplicitOpenCoreCall(own, split, req.args, signal)
    }
  }
  if (req.call === 'commitExplicitOpenFile') {
    const result = await runCommitExplicitOpenCoreCall(own, split, req.args, signal)
    await flushFifo()
    return { handled: true, result }
  }
  if (req.call === 'waitExplicitOpenTargetPublished') {
    return {
      handled: true,
      result: await runWaitExplicitOpenPublishedCoreCall(own, split, req.args, signal)
    }
  }
  return { handled: false }
}
