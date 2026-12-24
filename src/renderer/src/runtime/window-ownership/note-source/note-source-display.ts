import { isPairedWebClientWindow } from '@/app-shell/chrome/desktop-window-chrome'
import {
  currentWindowKey,
  getWindowOwnershipSnapshot
} from '@/lib/workspace/ownership/window-ownership-client'
import { isExecutionHostAliasForWorktree } from '@/lib/workspace/ownership/worktree-execution-host-alias'
import {
  hasVerifiedLegacyLayout,
  serverLayoutApplyRoute
} from '@/runtime/workspace-layout/server/server-layout-apply-routes'
import {
  diffCommentOwnerKey,
  type DiffCommentOwner
} from '@/store/slices/diff-comments/diff-comment-owner'
import { selectWorktreesByRepo } from '@/store/workspaces/catalog/workspace-record-fields'
import type { AppState } from '@/store/types'
import {
  canonicalExecutionHostId,
  isUnresolvedOwnerHostId,
  toRuntimeExecutionHostId,
  type ExecutionHostId
} from '../../../../../shared/execution-host/execution-host'
import { parseExactHostId } from '../../../../../shared/window-ownership/window-claim-codec'
import {
  MAIN_WINDOW_KEY,
  workspaceIdentityOf,
  type WindowOwnershipSnapshot
} from '../../../../../shared/window-ownership/window-claims'
import { resolveVerifiedNoteOwnerKey } from '../../../../../shared/window-ownership/window-note-reservation'
import type { WindowRequest } from '../../../../../shared/window-ownership/window-request'
import {
  normalizeWorkspaceSessionKeyToWorkspaceId,
  parseWorkspaceKey
} from '../../../../../shared/workspace/identity/workspace-scope'
import { isWorktreeHostIdentity } from '../../../../../shared/worktree/host-qualified-identity'

export type NoteOwnerDisplay = WindowRequest['display']

export type OwnerDisplayResolutionDeps = {
  readonly getServerRoute?: typeof serverLayoutApplyRoute
  readonly isVerifiedLegacyLayout?: typeof hasVerifiedLegacyLayout
}

export type OwnerDisplayResolution =
  | { readonly ok: true; readonly display: NoteOwnerDisplay }
  | {
      readonly ok: false
      readonly reason:
        | 'folder'
        | 'legacy_paired_host'
        | 'paired_route_unavailable'
        | 'invalid_owner'
    }

export type NoteSourceRoutingMode =
  | {
      readonly mode: 'desktop-multi-window'
      readonly ownerKey: string
      readonly display: NoteOwnerDisplay
    }
  | {
      readonly mode: 'single-window'
      readonly reason: 'web' | 'non_desktop' | 'folder' | 'legacy_paired_host'
    }
  | {
      readonly mode: 'desktop-unavailable'
      readonly reason: 'paired_route_unavailable' | 'invalid_owner'
    }

export type NoteSourceRoutingDeps = OwnerDisplayResolutionDeps & {
  readonly isWebClient?: () => boolean
  readonly hasDesktopRequests?: () => boolean
}

function isCleanId(value: unknown, max: number): value is string {
  return (
    typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0')
  )
}

/** Resolve an exact DiffCommentOwner into WindowRequest.display (reusable by target and cleanup modules). */
export function resolveWindowDisplayForDiffCommentOwner(
  owner: DiffCommentOwner,
  deps: OwnerDisplayResolutionDeps = {}
): OwnerDisplayResolution {
  if (owner.kind === 'folder' || parseWorkspaceKey(owner.worktreeId)?.type === 'folder') {
    return { ok: false, reason: 'folder' }
  }
  const workspaceKey = owner.worktreeId
  if (
    !isCleanId(workspaceKey, 8192) ||
    isWorktreeHostIdentity(workspaceKey) ||
    normalizeWorkspaceSessionKeyToWorkspaceId(workspaceKey) !== workspaceKey
  ) {
    return { ok: false, reason: 'invalid_owner' }
  }

  const ownerKey = diffCommentOwnerKey(owner)
  if (owner.authority.endpoint.kind === 'self') {
    const hostId = canonicalExecutionHostId(owner.authority.at)
    if (!hostId || isUnresolvedOwnerHostId(hostId) || parseExactHostId(hostId) === null) {
      return { ok: false, reason: 'invalid_owner' }
    }
    const display: NoteOwnerDisplay = { hostId, workspaceKey }
    return resolveVerifiedNoteOwnerKey(ownerKey, display) !== null
      ? { ok: true, display }
      : { ok: false, reason: 'invalid_owner' }
  }

  const environmentId = owner.authority.endpoint.environmentId
  if (!isCleanId(environmentId, 512)) {
    return { ok: false, reason: 'invalid_owner' }
  }
  const hostId = toRuntimeExecutionHostId(environmentId)
  if (isUnresolvedOwnerHostId(hostId) || parseExactHostId(hostId) === null) {
    return { ok: false, reason: 'invalid_owner' }
  }
  const getServerRoute = deps.getServerRoute ?? serverLayoutApplyRoute
  const editorServer = getServerRoute(environmentId, workspaceKey)?.editorServer
  if (!editorServer) {
    const isLegacy = deps.isVerifiedLegacyLayout ?? hasVerifiedLegacyLayout
    return {
      ok: false,
      reason: isLegacy(environmentId) ? 'legacy_paired_host' : 'paired_route_unavailable'
    }
  }
  if (
    !Number.isInteger(editorServer.pairingRevision) ||
    editorServer.pairingRevision < 0 ||
    !isCleanId(editorServer.runtimeId, 512) ||
    (editorServer.epoch !== undefined && !isCleanId(editorServer.epoch, 512))
  ) {
    return { ok: false, reason: 'paired_route_unavailable' }
  }
  const display: NoteOwnerDisplay = {
    hostId,
    workspaceKey,
    server: {
      pairingRevision: editorServer.pairingRevision,
      runtimeId: editorServer.runtimeId,
      ...(editorServer.epoch !== undefined ? { epoch: editorServer.epoch } : {})
    }
  }
  return resolveVerifiedNoteOwnerKey(ownerKey, display) !== null
    ? { ok: true, display }
    : { ok: false, reason: 'invalid_owner' }
}

function defaultHasDesktopRequests(): boolean {
  return typeof window !== 'undefined' && Boolean(window.api?.ownership?.requests)
}

/** Distinguish genuine single-window modes from live multi-window desktop and temporary disconnect/handover. */
export function resolveNoteSourceRoutingMode(
  owner: DiffCommentOwner,
  deps: NoteSourceRoutingDeps = {}
): NoteSourceRoutingMode {
  const isWeb = deps.isWebClient ?? isPairedWebClientWindow
  if (isWeb()) {
    return { mode: 'single-window', reason: 'web' }
  }
  const hasDesktop = deps.hasDesktopRequests ?? defaultHasDesktopRequests
  if (!hasDesktop()) {
    return { mode: 'single-window', reason: 'non_desktop' }
  }
  const resolved = resolveWindowDisplayForDiffCommentOwner(owner, deps)
  if (resolved.ok) {
    return {
      mode: 'desktop-multi-window',
      ownerKey: diffCommentOwnerKey(owner),
      display: resolved.display
    }
  }
  if (resolved.reason === 'folder' || resolved.reason === 'legacy_paired_host') {
    return { mode: 'single-window', reason: resolved.reason }
  }
  return { mode: 'desktop-unavailable', reason: resolved.reason }
}

export function hasCurrentWindowShareForDisplay(
  display: Pick<NoteOwnerDisplay, 'hostId' | 'workspaceKey'>,
  snapshot: WindowOwnershipSnapshot = getWindowOwnershipSnapshot(),
  windowKey: string = currentWindowKey()
): boolean {
  const identity = workspaceIdentityOf(display.hostId, display.workspaceKey)
  const ownerWindowKey = snapshot.ownerByWorkspace[identity] ?? MAIN_WINDOW_KEY
  if (ownerWindowKey === windowKey) {
    return true
  }
  return (snapshot.splitByWorkspace?.[identity] ?? []).some(
    (entry) => entry.windowKey === windowKey
  )
}

export function sameNoteDisplayWorkspace(
  left: Pick<NoteOwnerDisplay, 'hostId' | 'workspaceKey'>,
  right: Pick<NoteOwnerDisplay, 'hostId' | 'workspaceKey'>
): boolean {
  return left.hostId === right.hostId && left.workspaceKey === right.workspaceKey
}

export function sameNoteDisplay(left: NoteOwnerDisplay, right: NoteOwnerDisplay): boolean {
  return (
    sameNoteDisplayWorkspace(left, right) &&
    left.server?.pairingRevision === right.server?.pairingRevision &&
    left.server?.runtimeId === right.server?.runtimeId &&
    left.server?.epoch === right.server?.epoch
  )
}

/** Keep same-ID twin cards on different hosts from reacting to another host's note target picker. */
export function cardMatchesNoteDisplayHost(
  state: Pick<AppState, 'worktreesByRepo'>,
  worktreeId: string,
  cardExecutionHostId: ExecutionHostId | undefined,
  displayHostId: ExecutionHostId
): boolean {
  if (!cardExecutionHostId || cardExecutionHostId === displayHostId) {
    return true
  }
  for (const list of Object.values(selectWorktreesByRepo(state))) {
    for (const worktree of list) {
      if (
        worktree.id === worktreeId &&
        (worktree.hostId ?? 'local') === cardExecutionHostId &&
        isExecutionHostAliasForWorktree(displayHostId, worktree)
      ) {
        return true
      }
    }
  }
  return false
}
