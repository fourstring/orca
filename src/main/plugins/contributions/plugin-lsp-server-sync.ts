// Keeps the runtime LSP descriptor registry in step with enabled, approved plugins.
import { resolve } from 'node:path'
import type { LspServerDescriptor } from '../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import { pathInsidePluginRoot } from '../../../shared/plugins/artifacts/plugin-root-containment'
import {
  isRelativePluginLspCommand,
  stripLeadingDotSlash,
  toPluginLspServerDescriptor
} from '../../../shared/plugins/contributions/plugin-lsp-server-contribution'
import type { PluginChangeEvent } from '../../../shared/plugins/events/plugin-change-event'
import {
  peekLoadedRuntimeLspSupervisor,
  type RuntimeLspSupervisorOwner
} from '../../runtime/lsp/runtime-lsp-supervisor-handle'
import { resolveContainedPluginArtifact } from '../artifacts/plugin-contained-artifact'
import {
  isInvalidDiscoveredPlugin,
  type DiscoveredPlugin,
  type ValidDiscoveredPlugin
} from '../discovery/plugin-discovery'
import { onPluginRemoved } from '../installation/plugin-removal-events'

type PluginSource = {
  whenReady(): Promise<void>
  onChanged(listener: (event: PluginChangeEvent) => void): () => void
  getDiscovered(): readonly DiscoveredPlugin[]
  isApprovedPlugin(plugin: ValidDiscoveredPlugin): boolean
}

async function resolvePluginLspCommand(
  pluginRootDir: string,
  command: string
): Promise<string | null> {
  if (!isRelativePluginLspCommand(command)) {
    return command
  }
  const relativePath = stripLeadingDotSlash(command)
  try {
    return await resolveContainedPluginArtifact(pluginRootDir, relativePath)
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : null
    if (code !== 'ENOENT') {
      return null
    }
    const lexicalRoot = resolve(pluginRootDir)
    const lexicalTarget = resolve(lexicalRoot, ...relativePath.split(/[\\/]/))
    return pathInsidePluginRoot(lexicalRoot, lexicalTarget) !== null ? lexicalTarget : null
  }
}

/** Collects `LspServerDescriptor` entries contributed by approved, enabled plugins. */
export async function collectPluginLspDescriptors(
  service: Pick<PluginSource, 'getDiscovered' | 'isApprovedPlugin'>,
  log: (message: string) => void = console.warn
): Promise<Map<string, LspServerDescriptor[]>> {
  const byPlugin = new Map<string, LspServerDescriptor[]>()
  for (const plugin of service.getDiscovered()) {
    if (isInvalidDiscoveredPlugin(plugin) || !service.isApprovedPlugin(plugin)) {
      continue
    }
    const entries = plugin.manifest.contributes.lspServers
    if (entries.length === 0) {
      continue
    }
    const descriptors: LspServerDescriptor[] = []
    for (const contribution of entries) {
      const resolvedCommand = await resolvePluginLspCommand(plugin.rootDir, contribution.command)
      if (resolvedCommand === null) {
        log(
          `[lsp] ignoring plugin ${plugin.pluginKey} server "${contribution.id}": unsafe command path`
        )
        continue
      }
      descriptors.push(toPluginLspServerDescriptor(plugin.pluginKey, contribution, resolvedCommand))
    }
    if (descriptors.length > 0) {
      byPlugin.set(plugin.pluginKey, descriptors)
    }
  }
  return byPlugin
}

function serializeDescriptors(
  byPlugin: ReadonlyMap<string, readonly LspServerDescriptor[]>
): string {
  return JSON.stringify(
    [...byPlugin.entries()].sort(([left], [right]) => left.localeCompare(right))
  )
}

/** Syncs `contributes.lspServers` into `LspDescriptorRegistry` whenever plugin state changes. */
export function installPluginLspServerSync(
  service: PluginSource,
  runtime: RuntimeLspSupervisorOwner,
  log: (message: string) => void = console.warn
): () => void {
  let running = false
  let again = false
  let settled: string | null = null

  const sync = async (): Promise<void> => {
    if (running) {
      again = true
      return
    }
    running = true
    try {
      do {
        again = false
        await service.whenReady()
        const descriptors = await collectPluginLspDescriptors(service, log)
        const snapshot = serializeDescriptors(descriptors)
        if (snapshot === settled) {
          continue
        }
        if (descriptors.size === 0 && !peekLoadedRuntimeLspSupervisor(runtime)) {
          settled = snapshot
          continue
        }
        const { getRuntimeLspSupervisor } =
          await import('../../runtime/lsp/runtime-lsp-supervisor-registry')
        getRuntimeLspSupervisor(runtime).registry.setPluginDescriptors(descriptors)
        settled = snapshot
      } while (again)
    } catch (error) {
      log(`[lsp] could not sync plugin servers: ${String(error)}`)
    } finally {
      running = false
    }
  }

  const stopChanges = service.onChanged((event) => {
    if (event.contentPacksChanged) {
      void sync()
    }
  })
  const stopRemovals = onPluginRemoved(() => void sync())
  if (service.getDiscovered().length > 0) {
    void sync()
  }
  return () => {
    stopChanges()
    stopRemovals()
  }
}
