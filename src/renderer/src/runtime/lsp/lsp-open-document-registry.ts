import type {
  LspPosition,
  LspSyncDocumentParams,
  LspTextDocumentContentChangeEvent
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { HostRoute } from '../rpc/targets/runtime-client-target'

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
}

export type LspSyncDocumentCallOptions = {
  getText?: () => string
  isStaleSave?: boolean
}

export function hostRouteKey(route: HostRoute): string {
  return route.target.kind === 'environment'
    ? `environment:${encodeURIComponent(route.target.environmentId)}:${route.at}`
    : `local:${route.at}`
}

function offsetAtUtf16Position(text: string, position: LspPosition): number {
  let line = 0
  let index = 0
  while (line < position.line && index < text.length) {
    const ch = text.charCodeAt(index)
    if (ch === 13) {
      index += text.charCodeAt(index + 1) === 10 ? 2 : 1
      line += 1
    } else if (ch === 10) {
      index += 1
      line += 1
    } else {
      index += 1
    }
  }
  return Math.min(text.length, index + Math.max(0, position.character))
}

function applyContentChanges(
  initialText: string | undefined,
  changes: readonly LspTextDocumentContentChangeEvent[] | undefined
): string | undefined {
  if (!changes || changes.length === 0) {
    return initialText
  }
  let current = initialText
  for (const change of changes) {
    if (!('range' in change) || !change.range) {
      current = change.text
      continue
    }
    if (current === undefined) {
      continue
    }
    const start = offsetAtUtf16Position(current, change.range.start)
    const end = offsetAtUtf16Position(current, change.range.end)
    current = `${current.slice(0, start)}${change.text}${current.slice(end)}`
  }
  return current
}

export class LspOpenDocumentRegistry {
  private readonly docsByHost = new Map<string, Map<string, LspOpenDocumentRegistration>>()
  private readonly openGenerationsByHost = new Map<string, Map<string, number>>()
  private nextOpenGeneration = 0

  trackOpen(route: HostRoute, entry: LspOpenDocumentRegistration): void {
    const key = hostRouteKey(route)
    let docs = this.docsByHost.get(key)
    if (!docs) {
      docs = new Map()
      this.docsByHost.set(key, docs)
    }
    docs.set(entry.documentUri, { ...entry })
    let generations = this.openGenerationsByHost.get(key)
    if (!generations) {
      generations = new Map()
      this.openGenerationsByHost.set(key, generations)
    }
    generations.set(entry.documentUri, ++this.nextOpenGeneration)
  }

  getDocument(route: HostRoute, documentUri: string): LspOpenDocumentRegistration | undefined {
    return this.docsByHost.get(hostRouteKey(route))?.get(documentUri)
  }

  getOpenGeneration(route: HostRoute, documentUri: string): number | undefined {
    return this.openGenerationsByHost.get(hostRouteKey(route))?.get(documentUri)
  }

  recordSync(
    route: HostRoute,
    params: LspSyncDocumentParams,
    options?: LspSyncDocumentCallOptions
  ): void {
    const key = hostRouteKey(route)
    if (params.syncKind === 'close') {
      this.untrack(route, params.documentUri)
      return
    }
    const docs = this.docsByHost.get(key)
    const existing = docs?.get(params.documentUri)
    if (params.syncKind === 'open') {
      this.trackOpen(route, {
        ...(params.worktree ? { worktree: params.worktree } : {}),
        ...(params.folderPath ? { folderPath: params.folderPath } : {}),
        filePath: params.filePath,
        languageId: params.languageId,
        documentUri: params.documentUri,
        version: params.version ?? 0,
        dirty: false,
        ...(params.text !== undefined ? { text: params.text } : {}),
        ...(options?.getText ? { getText: options.getText } : {}),
        ...(params.isShadowDocument !== undefined
          ? { isShadowDocument: params.isShadowDocument }
          : {})
      })
      return
    }
    if (!existing) {
      return
    }
    if (params.syncKind === 'save') {
      const effectiveSavedVersion = params.savedVersion ?? params.version
      const isStaleSave =
        options?.isStaleSave === true ||
        (effectiveSavedVersion !== undefined && effectiveSavedVersion < existing.version) ||
        (params.version !== undefined && params.version < existing.version)
      if (isStaleSave) {
        if (effectiveSavedVersion !== undefined) {
          docs?.set(params.documentUri, {
            ...existing,
            committedVersion: Math.max(existing.committedVersion ?? 0, effectiveSavedVersion)
          })
        }
        return
      }
      const nextVersion = Math.max(existing.version, params.version ?? existing.version)
      docs?.set(params.documentUri, {
        ...existing,
        ...(params.worktree ? { worktree: params.worktree } : {}),
        ...(params.folderPath ? { folderPath: params.folderPath } : {}),
        filePath: params.filePath,
        languageId: params.languageId,
        version: nextVersion,
        committedVersion: effectiveSavedVersion ?? nextVersion,
        dirty: false,
        ...(params.text !== undefined ? { text: params.text } : {}),
        ...(options?.getText ? { getText: options.getText } : {}),
        ...(params.isShadowDocument !== undefined
          ? { isShadowDocument: params.isShadowDocument }
          : {})
      })
      return
    }
    if (params.version !== undefined && params.version < existing.version) {
      return
    }
    const nextText =
      params.text !== undefined
        ? params.text
        : applyContentChanges(existing.text, params.contentChanges)
    docs?.set(params.documentUri, {
      ...existing,
      ...(params.worktree ? { worktree: params.worktree } : {}),
      ...(params.folderPath ? { folderPath: params.folderPath } : {}),
      filePath: params.filePath,
      languageId: params.languageId,
      version: params.version ?? existing.version,
      dirty: true,
      ...(nextText !== undefined ? { text: nextText } : {}),
      ...(options?.getText ? { getText: options.getText } : {}),
      ...(params.isShadowDocument !== undefined
        ? { isShadowDocument: params.isShadowDocument }
        : {})
    })
  }

  untrack(route: HostRoute, documentUri: string): boolean {
    const key = hostRouteKey(route)
    const docs = this.docsByHost.get(key)
    const generations = this.openGenerationsByHost.get(key)
    generations?.delete(documentUri)
    if (generations && generations.size === 0) {
      this.openGenerationsByHost.delete(key)
    }
    if (!docs) {
      return false
    }
    const removed = docs.delete(documentUri)
    if (docs.size === 0) {
      this.docsByHost.delete(key)
    }
    return removed
  }

  clearHost(hostKey: string): void {
    this.docsByHost.delete(hostKey)
    this.openGenerationsByHost.delete(hostKey)
  }

  getForHost(hostKey: string): LspOpenDocumentRegistration[] {
    const docs = this.docsByHost.get(hostKey)
    return docs ? [...docs.values()] : []
  }

  buildReplayOpenParams(
    entry: LspOpenDocumentRegistration,
    versionOverride?: number
  ): LspSyncDocumentParams {
    const resolvedText = entry.getText ? entry.getText() : entry.text
    return {
      ...(entry.worktree ? { worktree: entry.worktree } : {}),
      ...(entry.folderPath ? { folderPath: entry.folderPath } : {}),
      filePath: entry.filePath,
      languageId: entry.languageId,
      documentUri: entry.documentUri,
      syncKind: 'open',
      version: versionOverride ?? entry.version,
      ...(resolvedText !== undefined ? { text: resolvedText } : {}),
      ...(entry.isShadowDocument !== undefined ? { isShadowDocument: entry.isShadowDocument } : {})
    }
  }

  buildReplayDirtyChangeParams(
    entry: LspOpenDocumentRegistration,
    openVersion: number
  ): LspSyncDocumentParams {
    const resolvedText = entry.getText ? entry.getText() : entry.text
    return {
      ...(entry.worktree ? { worktree: entry.worktree } : {}),
      ...(entry.folderPath ? { folderPath: entry.folderPath } : {}),
      filePath: entry.filePath,
      languageId: entry.languageId,
      documentUri: entry.documentUri,
      syncKind: 'change',
      ...(entry.version > openVersion ? { version: entry.version } : {}),
      contentChanges: [{ text: resolvedText ?? '' }],
      ...(entry.isShadowDocument !== undefined ? { isShadowDocument: entry.isShadowDocument } : {})
    }
  }

  clear(): void {
    this.docsByHost.clear()
    this.openGenerationsByHost.clear()
  }
}
