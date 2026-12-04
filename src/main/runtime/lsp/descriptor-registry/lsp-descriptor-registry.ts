import path from 'node:path'
import { BUILTIN_LSP_SERVER_DESCRIPTORS } from '../../../../shared/lsp/server-descriptors/builtin/builtin-lsp-server-descriptors'
import type {
  CustomLspServerConfig,
  LspServerDescriptor
} from '../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import {
  descriptorMatchesDocument,
  descriptorSourcePriority,
  groupPluginDescriptorsByPluginId,
  lockDownWorkspaceScopedDescriptor,
  normalizeCustomLspServerConfig,
  type NormalizeCustomLspConfigOptions
} from './lsp-descriptor-matching'
import {
  comparablePathKey,
  isPathInsideWorkspaceRoot,
  normalizeHostFilesystemPath,
  resolveProjectRootForDescriptor,
  type LspProjectRootProbeFs
} from './lsp-project-root-resolver'

export {
  comparablePathKey,
  isPathInsideWorkspaceRoot,
  normalizeCustomLspServerConfig,
  normalizeHostFilesystemPath,
  resolveProjectRootForDescriptor,
  type LspProjectRootProbeFs,
  type NormalizeCustomLspConfigOptions
}

export type LspDescriptorContributor = (context?: {
  workspaceRoot?: string | null
  filePath?: string
}) => readonly LspServerDescriptor[]

type WorkspaceScopedCustomEntry = {
  workspaceRoot: string
  descriptors: LspServerDescriptor[]
}

const DEFAULT_BUILTIN_LSP_DESCRIPTORS: readonly LspServerDescriptor[] =
  BUILTIN_LSP_SERVER_DESCRIPTORS

export class LspDescriptorRegistry {
  private readonly builtinDescriptors = new Map<string, LspServerDescriptor>()
  private customDescriptors = new Map<string, LspServerDescriptor>()
  private readonly workspaceCustomDescriptors = new Map<string, WorkspaceScopedCustomEntry>()
  private pluginDescriptorsByPluginId = new Map<string, LspServerDescriptor[]>()
  private readonly contributors = new Map<string, LspDescriptorContributor>()
  private readonly changeListeners = new Set<() => void>()

  constructor(initialBuiltins: readonly LspServerDescriptor[] = DEFAULT_BUILTIN_LSP_DESCRIPTORS) {
    for (const descriptor of initialBuiltins) {
      this.builtinDescriptors.set(descriptor.id, {
        ...descriptor,
        source: descriptor.source ?? 'builtin'
      })
    }
  }

  registerBuiltinDescriptor(descriptor: LspServerDescriptor): () => void {
    return this.registerBuiltinDescriptors([descriptor])
  }

  registerBuiltinDescriptors(descriptors: readonly LspServerDescriptor[]): () => void {
    const ids: string[] = []
    for (const descriptor of descriptors) {
      ids.push(descriptor.id)
      this.builtinDescriptors.set(descriptor.id, {
        ...descriptor,
        source: descriptor.source ?? 'builtin'
      })
    }
    if (ids.length > 0) {
      this.emitChanged()
    }
    return () => {
      let changed = false
      for (const id of ids) {
        changed = this.builtinDescriptors.delete(id) || changed
      }
      if (changed) {
        this.emitChanged()
      }
    }
  }

  setCustomDescriptors(descriptors: readonly LspServerDescriptor[]): void {
    const next = new Map<string, LspServerDescriptor>()
    for (const descriptor of descriptors) {
      next.set(descriptor.id, { ...descriptor, source: descriptor.source ?? 'custom' })
    }
    this.customDescriptors = next
    this.emitChanged()
  }

  setCustomServerConfigs(configs: readonly CustomLspServerConfig[]): void {
    this.setCustomDescriptors(
      configs
        .map((config) => normalizeCustomLspServerConfig(config))
        .filter((descriptor): descriptor is LspServerDescriptor => descriptor !== null)
    )
  }

  setWorkspaceCustomDescriptors(
    workspaceRoot: string,
    descriptors: readonly LspServerDescriptor[]
  ): () => void {
    const key = comparablePathKey(workspaceRoot)
    if (descriptors.length === 0) {
      if (this.workspaceCustomDescriptors.delete(key)) {
        this.emitChanged()
      }
      return () => {}
    }
    this.workspaceCustomDescriptors.set(key, {
      workspaceRoot: normalizeHostFilesystemPath(workspaceRoot),
      descriptors: descriptors.map((descriptor) => lockDownWorkspaceScopedDescriptor(descriptor))
    })
    this.emitChanged()
    return () => {
      if (this.workspaceCustomDescriptors.delete(key)) {
        this.emitChanged()
      }
    }
  }

  setWorkspaceCustomServerConfigs(
    workspaceRoot: string,
    configs: readonly CustomLspServerConfig[]
  ): () => void {
    return this.setWorkspaceCustomDescriptors(
      workspaceRoot,
      configs
        .map((config) => normalizeCustomLspServerConfig(config, { workspaceScoped: true }))
        .filter((descriptor): descriptor is LspServerDescriptor => descriptor !== null)
    )
  }

  registerPluginDescriptors(
    pluginId: string,
    descriptors: readonly LspServerDescriptor[]
  ): () => void {
    this.pluginDescriptorsByPluginId.set(
      pluginId,
      descriptors.map((descriptor) => ({ ...descriptor, source: 'plugin', pluginId }))
    )
    this.emitChanged()
    return () => this.unregisterPluginDescriptors(pluginId)
  }

  unregisterPluginDescriptors(pluginId: string): void {
    if (this.pluginDescriptorsByPluginId.delete(pluginId)) {
      this.emitChanged()
    }
  }

  setPluginDescriptors(
    descriptorsOrMap:
      | ReadonlyMap<string, readonly LspServerDescriptor[]>
      | readonly LspServerDescriptor[]
  ): void {
    this.pluginDescriptorsByPluginId = groupPluginDescriptorsByPluginId(descriptorsOrMap)
    this.emitChanged()
  }

  registerDescriptorContributor(id: string, contributor: LspDescriptorContributor): () => void {
    this.contributors.set(id, contributor)
    this.emitChanged()
    return () => {
      if (this.contributors.delete(id)) {
        this.emitChanged()
      }
    }
  }

  onDidChangeDescriptors(listener: () => void): () => void {
    this.changeListeners.add(listener)
    return () => {
      this.changeListeners.delete(listener)
    }
  }

  listDescriptors(scope?: {
    workspaceRoot?: string | null
    filePath?: string
    trustedWorkspace?: boolean
  }): LspServerDescriptor[] {
    const allowWorkspaceScoped = scope?.trustedWorkspace !== false
    const merged = new Map<string, LspServerDescriptor>()
    const consider = (descriptor: LspServerDescriptor, forceOverride = false): void => {
      if (!allowWorkspaceScoped && descriptor.source === 'workspace') {
        return
      }
      const existing = merged.get(descriptor.id)
      if (
        forceOverride ||
        !existing ||
        descriptorSourcePriority(descriptor.source) >= descriptorSourcePriority(existing.source)
      ) {
        merged.set(descriptor.id, descriptor)
      }
    }

    for (const descriptor of this.builtinDescriptors.values()) {
      consider(descriptor)
    }
    for (const list of this.pluginDescriptorsByPluginId.values()) {
      for (const descriptor of list) {
        consider(descriptor)
      }
    }
    for (const contributor of this.contributors.values()) {
      for (const descriptor of contributor(scope)) {
        consider(descriptor)
      }
    }
    for (const descriptor of this.customDescriptors.values()) {
      consider(descriptor)
    }
    const targetPath = scope?.filePath ?? scope?.workspaceRoot ?? null
    if (allowWorkspaceScoped && targetPath) {
      for (const entry of this.workspaceCustomDescriptors.values()) {
        if (
          isPathInsideWorkspaceRoot(targetPath, entry.workspaceRoot) ||
          (scope?.workspaceRoot &&
            isPathInsideWorkspaceRoot(entry.workspaceRoot, scope.workspaceRoot))
        ) {
          for (const descriptor of entry.descriptors) {
            consider(descriptor, true)
          }
        }
      }
    }

    return [...merged.values()]
  }

  getDescriptor(
    serverId: string,
    workspaceRoot?: string | null,
    options?: { trustedWorkspace?: boolean }
  ): LspServerDescriptor | undefined {
    return this.listDescriptors({
      workspaceRoot,
      trustedWorkspace: options?.trustedWorkspace
    }).find((descriptor) => descriptor.id === serverId)
  }

  resolveDescriptorsForDocument(params: {
    languageId: string
    filePath: string
    serverId?: string
    workspaceRoot?: string | null
    trustedWorkspace?: boolean
  }): LspServerDescriptor[] {
    const normalizedLanguageId = params.languageId.trim().toLowerCase()
    const normalizedExtension = path.posix
      .extname(params.filePath.replace(/\\/g, '/'))
      .toLowerCase()

    return this.listDescriptors({
      workspaceRoot: params.workspaceRoot,
      filePath: params.filePath,
      trustedWorkspace: params.trustedWorkspace
    })
      .filter((descriptor) => {
        if (params.serverId && descriptor.id !== params.serverId) {
          return false
        }
        return descriptorMatchesDocument(descriptor, normalizedLanguageId, normalizedExtension)
      })
      .sort((left, right) => {
        const leftCompanion = left.companionRole === 'companion' ? 1 : 0
        const rightCompanion = right.companionRole === 'companion' ? 1 : 0
        if (leftCompanion !== rightCompanion) {
          return leftCompanion - rightCompanion
        }
        return left.id.localeCompare(right.id)
      })
  }

  resolveProjectRoot(params: {
    filePath: string
    workspaceRoot?: string | null
    descriptor: Pick<LspServerDescriptor, 'rootMarkers' | 'singleFileSupport'>
    executionHostId?: string
    probeFs?: LspProjectRootProbeFs
  }): Promise<string | null> {
    return resolveProjectRootForDescriptor(params)
  }

  private emitChanged(): void {
    for (const listener of this.changeListeners) {
      listener()
    }
  }
}
