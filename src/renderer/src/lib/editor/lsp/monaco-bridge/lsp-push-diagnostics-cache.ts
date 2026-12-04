import type { LspDiagnostic } from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'

export const MAX_CACHED_PUSH_DOCUMENTS = 128

export type PushDiagnosticsCacheEntry = {
  version?: number
  diagnostics: LspDiagnostic[]
}

export class LspPushDiagnosticsCache {
  private readonly byDocKey = new Map<string, Map<string, PushDiagnosticsCacheEntry>>()

  constructor(private readonly maxDocuments: number = MAX_CACHED_PUSH_DOCUMENTS) {}

  get size(): number {
    return this.byDocKey.size
  }

  record(
    docKey: string,
    serverId: string,
    version: number | undefined,
    diagnostics: readonly LspDiagnostic[]
  ): void {
    const perServer = this.byDocKey.get(docKey) ?? new Map<string, PushDiagnosticsCacheEntry>()
    this.byDocKey.delete(docKey)
    this.byDocKey.set(docKey, perServer)
    while (this.byDocKey.size > this.maxDocuments) {
      const oldestKey = this.byDocKey.keys().next().value
      if (oldestKey === undefined) {
        break
      }
      this.byDocKey.delete(oldestKey)
    }
    perServer.set(serverId, { version, diagnostics: [...diagnostics] })
  }

  get(docKey: string): ReadonlyMap<string, PushDiagnosticsCacheEntry> | undefined {
    return this.byDocKey.get(docKey)
  }

  deleteDocument(docKey: string): void {
    this.byDocKey.delete(docKey)
  }

  deleteServerFromDocument(docKey: string, serverId: string): void {
    const perServer = this.byDocKey.get(docKey)
    if (!perServer) {
      return
    }
    perServer.delete(serverId)
    if (perServer.size === 0) {
      this.byDocKey.delete(docKey)
    }
  }

  deleteServerAll(serverId: string): void {
    for (const [docKey, perServer] of Array.from(this.byDocKey.entries())) {
      perServer.delete(serverId)
      if (perServer.size === 0) {
        this.byDocKey.delete(docKey)
      }
    }
  }

  clear(): void {
    this.byDocKey.clear()
  }
}
