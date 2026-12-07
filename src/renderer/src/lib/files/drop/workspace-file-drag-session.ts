import { createNonSecureContextUuid } from '../../../../../shared/identifiers/non-secure-context-uuid'
import type {
  OrcaWindowsBridgeApi,
  WorkspaceDragTokenRecord
} from '../../../../../shared/multi-window/window-bus-protocol'

export const WORKSPACE_FILE_PATH_MIME = 'text/x-orca-file-path'
export const WORKSPACE_FILE_PATHS_MIME = 'text/x-orca-file-paths'
export const WORKSPACE_FILE_DRAG_TOKEN_MIME = 'application/x-orca-workspace-file-drag-token'
export const WORKSPACE_FILE_DRAG_TOKEN_TTL_MS = 30_000

const PREFETCH_MIN_REMAINING_TTL_MS = 5_000

type WindowsDragBridge = Pick<
  OrcaWindowsBridgeApi,
  'issueDragToken' | 'revokeDragToken' | 'onDragTokensSynced'
>

// Per-drag in-memory token plus main-brokered cross-window token cache prevents untrusted webviews
// or external browsers from forging internal workspace-file MIME payloads across drag clipboards.
let activeWorkspaceFileDragToken: string | null = null
let activeWorkspaceFileDragTokenExpiresAt = 0
let activeBrokerDragToken: string | null = null
let prefetchedBrokerDragToken: WorkspaceDragTokenRecord | null = null
let prefetchGeneration = 0
const syncedBrokerDragTokens = new Map<string, WorkspaceDragTokenRecord>()

let dragLifecycleCleanupRegistered = false
let subscribedWindowsApi: WindowsDragBridge | null = null
let unsubscribeDragTokensSynced: (() => void) | null = null

function getWindowsDragBridge(): WindowsDragBridge | null {
  const api = typeof window !== 'undefined' ? window.api?.windows : undefined
  return api &&
    typeof api.issueDragToken === 'function' &&
    typeof api.revokeDragToken === 'function' &&
    typeof api.onDragTokensSynced === 'function'
    ? api
    : null
}

function clearWorkspaceFileDragToken(expected?: string): void {
  if (expected === undefined || activeWorkspaceFileDragToken === expected) {
    activeWorkspaceFileDragToken = null
    activeWorkspaceFileDragTokenExpiresAt = 0
  }
}

function pruneExpiredTokens(now: number = Date.now()): void {
  if (activeWorkspaceFileDragToken !== null && activeWorkspaceFileDragTokenExpiresAt <= now) {
    if (activeBrokerDragToken === activeWorkspaceFileDragToken) {
      activeBrokerDragToken = null
    }
    activeWorkspaceFileDragToken = null
    activeWorkspaceFileDragTokenExpiresAt = 0
  }
  for (const [token, record] of Array.from(syncedBrokerDragTokens.entries())) {
    if (record.expiresAt <= now) {
      syncedBrokerDragTokens.delete(token)
    }
  }
  if (prefetchedBrokerDragToken !== null && prefetchedBrokerDragToken.expiresAt <= now) {
    prefetchedBrokerDragToken = null
  }
}

function replaceSyncedTokens(tokens: readonly WorkspaceDragTokenRecord[]): void {
  const now = Date.now()
  syncedBrokerDragTokens.clear()
  for (const record of tokens) {
    if (
      typeof record.token === 'string' &&
      record.token.length > 0 &&
      typeof record.expiresAt === 'number' &&
      record.expiresAt > now
    ) {
      syncedBrokerDragTokens.set(record.token, record)
    }
  }
  // Reconcile source-window active/prefetched broker tokens so revoked or expired tokens never
  // linger when a virtualized source row unmounts before dragend fires.
  if (activeBrokerDragToken !== null && !syncedBrokerDragTokens.has(activeBrokerDragToken)) {
    clearWorkspaceFileDragToken(activeBrokerDragToken)
    activeBrokerDragToken = null
  }
  if (
    prefetchedBrokerDragToken !== null &&
    !syncedBrokerDragTokens.has(prefetchedBrokerDragToken.token)
  ) {
    prefetchedBrokerDragToken = null
  }
}

function revokeBrokerDragToken(token: string | null): void {
  if (token === null || token.length === 0) {
    return
  }
  if (activeBrokerDragToken === token) {
    activeBrokerDragToken = null
  }
  if (prefetchedBrokerDragToken?.token === token) {
    prefetchedBrokerDragToken = null
  }
  syncedBrokerDragTokens.delete(token)
  const bridge = getWindowsDragBridge()
  if (bridge) {
    void bridge.revokeDragToken(token).catch(() => undefined)
  }
}

function discardPrefetchedBrokerToken(): void {
  prefetchGeneration += 1
  if (prefetchedBrokerDragToken !== null) {
    const staleToken = prefetchedBrokerDragToken.token
    prefetchedBrokerDragToken = null
    revokeBrokerDragToken(staleToken)
  }
}

function isDraggableTarget(target: EventTarget | null): boolean {
  if (typeof Element !== 'undefined' && target instanceof Element) {
    return target.closest('[draggable="true"]') !== null
  }
  if (typeof Node !== 'undefined' && target instanceof Node) {
    return target.parentElement?.closest('[draggable="true"]') !== null
  }
  return (
    target !== null &&
    typeof target === 'object' &&
    'closest' in target &&
    typeof target.closest === 'function' &&
    target.closest('[draggable="true"]') !== null
  )
}

function prefetchBrokerDragToken(): void {
  const bridge = getWindowsDragBridge()
  if (!bridge) {
    return
  }
  const now = Date.now()
  if (
    prefetchedBrokerDragToken !== null &&
    prefetchedBrokerDragToken.expiresAt - now > PREFETCH_MIN_REMAINING_TTL_MS
  ) {
    return
  }
  discardPrefetchedBrokerToken()
  const generation = prefetchGeneration
  void bridge
    .issueDragToken()
    .then((record) => {
      if (!record || typeof record.token !== 'string' || record.token.length === 0) {
        return
      }
      if (generation !== prefetchGeneration || record.expiresAt <= Date.now()) {
        revokeBrokerDragToken(record.token)
        return
      }
      prefetchedBrokerDragToken = record
      syncedBrokerDragTokens.set(record.token, record)
    })
    .catch(() => undefined)
}

function ensureCrossWindowDragTokenBridgeRegistered(): void {
  const bridge = getWindowsDragBridge()
  if (!bridge || subscribedWindowsApi === bridge) {
    return
  }
  unsubscribeDragTokensSynced?.()
  subscribedWindowsApi = bridge
  unsubscribeDragTokensSynced = bridge.onDragTokensSynced((tokens) => {
    replaceSyncedTokens(tokens)
  })
}

function ensureDragLifecycleCleanupRegistered(): void {
  if (dragLifecycleCleanupRegistered || typeof window === 'undefined') {
    return
  }
  dragLifecycleCleanupRegistered = true
  // Pre-arm a main-brokered token on pointerdown so synchronous dragstart can stamp it immediately.
  window.addEventListener(
    'pointerdown',
    (event) => {
      if (isDraggableTarget(event.target)) {
        ensureCrossWindowDragTokenBridgeRegistered()
        prefetchBrokerDragToken()
      }
    },
    true
  )
  window.addEventListener('pointerup', discardPrefetchedBrokerToken, true)
  window.addEventListener(
    'dragend',
    () => {
      const brokerToken = activeBrokerDragToken
      clearWorkspaceFileDragToken()
      revokeBrokerDragToken(brokerToken)
      discardPrefetchedBrokerToken()
    },
    true
  )
  // Capture phase ensures handlers calling stopPropagation() cannot suppress post-drop cleanup.
  window.addEventListener(
    'drop',
    (event) => {
      const localToken = activeWorkspaceFileDragToken
      const droppedToken = event.dataTransfer?.getData(WORKSPACE_FILE_DRAG_TOKEN_MIME) || null
      const brokerTokenToRevoke =
        activeBrokerDragToken ??
        (droppedToken !== null && syncedBrokerDragTokens.has(droppedToken) ? droppedToken : null)
      if (localToken !== null || brokerTokenToRevoke !== null) {
        setTimeout(() => {
          if (localToken !== null) {
            clearWorkspaceFileDragToken(localToken)
          }
          revokeBrokerDragToken(brokerTokenToRevoke)
        }, 0)
      }
    },
    true
  )
}

if (typeof window !== 'undefined') {
  ensureDragLifecycleCleanupRegistered()
  ensureCrossWindowDragTokenBridgeRegistered()
}

export function issueWorkspaceFileDragToken(): string {
  ensureDragLifecycleCleanupRegistered()
  ensureCrossWindowDragTokenBridgeRegistered()
  const now = Date.now()
  pruneExpiredTokens(now)
  if (activeBrokerDragToken !== null) {
    revokeBrokerDragToken(activeBrokerDragToken)
  }
  prefetchGeneration += 1
  if (prefetchedBrokerDragToken !== null) {
    const prefetched = prefetchedBrokerDragToken
    prefetchedBrokerDragToken = null
    if (prefetched.expiresAt > now) {
      activeWorkspaceFileDragToken = prefetched.token
      activeWorkspaceFileDragTokenExpiresAt = prefetched.expiresAt
      activeBrokerDragToken = prefetched.token
      syncedBrokerDragTokens.set(prefetched.token, prefetched)
      return prefetched.token
    }
    revokeBrokerDragToken(prefetched.token)
  }
  const token = createNonSecureContextUuid()
  activeWorkspaceFileDragToken = token
  activeWorkspaceFileDragTokenExpiresAt = now + WORKSPACE_FILE_DRAG_TOKEN_TTL_MS
  activeBrokerDragToken = null
  return token
}

export function getOrIssueWorkspaceFileDragToken(): string {
  pruneExpiredTokens()
  return activeWorkspaceFileDragToken ?? issueWorkspaceFileDragToken()
}

export function hasActiveWorkspaceFileDragToken(): boolean {
  ensureDragLifecycleCleanupRegistered()
  ensureCrossWindowDragTokenBridgeRegistered()
  pruneExpiredTokens()
  return activeWorkspaceFileDragToken !== null || syncedBrokerDragTokens.size > 0
}

export function matchesActiveWorkspaceFileDragToken(token: unknown): boolean {
  ensureDragLifecycleCleanupRegistered()
  ensureCrossWindowDragTokenBridgeRegistered()
  const now = Date.now()
  pruneExpiredTokens(now)
  if (typeof token !== 'string' || token.length === 0) {
    return false
  }
  if (activeWorkspaceFileDragToken !== null && token === activeWorkspaceFileDragToken) {
    return true
  }
  const synced = syncedBrokerDragTokens.get(token)
  return synced !== undefined && synced.expiresAt > now
}

export function hasValidWorkspaceFileDragToken(
  dataTransfer: Pick<DataTransfer, 'getData'>
): boolean {
  return matchesActiveWorkspaceFileDragToken(dataTransfer.getData(WORKSPACE_FILE_DRAG_TOKEN_MIME))
}

export function encodeWorkspaceFilePaths(paths: readonly string[]): string {
  return paths.length === 1 ? paths[0] : JSON.stringify(paths)
}

/** Write internal workspace file paths and stamp a fresh per-drag session token. */
export function writeWorkspaceFileDragPaths(
  dataTransfer: Pick<DataTransfer, 'setData'>,
  paths: readonly string[],
  leadPath: string = paths[0]
): void {
  if (paths.length === 0) {
    return
  }
  const token = issueWorkspaceFileDragToken()
  dataTransfer.setData(WORKSPACE_FILE_DRAG_TOKEN_MIME, token)
  dataTransfer.setData(WORKSPACE_FILE_PATH_MIME, leadPath)
  if (paths.length > 1) {
    dataTransfer.setData(WORKSPACE_FILE_PATHS_MIME, encodeWorkspaceFilePaths(paths))
  }
}

export function clearActiveWorkspaceFileDragForTest(): void {
  activeWorkspaceFileDragToken = null
  activeWorkspaceFileDragTokenExpiresAt = 0
  activeBrokerDragToken = null
  prefetchedBrokerDragToken = null
  prefetchGeneration += 1
  syncedBrokerDragTokens.clear()
  unsubscribeDragTokensSynced?.()
  unsubscribeDragTokensSynced = null
  subscribedWindowsApi = null
  dragLifecycleCleanupRegistered = false
}
