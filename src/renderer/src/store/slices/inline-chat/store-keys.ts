import {
  LOCAL_EXECUTION_HOST_ID,
  canonicalExecutionHostId,
  type ExecutionHostId
} from '../../../../../shared/execution-host/execution-host'
import { validateInlineChatRelativePath } from '../../../../../shared/inline-chat/inline-chat-path-validation'
import type { InlineChatViewTarget } from '../../../../../shared/inline-chat/inline-chat-types'
import type { GitStagingArea } from '../../../../../shared/git/status/git-status-types'

export type InlineChatSelectionProof = {
  contentDigest?: Promise<string | null>
  dirtyBufferHasHiddenBom?: boolean
  viewStateId: string | null
  baselineKey?: string | null
  pairingRevision?: number
}

export type InlineChatSectionOwner = {
  key: string
  area?: GitStagingArea
  generation: symbol
  liveRevision?: symbol
  modelGeneration: number
  indexOid?: string | null
  fileRepoHeadSha?: string
  path?: string
  viewStateId: string
}

export function sameSectionOwner(left?: InlineChatSectionOwner, right?: InlineChatSectionOwner) {
  return (
    left === right ||
    (left?.key === right?.key &&
      left?.area === right?.area &&
      left?.path === right?.path &&
      left?.indexOid === right?.indexOid &&
      left?.fileRepoHeadSha === right?.fileRepoHeadSha &&
      left?.generation === right?.generation &&
      left?.modelGeneration === right?.modelGeneration &&
      left?.viewStateId === right?.viewStateId)
  )
}
import { getRuntimeTargetForFileOwner } from '@/lib/files/access/file-owner-runtime-target'
import { resolveOwner } from '@/lib/workspace/ownership/resolve-owner'
import type { WorktreeOperationRouteState } from '@/lib/workspace/ownership/worktree-operation-route'
import {
  normalizeInlineChatWorktreeSelector,
  resolveInlineChatCanonicalHostId
} from '@/runtime/inline-chat/inline-chat-rpc-target'

export type InlineChatFileResolutionKeyInput = {
  hostId?: ExecutionHostId | null
  worktree: string
  filePath: string
  viewTarget: InlineChatViewTarget
  workingTreeOldPath?: string
  includeNonAncestorUnanchored?: boolean
}

function hostKeyPart(hostId?: ExecutionHostId | null): string {
  if (hostId === undefined || hostId === null) {
    return LOCAL_EXECUTION_HOST_ID
  }
  return resolveInlineChatCanonicalHostId(hostId) ?? canonicalExecutionHostId(hostId) ?? hostId
}

export function normalizeInlineChatFileKeyPath(filePath: string): string {
  return filePath.replaceAll('\\', '/')
}

export function serializeInlineChatViewTargetKey(viewTarget: InlineChatViewTarget): string {
  switch (viewTarget.kind) {
    case 'commit':
      return `commit:${viewTarget.commitSha}`
    case 'index':
      return `index:${viewTarget.headSha ?? 'unborn'}`
    case 'working-tree':
      return `working-tree:${viewTarget.headSha ?? 'unborn'}`
    case 'folder':
      return 'folder'
  }
}

export function buildInlineChatFileResolutionKey(input: InlineChatFileResolutionKeyInput): string {
  const hostId = hostKeyPart(input.hostId)
  const worktree = normalizeInlineChatWorktreeSelector(input.worktree)
  const filePath = normalizeInlineChatFileKeyPath(input.filePath)
  const viewKey = serializeInlineChatViewTargetKey(input.viewTarget)
  const oldPath = input.workingTreeOldPath
    ? normalizeInlineChatFileKeyPath(input.workingTreeOldPath)
    : ''
  const includeOther = input.includeNonAncestorUnanchored === true ? '1' : '0'
  return `${hostId}\0${worktree}\0${filePath}\0${viewKey}\0${oldPath}\0${includeOther}`
}

export type InlineChatFileResolutionBaseInput = Omit<
  InlineChatFileResolutionKeyInput,
  'workingTreeOldPath' | 'includeNonAncestorUnanchored'
>

export type ParsedInlineChatFileResolutionKeyOptions = {
  readonly workingTreeOldPath?: string
  readonly includeNonAncestorUnanchored: boolean
}

export function parseInlineChatFileResolutionKeyOptions(
  base: InlineChatFileResolutionBaseInput,
  resolutionKey: string | null | undefined
): ParsedInlineChatFileResolutionKeyOptions | null {
  if (!resolutionKey || resolutionKey.length < 2) {
    return null
  }
  const tailFlag = resolutionKey.at(-1)
  if (resolutionKey.at(-2) !== '\0' || (tailFlag !== '0' && tailFlag !== '1')) {
    return null
  }
  const canonicalBase: InlineChatFileResolutionBaseInput = {
    hostId: base.hostId,
    worktree: base.worktree,
    filePath: base.filePath,
    viewTarget: base.viewTarget
  }
  const prefix = buildInlineChatFileResolutionKey(canonicalBase).slice(0, -2)
  if (!resolutionKey.startsWith(prefix) || resolutionKey.length < prefix.length + 2) {
    return null
  }
  const rawOldPath = resolutionKey.slice(prefix.length, -2)
  let workingTreeOldPath: string | undefined
  if (rawOldPath.length > 0) {
    const validated = validateInlineChatRelativePath(rawOldPath)
    if (!validated.ok || validated.path === normalizeInlineChatFileKeyPath(base.filePath)) {
      return null
    }
    workingTreeOldPath = validated.path
  }
  const includeNonAncestorUnanchored = tailFlag === '1'
  const rebuilt = buildInlineChatFileResolutionKey({
    ...canonicalBase,
    workingTreeOldPath,
    includeNonAncestorUnanchored
  })
  if (rebuilt !== resolutionKey) {
    return null
  }
  return {
    ...(workingTreeOldPath ? { workingTreeOldPath } : {}),
    includeNonAncestorUnanchored
  }
}

export function resolveFloatingWindowResolutionTarget(
  base: InlineChatFileResolutionBaseInput,
  resolutionKey: string | null | undefined,
  savedRequest:
    | Pick<InlineChatFileResolutionKeyInput, 'workingTreeOldPath' | 'includeNonAncestorUnanchored'>
    | undefined
): {
  readonly key: string
  readonly workingTreeOldPath: string | undefined
  readonly includeNonAncestorUnanchored: boolean
} {
  const defaultKey = buildInlineChatFileResolutionKey(base)
  const saved =
    savedRequest && buildInlineChatFileResolutionKey({ ...savedRequest, ...base }) === resolutionKey
      ? savedRequest
      : null
  const resolvedOptions = saved ?? parseInlineChatFileResolutionKeyOptions(base, resolutionKey)
  return {
    key: resolvedOptions ? (resolutionKey ?? defaultKey) : defaultKey,
    workingTreeOldPath: resolvedOptions?.workingTreeOldPath,
    includeNonAncestorUnanchored: resolvedOptions?.includeNonAncestorUnanchored ?? false
  }
}

export function buildInlineChatRepoSubscriptionKey(
  hostId: ExecutionHostId | null | undefined,
  repoCommonDirKey: string
): string {
  return `${hostKeyPart(hostId)}\0${repoCommonDirKey}`
}

/** Resolve the canonical execution host id for an open file/worktree, or null when unroutable or unresolved. */
export function resolveInlineChatHostIdForFileOwner(
  state: WorktreeOperationRouteState,
  worktreeId: string | null | undefined,
  runtimeEnvironmentId?: string | null
): ExecutionHostId | null {
  const target = getRuntimeTargetForFileOwner(state, worktreeId, runtimeEnvironmentId)
  if (!target) {
    return null
  }
  const canonicalHostId = resolveInlineChatCanonicalHostId(target)
  if (!canonicalHostId) {
    return null
  }
  if (worktreeId) {
    const owner = resolveOwner(
      state,
      target.kind === 'environment'
        ? { workspaceId: worktreeId, hostId: canonicalHostId }
        : { workspaceId: worktreeId }
    )
    if (owner.kind === 'ambiguous') {
      return null
    }
    if (owner.kind === 'resolved' && owner.owner.at !== LOCAL_EXECUTION_HOST_ID) {
      return null
    }
  }
  return canonicalHostId
}

export const DEFAULT_INLINE_CHAT_FLOATING_WIDTH = 420
export const DEFAULT_INLINE_CHAT_FLOATING_HEIGHT = 460
export const MIN_INLINE_CHAT_FLOATING_WIDTH = 320
export const MIN_INLINE_CHAT_FLOATING_HEIGHT = 280
export const MAX_INLINE_CHAT_VIEWPORT_RATIO = 0.85

const FLOATING_SIZE_STORAGE_KEY = 'orca.inlineChat.floatingGeometry.v1'

export type InlineChatFloatingGeometry = {
  width: number
  height: number
  x: number | null
  y: number | null
}

export type InlineChatFloatingViewport = {
  width: number
  height: number
}

function finiteOrDefault(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback
}

export function clampInlineChatFloatingGeometry(
  geometry: InlineChatFloatingGeometry,
  viewport?: InlineChatFloatingViewport
): InlineChatFloatingGeometry {
  const hasViewportWidth =
    viewport !== undefined && Number.isFinite(viewport.width) && viewport.width > 0
  const hasViewportHeight =
    viewport !== undefined && Number.isFinite(viewport.height) && viewport.height > 0
  const maxWidth = hasViewportWidth
    ? Math.max(
        MIN_INLINE_CHAT_FLOATING_WIDTH,
        Math.floor(viewport.width * MAX_INLINE_CHAT_VIEWPORT_RATIO)
      )
    : Number.POSITIVE_INFINITY
  const maxHeight = hasViewportHeight
    ? Math.max(
        MIN_INLINE_CHAT_FLOATING_HEIGHT,
        Math.floor(viewport.height * MAX_INLINE_CHAT_VIEWPORT_RATIO)
      )
    : Number.POSITIVE_INFINITY
  const rawWidth = finiteOrDefault(geometry.width, DEFAULT_INLINE_CHAT_FLOATING_WIDTH)
  const rawHeight = finiteOrDefault(geometry.height, DEFAULT_INLINE_CHAT_FLOATING_HEIGHT)
  const width = Math.round(Math.min(maxWidth, Math.max(MIN_INLINE_CHAT_FLOATING_WIDTH, rawWidth)))
  const height = Math.round(
    Math.min(maxHeight, Math.max(MIN_INLINE_CHAT_FLOATING_HEIGHT, rawHeight))
  )
  let x: number | null = geometry.x !== null && Number.isFinite(geometry.x) ? geometry.x : null
  let y: number | null = geometry.y !== null && Number.isFinite(geometry.y) ? geometry.y : null
  if (x !== null) {
    const maxX = hasViewportWidth ? Math.max(0, viewport.width - width) : x
    x = Math.round(Math.min(maxX, Math.max(0, x)))
  }
  if (y !== null) {
    const maxY = hasViewportHeight ? Math.max(0, viewport.height - height) : y
    y = Math.round(Math.min(maxY, Math.max(0, y)))
  }
  return { width, height, x, y }
}

export function readInitialInlineChatFloatingGeometry(): InlineChatFloatingGeometry {
  const fallback: InlineChatFloatingGeometry = {
    width: DEFAULT_INLINE_CHAT_FLOATING_WIDTH,
    height: DEFAULT_INLINE_CHAT_FLOATING_HEIGHT,
    x: null,
    y: null
  }
  if (typeof window === 'undefined') {
    return fallback
  }
  try {
    const raw = window.localStorage.getItem(FLOATING_SIZE_STORAGE_KEY)
    if (!raw) {
      return fallback
    }
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) {
      return fallback
    }
    const width =
      'width' in parsed && typeof parsed.width === 'number' && Number.isFinite(parsed.width)
        ? parsed.width
        : fallback.width
    const height =
      'height' in parsed && typeof parsed.height === 'number' && Number.isFinite(parsed.height)
        ? parsed.height
        : fallback.height
    return clampInlineChatFloatingGeometry({ width, height, x: null, y: null })
  } catch {
    return fallback
  }
}

export function persistInlineChatFloatingSize(width: number, height: number): void {
  if (typeof window === 'undefined') {
    return
  }
  try {
    window.localStorage.setItem(FLOATING_SIZE_STORAGE_KEY, JSON.stringify({ width, height }))
  } catch {
    // Storage quota or private context errors must never disrupt window resizing.
  }
}
