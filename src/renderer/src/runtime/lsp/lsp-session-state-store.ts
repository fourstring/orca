import type {
  LspServerPushEvent,
  LspSessionStatusSnapshot
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import { hostRouteKey } from './lsp-open-document-registry'

export type LspDiagnosticsPushEvent = Extract<LspServerPushEvent, { type: 'diagnostics' }>
export type LspSessionStatusPushEvent = Extract<LspServerPushEvent, { type: 'sessionStatus' }>
export type LspProgressPushEvent = Extract<LspServerPushEvent, { type: 'progress' }>
export type LspCapabilitiesChangedPushEvent = Extract<
  LspServerPushEvent,
  { type: 'capabilitiesChanged' }
>
export type LspRefreshPushEvent = Extract<LspServerPushEvent, { type: 'refresh' }>
export type LspLogMessagePushEvent = Extract<LspServerPushEvent, { type: 'logMessage' }>

export type LspSessionScopeFilter = {
  route?: HostRoute
  executionHostId?: string
  projectRoot?: string
  filePath?: string
  languageId?: string
  serverId?: string
}

const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:(?:[/\\]|$)/
const WSL_UNC_PREFIX = /^(?:\\\\|\/\/)(?:wsl\.localhost|wsl\$)[/\\]([^/\\]+)(.*)$/i

function normalizeComparablePath(targetPath: string): string {
  const wsl = WSL_UNC_PREFIX.exec(targetPath)
  if (wsl) {
    const distro = wsl[1].toLowerCase()
    const rawTail = (wsl[2] || '/').replace(/\\/g, '/').replace(/\/+$/, '')
    const tail = /^\/mnt\/[a-zA-Z](?:\/|$)/.test(rawTail) ? rawTail.toLowerCase() : rawTail
    return `//wsl/${distro}${tail === '/' ? '' : tail}`
  }
  const slashed = targetPath.replace(/\\/g, '/')
  if (WINDOWS_DRIVE_PREFIX.test(slashed) || slashed.startsWith('//')) {
    const trimmed = slashed.length > 3 ? slashed.replace(/\/+$/, '') : slashed
    return trimmed.toLowerCase()
  }
  return slashed.length > 1 ? slashed.replace(/\/+$/, '') : slashed
}

function isFileInsideRoot(filePath: string, projectRoot: string): boolean {
  const fileKey = normalizeComparablePath(filePath)
  const rootKey = normalizeComparablePath(projectRoot)
  if (fileKey === rootKey) {
    return true
  }
  const prefix = rootKey.endsWith('/') ? rootKey : `${rootKey}/`
  return fileKey.startsWith(prefix)
}

function buildScopeCacheKey(scope?: LspSessionScopeFilter): string {
  if (!scope) {
    return '*'
  }
  return JSON.stringify([
    scope.route ? hostRouteKey(scope.route) : '',
    scope.executionHostId ?? '',
    scope.projectRoot ? normalizeComparablePath(scope.projectRoot) : '',
    scope.filePath ? normalizeComparablePath(scope.filePath) : '',
    scope.languageId ?? '',
    scope.serverId ?? ''
  ])
}

function matchesScope(
  session: LspSessionStatusSnapshot,
  scope: LspSessionScopeFilter | undefined
): boolean {
  if (!scope) {
    return true
  }
  if (scope.executionHostId && session.executionHostId !== scope.executionHostId) {
    return false
  }
  if (scope.serverId && session.serverId !== scope.serverId) {
    return false
  }
  if (scope.languageId && !session.languageIds.includes(scope.languageId)) {
    return false
  }
  if (
    scope.projectRoot &&
    normalizeComparablePath(session.projectRoot) !== normalizeComparablePath(scope.projectRoot)
  ) {
    return false
  }
  if (scope.filePath && !isFileInsideRoot(scope.filePath, session.projectRoot)) {
    return false
  }
  return true
}

export class LspSessionStateStore {
  private readonly sessionsByHost = new Map<string, Map<string, LspSessionStatusSnapshot>>()
  private readonly listeners = new Set<() => void>()
  // Cleared on every mutation so useSyncExternalStore receives referentially stable snapshots.
  private readonly scopeSnapshotCache = new Map<string, readonly LspSessionStatusSnapshot[]>()

  upsertSessions(hostKey: string, sessions: readonly LspSessionStatusSnapshot[]): void {
    if (sessions.length === 0) {
      return
    }
    let hostMap = this.sessionsByHost.get(hostKey)
    if (!hostMap) {
      hostMap = new Map()
      this.sessionsByHost.set(hostKey, hostMap)
    }
    for (const session of sessions) {
      if (session.state === 'stopped') {
        hostMap.delete(session.sessionKey)
      } else {
        hostMap.set(session.sessionKey, session)
      }
    }
    this.notifyChanged()
  }

  applyPushEvent(hostKey: string, event: LspServerPushEvent): void {
    if (event.type === 'sessionStatus') {
      this.upsertSessions(hostKey, [event.session])
      return
    }
    const hostMap = this.sessionsByHost.get(hostKey)
    const existing = hostMap?.get(event.sessionKey)
    if (!existing || !hostMap) {
      return
    }
    if (event.type === 'progress') {
      hostMap.set(event.sessionKey, {
        ...existing,
        progress: event.progress.kind === 'end' ? null : event.progress
      })
      this.notifyChanged()
      return
    }
    if (event.type === 'capabilitiesChanged') {
      hostMap.set(event.sessionKey, {
        ...existing,
        dynamicCapabilities: event.dynamicCapabilities
      })
      this.notifyChanged()
    }
  }

  clearHost(hostKey: string): void {
    if (!this.sessionsByHost.delete(hostKey)) {
      return
    }
    this.notifyChanged()
  }

  clear(): void {
    if (this.sessionsByHost.size === 0) {
      return
    }
    this.sessionsByHost.clear()
    this.notifyChanged()
  }

  subscribeSessions(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSessionsForScope(scope?: LspSessionScopeFilter): readonly LspSessionStatusSnapshot[] {
    const cacheKey = buildScopeCacheKey(scope)
    const cached = this.scopeSnapshotCache.get(cacheKey)
    if (cached) {
      return cached
    }
    const matched: LspSessionStatusSnapshot[] = []
    if (scope?.route) {
      const hostMap = this.sessionsByHost.get(hostRouteKey(scope.route))
      if (hostMap) {
        for (const session of hostMap.values()) {
          if (matchesScope(session, scope)) {
            matched.push(session)
          }
        }
      }
    } else {
      for (const hostMap of this.sessionsByHost.values()) {
        for (const session of hostMap.values()) {
          if (matchesScope(session, scope)) {
            matched.push(session)
          }
        }
      }
    }
    matched.sort((left, right) => left.sessionKey.localeCompare(right.sessionKey))
    const frozen = Object.freeze(matched)
    this.scopeSnapshotCache.set(cacheKey, frozen)
    return frozen
  }

  private notifyChanged(): void {
    this.scopeSnapshotCache.clear()
    for (const listener of Array.from(this.listeners)) {
      listener()
    }
  }
}
