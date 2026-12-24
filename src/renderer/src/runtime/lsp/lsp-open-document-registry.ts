import { normalizeLspUriForMatch } from '../../../../shared/lsp/uri-mapping/lsp-document-uri-codec'
import type { LspSyncDocumentParams } from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import type { LspCancellationToken } from './lsp-cancellation-bridge'
import { optionalDocScopeFields } from './lsp-document-sync-types'
import {
  applyLspContentChanges,
  buildReplayDirtyChangeSyncParams,
  buildReplayOpenSyncParams
} from './lsp-text-content-changes'

export type LspOpenDocumentRegistration = {
  worktree?: string
  folderPath?: string
  filePath: string
  languageId: string
  documentUri: string
  version: number
  committedVersion?: number
  dirty?: boolean
  text?: string
  getText?: () => string
  isShadowDocument?: boolean
  needsLeaseRebuild?: boolean
}

export type LspSyncDocumentCallOptions = {
  getText?: () => string
  isStaleSave?: boolean
  /** Opt-in immediate return when host supports `lsp.perServerDocumentSync.v1`. */
  nonBlocking?: boolean
  /** Optional mount/lease generation minted via `mintDocumentLeaseGeneration()`; stale generations are rejected. */
  leaseGeneration?: number
  token?: LspCancellationToken
  signal?: AbortSignal
  timeoutMs?: number
}

export type LspRecordSyncOutcome = {
  accepted: boolean
  leaseGeneration: number | undefined
  sentVersion: number
}

export function hostRouteKey(route: HostRoute): string {
  return route.target.kind === 'environment'
    ? `environment:${encodeURIComponent(route.target.environmentId)}:${route.at}`
    : `local:${route.at}`
}

export function makeTrackedLspDocumentKey(route: HostRoute, documentUri: string): string {
  return `${hostRouteKey(route)}\0${normalizeLspUriForMatch(documentUri)}`
}

function getOrCreateHostMap<T>(outer: Map<string, Map<string, T>>, key: string): Map<string, T> {
  let inner = outer.get(key)
  if (!inner) {
    inner = new Map()
    outer.set(key, inner)
  }
  return inner
}

export class LspOpenDocumentRegistry {
  private readonly docsByHost = new Map<string, Map<string, LspOpenDocumentRegistration>>()
  private readonly openGenerationsByHost = new Map<string, Map<string, number>>()
  private readonly highWaterGenerationsByHost = new Map<string, Map<string, number>>()
  private nextOpenGeneration = 0

  mintLeaseGeneration(): number {
    return ++this.nextOpenGeneration
  }

  trackOpen(
    route: HostRoute,
    entry: LspOpenDocumentRegistration,
    explicitLeaseGeneration?: number
  ): { accepted: boolean; leaseGeneration: number } {
    const key = hostRouteKey(route)
    const uriKey = normalizeLspUriForMatch(entry.documentUri)
    const highWater = getOrCreateHostMap(this.highWaterGenerationsByHost, key)
    const floor = highWater.get(uriKey) ?? 0
    if (explicitLeaseGeneration !== undefined && explicitLeaseGeneration < floor) {
      const activeGen = this.openGenerationsByHost.get(key)?.get(uriKey) ?? floor
      return { accepted: false, leaseGeneration: activeGen }
    }
    const nextGen =
      explicitLeaseGeneration !== undefined
        ? Math.max(1, explicitLeaseGeneration)
        : ++this.nextOpenGeneration
    this.nextOpenGeneration = Math.max(this.nextOpenGeneration, nextGen)
    highWater.set(uriKey, Math.max(floor, nextGen))
    getOrCreateHostMap(this.docsByHost, key).set(uriKey, { ...entry })
    getOrCreateHostMap(this.openGenerationsByHost, key).set(uriKey, nextGen)
    return { accepted: true, leaseGeneration: nextGen }
  }

  getDocument(route: HostRoute, documentUri: string): LspOpenDocumentRegistration | undefined {
    return this.docsByHost.get(hostRouteKey(route))?.get(normalizeLspUriForMatch(documentUri))
  }

  getOpenGeneration(route: HostRoute, documentUri: string): number | undefined {
    return this.openGenerationsByHost
      .get(hostRouteKey(route))
      ?.get(normalizeLspUriForMatch(documentUri))
  }

  setNeedsLeaseRebuild(
    route: HostRoute,
    documentUri: string,
    expectedGen: number | undefined,
    needsRebuild: boolean
  ): void {
    const doc = this.getDocument(route, documentUri)
    if (
      doc &&
      (expectedGen === undefined || this.getOpenGeneration(route, documentUri) === expectedGen)
    ) {
      doc.needsLeaseRebuild = needsRebuild || undefined
    }
  }

  markHostNeedsLeaseRebuild(hostKey: string): void {
    this.docsByHost.get(hostKey)?.forEach((doc) => {
      doc.needsLeaseRebuild = true
    })
  }

  recordSync(
    route: HostRoute,
    params: LspSyncDocumentParams,
    options?: LspSyncDocumentCallOptions
  ): LspRecordSyncOutcome {
    const key = hostRouteKey(route)
    const uriKey = normalizeLspUriForMatch(params.documentUri)
    const activeGen = this.openGenerationsByHost.get(key)?.get(uriKey)
    const floorGen = this.highWaterGenerationsByHost.get(key)?.get(uriKey) ?? 0
    const docs = this.docsByHost.get(key)
    const existing = docs?.get(uriKey)

    if (params.syncKind === 'close') {
      if (
        options?.leaseGeneration !== undefined &&
        (activeGen === undefined
          ? options.leaseGeneration < floorGen
          : options.leaseGeneration !== activeGen)
      ) {
        return { accepted: false, leaseGeneration: activeGen, sentVersion: existing?.version ?? 0 }
      }
      const closingVersion = existing?.version ?? params.version ?? 0
      const removed = this.untrack(route, params.documentUri, options?.leaseGeneration)
      if (options?.leaseGeneration !== undefined && options.leaseGeneration > floorGen) {
        getOrCreateHostMap(this.highWaterGenerationsByHost, key).set(
          uriKey,
          options.leaseGeneration
        )
        this.nextOpenGeneration = Math.max(this.nextOpenGeneration, options.leaseGeneration)
      }
      return {
        accepted:
          removed ||
          options?.leaseGeneration === undefined ||
          (activeGen === undefined && options.leaseGeneration === floorGen),
        leaseGeneration: activeGen,
        sentVersion: closingVersion
      }
    }

    if (params.syncKind === 'open') {
      const openVersion = params.version ?? 0
      const openText = params.text ?? options?.getText?.()
      const opened = this.trackOpen(
        route,
        {
          ...optionalDocScopeFields(params),
          filePath: params.filePath,
          languageId: params.languageId,
          documentUri: params.documentUri,
          version: openVersion,
          dirty: false,
          ...(openText !== undefined ? { text: openText } : {}),
          ...(options?.getText ? { getText: options.getText } : {})
        },
        options?.leaseGeneration
      )
      return {
        accepted: opened.accepted,
        leaseGeneration: opened.leaseGeneration,
        sentVersion: openVersion
      }
    }
    if (options?.leaseGeneration !== undefined && options.leaseGeneration !== activeGen) {
      return {
        accepted: false,
        leaseGeneration: activeGen,
        sentVersion: params.version ?? existing?.version ?? 0
      }
    }
    if (!existing) {
      return {
        accepted: params.syncKind === 'save',
        leaseGeneration: activeGen,
        sentVersion: params.version ?? 0
      }
    }
    if (params.syncKind === 'save') {
      const effectiveSavedVersion = params.savedVersion ?? params.version
      const isStaleSave =
        options?.isStaleSave === true ||
        (effectiveSavedVersion !== undefined && effectiveSavedVersion < existing.version) ||
        (params.version !== undefined && params.version < existing.version)
      if (isStaleSave) {
        if (effectiveSavedVersion !== undefined) {
          docs?.set(uriKey, {
            ...existing,
            committedVersion: Math.max(existing.committedVersion ?? 0, effectiveSavedVersion)
          })
        }
        return {
          accepted: true,
          leaseGeneration: activeGen,
          sentVersion: effectiveSavedVersion ?? existing.version
        }
      }
      const nextVersion = Math.max(existing.version, params.version ?? existing.version)
      docs?.set(uriKey, {
        ...existing,
        ...optionalDocScopeFields(params),
        filePath: params.filePath,
        languageId: params.languageId,
        version: nextVersion,
        committedVersion: effectiveSavedVersion ?? nextVersion,
        dirty: false,
        ...(params.text !== undefined ? { text: params.text } : {}),
        ...(options?.getText ? { getText: options.getText } : {})
      })
      return { accepted: true, leaseGeneration: activeGen, sentVersion: nextVersion }
    }
    if (params.version !== undefined && params.version < existing.version) {
      return { accepted: false, leaseGeneration: activeGen, sentVersion: params.version }
    }
    const nextVersion = params.version ?? existing.version
    const baseText = existing.text ?? existing.getText?.()
    const nextText =
      params.text !== undefined
        ? params.text
        : params.contentChanges !== undefined && baseText !== undefined
          ? applyLspContentChanges(baseText, params.contentChanges)
          : (options?.getText?.() ?? applyLspContentChanges(baseText, params.contentChanges))
    docs?.set(uriKey, {
      ...existing,
      ...optionalDocScopeFields(params),
      filePath: params.filePath,
      languageId: params.languageId,
      version: nextVersion,
      dirty: true,
      ...(nextText !== undefined ? { text: nextText } : {}),
      ...(options?.getText ? { getText: options.getText } : {})
    })
    return { accepted: true, leaseGeneration: activeGen, sentVersion: nextVersion }
  }

  untrack(route: HostRoute, documentUri: string, expectedLeaseGeneration?: number): boolean {
    const key = hostRouteKey(route)
    const uriKey = normalizeLspUriForMatch(documentUri)
    const docs = this.docsByHost.get(key)
    const generations = this.openGenerationsByHost.get(key)
    const activeGen = generations?.get(uriKey)
    if (expectedLeaseGeneration !== undefined && activeGen !== expectedLeaseGeneration) {
      return false
    }
    generations?.delete(uriKey)
    if (generations && generations.size === 0) {
      this.openGenerationsByHost.delete(key)
    }
    if (!docs) {
      return false
    }
    const removed = docs.delete(uriKey)
    if (docs.size === 0) {
      this.docsByHost.delete(key)
    }
    return removed
  }

  clearHost(hostKey: string): void {
    this.docsByHost.delete(hostKey)
    this.openGenerationsByHost.delete(hostKey)
    this.highWaterGenerationsByHost.delete(hostKey)
  }

  getForHost(hostKey: string): LspOpenDocumentRegistration[] {
    const docs = this.docsByHost.get(hostKey)
    return docs ? [...docs.values()] : []
  }

  buildReplayOpenParams(
    entry: LspOpenDocumentRegistration,
    versionOverride?: number
  ): LspSyncDocumentParams {
    return buildReplayOpenSyncParams(entry, versionOverride)
  }

  buildReplayDirtyChangeParams(
    entry: LspOpenDocumentRegistration,
    openVersion: number
  ): LspSyncDocumentParams {
    return buildReplayDirtyChangeSyncParams(entry, openVersion)
  }

  clear(): void {
    this.docsByHost.clear()
    this.openGenerationsByHost.clear()
    this.highWaterGenerationsByHost.clear()
  }
}
