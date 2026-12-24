import { parseExecutionHostId } from '../../../shared/execution-host/execution-host'
import { workspaceIdentityOf } from '../../../shared/window-ownership/window-claims'
import { ownerOfGroup } from '../../../shared/window-ownership/window-group-claims'
import type {
  ExplicitOpenFileOrigin,
  ExplicitOpenFileResource
} from '../../../shared/window-ownership/window-open-file'
import { resolveWindowShare } from '../../../shared/window-ownership/window-placement'
import type { WindowRequest } from '../../../shared/window-ownership/window-request'
import { FLOATING_TERMINAL_WORKTREE_ID } from '../../../shared/workspace/identity/floating-workspace-id'
import type { SplitWorkspaceLayoutDeps } from './runtime-split-workspace-layout'
import type { GroupTransferContext } from './window-group-commit'
import { groupOfTab, ownershipLevelsOf } from './window-group-ownership'
import { readDisplay } from './window-request-placement'

const REMOTE_EXPLICIT_OPEN_LOOKUP_TIMEOUT_MS = 5_000

export type CatalogWorkspaceRow = ReturnType<
  GroupTransferContext['ports']['catalog']['findWorkspaceRow']
>
export type ReusablePairedTargetRow = () =>
  | { readonly ok: true; readonly row: CatalogWorkspaceRow }
  | { readonly ok: false; readonly reason: 'stale_layout' }
export type PairedTargetLookupOutcome =
  | { readonly kind: 'use_catalog' }
  | {
      readonly kind: 'resolved'
      readonly row: CatalogWorkspaceRow
      readonly reuseRow: ReusablePairedTargetRow
    }
  | {
      readonly kind: 'refused'
      readonly reason: 'cancelled' | 'timeout' | 'stale_layout' | 'unauthorized_resource'
    }

/** Resolve one paired cross-workspace target root on demand when desktop catalog omits pairedServerRows. */
export async function resolvePairedCrossWorkspaceTargetRow(
  deps: SplitWorkspaceLayoutDeps,
  ctx: GroupTransferContext,
  args: {
    readonly source: { readonly windowKey: string; readonly doc: string }
    readonly origin: ExplicitOpenFileOrigin
    readonly display: WindowRequest['display']
    readonly file?: ExplicitOpenFileResource
    readonly budgetMs?: number
    readonly signal?: AbortSignal
  }
): Promise<PairedTargetLookupOutcome> {
  const { state, ports } = ctx
  const { source, origin, display: targetDisplay, file, budgetMs, signal } = args
  if (signal?.aborted) {
    return { kind: 'refused', reason: 'cancelled' }
  }
  const isLive = (key: string) => !state.closingWindows.has(key) && ports.windows.isLive(key)
  if (
    state.frozenForQuit ||
    !isLive(source.windowKey) ||
    ports.windows.getDocumentGeneration?.(source.windowKey) !== source.doc
  ) {
    return { kind: 'use_catalog' }
  }
  const hostId = targetDisplay.hostId
  const parsedHost = parseExecutionHostId(hostId)
  if (
    origin.display.hostId !== hostId ||
    origin.display.workspaceKey === targetDisplay.workspaceKey ||
    parsedHost?.kind !== 'runtime' ||
    !targetDisplay.server ||
    !origin.display.server ||
    targetDisplay.workspaceKey === FLOATING_TERMINAL_WORKTREE_ID
  ) {
    return { kind: 'use_catalog' }
  }
  if (
    file &&
    (file.runtimeEnvironmentId !== parsedHost.environmentId || file.externalSshTargetId)
  ) {
    return { kind: 'use_catalog' }
  }
  const existing = ports.catalog.findWorkspaceRow(hostId, targetDisplay.workspaceKey)
  if (existing.isFloating || (existing.exists && existing.path)) {
    return { kind: 'use_catalog' }
  }
  const targetWs = workspaceIdentityOf(hostId, targetDisplay.workspaceKey)
  const originWs = workspaceIdentityOf(origin.display.hostId, origin.display.workspaceKey)
  if (state.isTransferring(targetWs) || state.isTransferring(originWs)) {
    return { kind: 'use_catalog' }
  }
  const remote = deps.remoteLayouts?.()
  if (!remote?.isPureClientHost(hostId) || typeof remote.lookupWorkspaceRow !== 'function') {
    return { kind: 'use_catalog' }
  }
  const owners = ownershipLevelsOf(state)
  const originRead = readDisplay(deps, origin.display)
  if (!originRead.ok || !originRead.subscribed(source.windowKey)) {
    return { kind: 'use_catalog' }
  }
  const originShare = resolveWindowShare(
    { display: originWs, windowKey: source.windowKey },
    { ...originRead, owners, isLive }
  )
  const sourceGroupId = origin.sourceTabId
    ? groupOfTab(originRead.layout, origin.sourceTabId)
    : undefined
  if (
    !originShare.ok ||
    !origin.sourceTabId ||
    !sourceGroupId ||
    ownerOfGroup(owners, originWs, sourceGroupId) !== source.windowKey
  ) {
    return { kind: 'use_catalog' }
  }
  const session = remote.activeSessionOf?.(targetWs)
  const expectedIdentity = `${targetDisplay.server.pairingRevision}:${targetDisplay.server.runtimeId}`
  if (
    !session ||
    session !== remote.activeSessionOf?.(originWs) ||
    session.environmentId !== parsedHost.environmentId ||
    session.cache.status !== 'live' ||
    session.statusIdentity !== expectedIdentity ||
    session.cache.epoch !== targetDisplay.server.epoch
  ) {
    return { kind: 'refused', reason: 'stale_layout' }
  }
  if (budgetMs !== undefined && budgetMs <= 0) {
    return { kind: 'refused', reason: 'timeout' }
  }
  const fence = {
    session,
    environmentId: session.environmentId,
    statusIdentity: session.statusIdentity,
    streamGeneration: session.streamGeneration,
    epoch: session.cache.epoch
  }
  const matchesFence = (): boolean => {
    const currentRemote = deps.remoteLayouts?.()
    const currentSession = currentRemote?.activeSessionOf?.(targetWs)
    return Boolean(
      currentRemote?.isPureClientHost(hostId) &&
      currentSession === fence.session &&
      currentSession.environmentId === fence.environmentId &&
      currentSession.statusIdentity === fence.statusIdentity &&
      currentSession.streamGeneration === fence.streamGeneration &&
      currentSession.cache.status === 'live' &&
      currentSession.cache.epoch === fence.epoch
    )
  }
  const timeoutMs = Math.max(
    1,
    Math.min(
      budgetMs ?? REMOTE_EXPLICIT_OPEN_LOOKUP_TIMEOUT_MS,
      REMOTE_EXPLICIT_OPEN_LOOKUP_TIMEOUT_MS
    )
  )
  const lookup = await remote.lookupWorkspaceRow({
    environmentId: fence.environmentId,
    workspaceKey: targetDisplay.workspaceKey,
    pairingRevision: targetDisplay.server.pairingRevision,
    runtimeId: targetDisplay.server.runtimeId,
    timeoutMs,
    signal
  })
  if (signal?.aborted || lookup.status === 'cancelled') {
    return { kind: 'refused', reason: 'cancelled' }
  }
  if (lookup.status === 'unsupported') {
    return { kind: 'use_catalog' }
  }
  if (lookup.status === 'timeout') {
    return { kind: 'refused', reason: 'timeout' }
  }
  if (lookup.status === 'stale' || lookup.status === 'unavailable') {
    return { kind: 'refused', reason: 'stale_layout' }
  }
  if (lookup.status !== 'found' || lookup.row.workspaceKey !== targetDisplay.workspaceKey) {
    return { kind: 'refused', reason: 'unauthorized_resource' }
  }
  if (!matchesFence() || !lookup.row.path || lookup.row.path.includes('\0')) {
    return { kind: 'refused', reason: 'stale_layout' }
  }
  const row: CatalogWorkspaceRow = {
    exists: true,
    isArchived: lookup.row.isArchived,
    path: lookup.row.path,
    ...(lookup.row.instanceId ? { instanceId: lookup.row.instanceId } : {}),
    ...(lookup.row.isFolder ? { isFolder: true } : {})
  }
  return {
    kind: 'resolved',
    row,
    reuseRow: () => (matchesFence() ? { ok: true, row } : { ok: false, reason: 'stale_layout' })
  }
}
