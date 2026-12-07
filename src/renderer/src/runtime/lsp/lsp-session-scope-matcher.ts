import {
  canonicalExecutionHostId,
  LOCAL_EXECUTION_HOST_ID
} from '../../../../shared/execution-host/execution-host'
import {
  authorityKey,
  parseHostAuthorityKey
} from '../../../../shared/execution-host/host-authority'
import type { LspSessionStatusSnapshot } from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import { hostRouteKey } from './lsp-open-document-registry'

export type LspSessionScopeFilter = {
  route?: HostRoute
  executionHostId?: string
  projectRoot?: string
  filePath?: string
  skipProjectRootContainment?: boolean
  languageId?: string
  serverId?: string
}

const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:(?:[/\\]|$)/
const WSL_UNC_PREFIX = /^(?:\\\\|\/\/)(?:wsl\.localhost|wsl\$)[/\\]([^/\\]+)(.*)$/i

export function normalizeComparableLspPath(targetPath: string): string {
  const normalizedTarget = targetPath.normalize('NFC')
  const wsl = WSL_UNC_PREFIX.exec(normalizedTarget)
  if (wsl) {
    const distro = wsl[1].toLowerCase()
    const rawTail = (wsl[2] || '/').replace(/\\/g, '/').replace(/\/+$/, '')
    const tail = /^\/mnt\/[a-zA-Z](?:\/|$)/.test(rawTail) ? rawTail.toLowerCase() : rawTail
    return `//wsl/${distro}${tail === '/' ? '' : tail}`
  }
  const slashed = normalizedTarget.replace(/\\/g, '/')
  if (WINDOWS_DRIVE_PREFIX.test(slashed) || slashed.startsWith('//')) {
    const trimmed = slashed.length > 3 ? slashed.replace(/\/+$/, '') : slashed
    return trimmed.toLowerCase()
  }
  return slashed.length > 1 ? slashed.replace(/\/+$/, '') : slashed
}

export function isLspPathInsideOrEqual(filePath: string, projectRoot: string): boolean {
  const fileKey = normalizeComparableLspPath(filePath)
  const rootKey = normalizeComparableLspPath(projectRoot)
  if (fileKey === rootKey) {
    return true
  }
  const prefix = rootKey.endsWith('/') ? rootKey : `${rootKey}/`
  return fileKey.startsWith(prefix)
}

function canonicalHostKey(hostId: string): string {
  const trimmed = hostId.trim()
  const parsedAuthority = parseHostAuthorityKey(trimmed)
  if (parsedAuthority) {
    return authorityKey(parsedAuthority)
  }
  if (trimmed.startsWith('nested:')) {
    const slashIdx = trimmed.indexOf('/', 'nested:'.length)
    if (slashIdx > 'nested:'.length) {
      const envHost = canonicalExecutionHostId(
        `runtime:${trimmed.slice('nested:'.length, slashIdx)}`
      )
      const sshHost = canonicalExecutionHostId(`ssh:${trimmed.slice(slashIdx + 1)}`)
      if (envHost && sshHost) {
        return `nested:${envHost.slice('runtime:'.length)}/${sshHost.slice('ssh:'.length)}`
      }
    }
  }
  return canonicalExecutionHostId(trimmed) ?? trimmed
}

export function sessionMatchesLspLanguageId(
  sessionLanguageIds: readonly string[],
  targetLanguageId: string
): boolean {
  const normalizedTarget = targetLanguageId.trim().toLowerCase()
  if (!normalizedTarget) {
    return false
  }
  return sessionLanguageIds.some((candidate) => {
    const lower = candidate.trim().toLowerCase()
    return lower === normalizedTarget || lower === '*'
  })
}

export function sessionMatchesLspFileExtension(
  sessionFileExtensions: readonly string[] | undefined,
  filePath: string | undefined
): boolean {
  if (!sessionFileExtensions || sessionFileExtensions.length === 0 || !filePath) {
    return false
  }
  const normalized = filePath.replace(/\\/g, '/')
  const base = normalized.slice(normalized.lastIndexOf('/') + 1)
  const dotIdx = base.lastIndexOf('.')
  if (dotIdx <= 0) {
    return false
  }
  const targetExt = base.slice(dotIdx).toLowerCase()
  return sessionFileExtensions.some((ext) => {
    const trimmed = ext.trim().toLowerCase()
    if (!trimmed) {
      return false
    }
    return (trimmed.startsWith('.') ? trimmed : `.${trimmed}`) === targetExt
  })
}

export function sessionMatchesLspDocument(
  session: Pick<LspSessionStatusSnapshot, 'languageIds' | 'fileExtensions'>,
  targetLanguageId: string | undefined,
  filePath?: string
): boolean {
  if (!targetLanguageId) {
    return true
  }
  return (
    sessionMatchesLspLanguageId(session.languageIds, targetLanguageId) ||
    sessionMatchesLspFileExtension(session.fileExtensions, filePath)
  )
}

function resolveClientFacingHostId(hostKey: string, sessionExecutionHostId: string): string {
  if (hostKey.startsWith('environment:')) {
    const rest = hostKey.slice('environment:'.length)
    const separatorIndex = rest.indexOf(':')
    if (separatorIndex > 0) {
      const encodedEnvironmentId = rest.slice(0, separatorIndex)
      const routeAt = rest.slice(separatorIndex + 1)
      if (routeAt === LOCAL_EXECUTION_HOST_ID) {
        return `runtime:${encodedEnvironmentId}`
      }
      if (routeAt.startsWith('ssh:')) {
        return `nested:${encodedEnvironmentId}/${routeAt.slice('ssh:'.length)}`
      }
    }
  }
  if (hostKey.startsWith('local:')) {
    const routeAt = hostKey.slice('local:'.length)
    if (routeAt) {
      return canonicalHostKey(routeAt)
    }
  }
  return canonicalHostKey(sessionExecutionHostId)
}

export function buildLspScopeCacheKey(scope?: LspSessionScopeFilter): string {
  if (!scope) {
    return '*'
  }
  return JSON.stringify([
    scope.route ? hostRouteKey(scope.route) : '',
    scope.executionHostId ? canonicalHostKey(scope.executionHostId) : '',
    scope.projectRoot ? normalizeComparableLspPath(scope.projectRoot) : '',
    scope.filePath ? normalizeComparableLspPath(scope.filePath) : '',
    scope.skipProjectRootContainment ? '1' : '0',
    scope.languageId ? scope.languageId.trim().toLowerCase() : '',
    scope.serverId ?? ''
  ])
}

export function matchesLspSessionScope(
  hostKey: string,
  session: LspSessionStatusSnapshot,
  scope: LspSessionScopeFilter | undefined
): boolean {
  if (!scope) {
    return true
  }
  if (scope.executionHostId) {
    const requestedHostId = canonicalHostKey(scope.executionHostId)
    const clientFacingHostId = resolveClientFacingHostId(hostKey, session.executionHostId)
    const matchesClientHost = clientFacingHostId === requestedHostId
    const matchesEndpointHost =
      Boolean(scope.route) && canonicalHostKey(session.executionHostId) === requestedHostId
    if (!matchesClientHost && !matchesEndpointHost) {
      return false
    }
  }
  if (scope.serverId && session.serverId !== scope.serverId) {
    return false
  }
  if (scope.languageId && !sessionMatchesLspDocument(session, scope.languageId, scope.filePath)) {
    return false
  }
  if (
    scope.projectRoot &&
    normalizeComparableLspPath(session.projectRoot) !==
      normalizeComparableLspPath(scope.projectRoot)
  ) {
    return false
  }
  if (
    scope.filePath &&
    !scope.skipProjectRootContainment &&
    !isLspPathInsideOrEqual(scope.filePath, session.projectRoot)
  ) {
    return false
  }
  return true
}
