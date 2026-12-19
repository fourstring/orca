import { randomBytes } from 'node:crypto'
import type { LspExternalDefinitionAllowance } from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  isPathInsideWorkspaceRoot,
  normalizeHostFilesystemPath
} from '../descriptor-registry/lsp-project-root-resolver'
import {
  FILE_OR_REMOTE_URI_SCHEME,
  fileUriToHostPath,
  isPlainObjectRecord
} from '../process-launch/lsp-file-uri-codec'

const NAVIGATION_METHODS = new Set([
  'textDocument/definition',
  'textDocument/declaration',
  'textDocument/typeDefinition',
  'textDocument/implementation',
  'textDocument/switchSourceHeader'
])

const DEFAULT_ALLOWANCE_TTL_MS = 5 * 60_000
const MAX_ALLOWANCE_ENTRIES = 1_024

export function isExternalDefinitionRequestMethod(method: string): boolean {
  return NAVIGATION_METHODS.has(method)
}

export function extractTargetUrisFromNavigationResult(result: unknown): string[] {
  if (typeof result === 'string') {
    return FILE_OR_REMOTE_URI_SCHEME.test(result) ? [result] : []
  }
  if (!result || typeof result !== 'object') {
    return []
  }
  const items = Array.isArray(result) ? result : [result]
  const uris: string[] = []
  for (const item of items) {
    if (!isPlainObjectRecord(item)) {
      continue
    }
    if (typeof item.targetUri === 'string' && FILE_OR_REMOTE_URI_SCHEME.test(item.targetUri)) {
      uris.push(item.targetUri)
    } else if (typeof item.uri === 'string' && FILE_OR_REMOTE_URI_SCHEME.test(item.uri)) {
      uris.push(item.uri)
    }
  }
  return uris
}

export class LspExternalDefinitionAllowanceStore {
  private readonly entries = new Map<string, LspExternalDefinitionAllowance>()
  private readonly ttlMs: number
  private readonly now: () => number

  constructor(options: { ttlMs?: number; now?: () => number } = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_ALLOWANCE_TTL_MS
    this.now = options.now ?? (() => Date.now())
  }

  mintForNavigationResponse(params: {
    method: string
    result: unknown
    executionHostId: string
    serverId: string
    workspaceBoundary: string
  }): LspExternalDefinitionAllowance[] {
    if (!isExternalDefinitionRequestMethod(params.method)) {
      return []
    }
    const targetUris = extractTargetUrisFromNavigationResult(params.result)
    if (targetUris.length === 0) {
      return []
    }

    this.pruneExpired()
    const now = this.now()
    const seenPaths = new Set<string>()
    const minted: LspExternalDefinitionAllowance[] = []

    for (const uri of targetUris) {
      const normalizedPath = normalizeHostFilesystemPath(fileUriToHostPath(uri))
      if (seenPaths.has(normalizedPath)) {
        continue
      }
      if (isPathInsideWorkspaceRoot(normalizedPath, params.workspaceBoundary)) {
        continue
      }
      seenPaths.add(normalizedPath)

      if (this.entries.size >= MAX_ALLOWANCE_ENTRIES) {
        const oldestKey = this.entries.keys().next().value
        if (oldestKey !== undefined) {
          this.entries.delete(oldestKey)
        }
      }

      const allowance: LspExternalDefinitionAllowance = {
        token: randomBytes(24).toString('base64url'),
        executionHostId: params.executionHostId,
        filePath: normalizedPath,
        serverId: params.serverId,
        expiresAt: now + this.ttlMs
      }
      this.entries.set(allowance.token, allowance)
      minted.push(allowance)
    }

    return minted
  }

  verify(params: { token: string; executionHostId: string; filePath: string }): boolean {
    const entry = this.entries.get(params.token)
    if (!entry) {
      return false
    }
    if (this.now() >= entry.expiresAt) {
      this.entries.delete(params.token)
      return false
    }
    const normalizedRequested = normalizeHostFilesystemPath(params.filePath)
    return (
      entry.executionHostId === params.executionHostId &&
      isPathInsideWorkspaceRoot(normalizedRequested, entry.filePath) &&
      isPathInsideWorkspaceRoot(entry.filePath, normalizedRequested)
    )
  }

  clear(): void {
    this.entries.clear()
  }

  private pruneExpired(): void {
    const now = this.now()
    for (const [token, entry] of this.entries) {
      if (now >= entry.expiresAt) {
        this.entries.delete(token)
      }
    }
  }
}
