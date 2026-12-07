import type {
  CustomLspServerConfig,
  LspCommandCandidate,
  LspCommandCandidateSource,
  LspServerDescriptor
} from '../../../../shared/lsp/server-descriptors/lsp-server-descriptor'

function isDescriptorMap(
  value: ReadonlyMap<string, readonly LspServerDescriptor[]> | readonly LspServerDescriptor[]
): value is ReadonlyMap<string, readonly LspServerDescriptor[]> {
  return value instanceof Map
}

export function groupPluginDescriptorsByPluginId(
  descriptorsOrMap:
    | ReadonlyMap<string, readonly LspServerDescriptor[]>
    | readonly LspServerDescriptor[]
): Map<string, LspServerDescriptor[]> {
  const grouped = new Map<string, LspServerDescriptor[]>()
  if (isDescriptorMap(descriptorsOrMap)) {
    for (const [pluginId, descriptors] of descriptorsOrMap) {
      if (descriptors.length > 0) {
        grouped.set(
          pluginId,
          descriptors.map((descriptor) => ({ ...descriptor, source: 'plugin', pluginId }))
        )
      }
    }
    return grouped
  }
  for (const descriptor of descriptorsOrMap) {
    const pluginId = descriptor.pluginId ?? 'plugin'
    const list = grouped.get(pluginId) ?? []
    list.push({ ...descriptor, source: 'plugin', pluginId })
    grouped.set(pluginId, list)
  }
  return grouped
}

export type NormalizeCustomLspConfigOptions = {
  workspaceScoped?: boolean
}

export function lockDownWorkspaceScopedDescriptor(
  descriptor: LspServerDescriptor
): LspServerDescriptor {
  return {
    ...descriptor,
    source: 'workspace',
    workspaceTrust: { allowUntrustedStaticMode: false },
    commandCandidates: descriptor.commandCandidates.map((candidate) => ({
      ...candidate,
      source: 'workspace',
      requiresWorkspaceTrust: true
    }))
  }
}

export function normalizeCustomLspServerConfig(
  config: CustomLspServerConfig,
  options: NormalizeCustomLspConfigOptions = {}
): LspServerDescriptor | null {
  if (config.enabled === false || !config.languageIds || config.languageIds.length === 0) {
    return null
  }
  const isWorkspaceScoped = Boolean(options.workspaceScoped) || config.source === 'workspace'
  const defaultCandidateSource: LspCommandCandidateSource = isWorkspaceScoped
    ? 'workspace'
    : config.source === 'plugin'
      ? 'plugin'
      : 'custom'

  const candidates: LspCommandCandidate[] =
    config.commandCandidates && config.commandCandidates.length > 0
      ? config.commandCandidates.map((candidate) => ({
          ...candidate,
          requiresWorkspaceTrust: isWorkspaceScoped ? true : candidate.requiresWorkspaceTrust,
          source: isWorkspaceScoped ? 'workspace' : (candidate.source ?? defaultCandidateSource)
        }))
      : config.command?.trim()
        ? [
            {
              command: config.command.trim(),
              ...(config.args ? { args: [...config.args] } : {}),
              ...(config.env ? { env: { ...config.env } } : {}),
              requiresWorkspaceTrust: isWorkspaceScoped
                ? true
                : (config.requiresWorkspaceTrust ?? false),
              source: defaultCandidateSource
            }
          ]
        : []

  if (candidates.length === 0) {
    return null
  }

  const normalized: LspServerDescriptor = {
    id: config.id,
    displayName: config.displayName ?? config.id,
    languageIds: [...config.languageIds],
    ...(config.fileExtensions ? { fileExtensions: [...config.fileExtensions] } : {}),
    rootMarkers: config.rootMarkers ? [...config.rootMarkers] : [],
    singleFileSupport: config.singleFileSupport ?? true,
    diffSnapshotStrategy: config.diffSnapshotStrategy ?? 'shadow-sibling',
    companionRole: config.companionRole ?? 'primary',
    heavyweight: config.heavyweight ?? false,
    commandCandidates: candidates,
    ...(config.initializationOptions
      ? { initializationOptions: { ...config.initializationOptions } }
      : {}),
    ...(config.defaultSettings ? { defaultSettings: { ...config.defaultSettings } } : {}),
    ...(config.watchedFileGlobs ? { watchedFileGlobs: [...config.watchedFileGlobs] } : {}),
    ...(!isWorkspaceScoped && config.workspaceTrust
      ? { workspaceTrust: { ...config.workspaceTrust } }
      : {}),
    source: isWorkspaceScoped ? 'workspace' : (config.source ?? 'custom'),
    ...(config.pluginId ? { pluginId: config.pluginId } : {})
  }
  return isWorkspaceScoped ? lockDownWorkspaceScopedDescriptor(normalized) : normalized
}

export function partitionCustomLspServerConfigs(
  configs: readonly CustomLspServerConfig[],
  options: NormalizeCustomLspConfigOptions = {}
): { descriptors: LspServerDescriptor[]; disabledIds: Set<string> } {
  const descriptors: LspServerDescriptor[] = []
  const disabledIds = new Set<string>()
  for (const config of configs) {
    if (config.enabled === false) {
      disabledIds.add(config.id)
      continue
    }
    const descriptor = normalizeCustomLspServerConfig(config, options)
    if (descriptor) {
      disabledIds.delete(descriptor.id)
      descriptors.push(descriptor)
    }
  }
  return { descriptors, disabledIds }
}

export function descriptorSourcePriority(source: LspServerDescriptor['source']): number {
  switch (source) {
    case 'workspace':
      return 4
    case 'custom':
      return 3
    case 'plugin':
      return 2
    case 'builtin':
    case undefined:
      return 1
  }
}

export function descriptorMatchesDocument(
  descriptor: LspServerDescriptor,
  normalizedLanguageId: string,
  normalizedExtension: string
): boolean {
  const explicitExtensionMatch =
    Boolean(normalizedExtension) &&
    Boolean(descriptor.fileExtensions && descriptor.fileExtensions.length > 0) &&
    descriptor.fileExtensions!.some((ext) => {
      const clean = ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`
      return clean === normalizedExtension
    })
  const languageMatch = descriptor.languageIds.some((id) => {
    const lower = id.toLowerCase()
    return lower === normalizedLanguageId || lower === '*'
  })
  if (!languageMatch) {
    return explicitExtensionMatch
  }
  if (
    !descriptor.fileExtensions ||
    descriptor.fileExtensions.length === 0 ||
    !normalizedExtension
  ) {
    return true
  }
  if (
    descriptor.languageIds.some((id) => id.toLowerCase() === normalizedLanguageId && id !== '*')
  ) {
    return true
  }
  return explicitExtensionMatch
}

export function watchedGlobMatchesRelativePath(glob: string, relativePosixPath: string): boolean {
  const normalizedGlob = glob.replace(/\\/g, '/').replace(/^\.\//, '')
  let pattern = ''
  for (let i = 0; i < normalizedGlob.length; i += 1) {
    const ch = normalizedGlob[i]
    if (ch === '*' && normalizedGlob[i + 1] === '*') {
      if (normalizedGlob[i + 2] === '/') {
        pattern += '(?:.*/)?'
        i += 2
      } else {
        pattern += '.*'
        i += 1
      }
    } else if (ch === '*') {
      pattern += '[^/]*'
    } else if (ch === '?') {
      pattern += '[^/]'
    } else if (ch === '{') {
      const close = normalizedGlob.indexOf('}', i + 1)
      if (close !== -1) {
        const alts = normalizedGlob
          .slice(i + 1, close)
          .split(',')
          .map((part) => part.replace(/[.+^$()|[\]\\]/g, '\\$&'))
        pattern += `(?:${alts.join('|')})`
        i = close
      } else {
        pattern += '\\{'
      }
    } else if ('.+^$()|[]\\'.includes(ch)) {
      pattern += `\\${ch}`
    } else {
      pattern += ch
    }
  }
  return new RegExp(`^${pattern}$`).test(relativePosixPath)
}

export function setCustomDescriptorsMap(
  descriptors: readonly LspServerDescriptor[]
): Map<string, LspServerDescriptor> {
  return new Map(
    descriptors.map((descriptor) => [
      descriptor.id,
      { ...descriptor, source: descriptor.source ?? 'custom' }
    ])
  )
}

export function sortResolvedDescriptors(
  descriptors: readonly LspServerDescriptor[]
): LspServerDescriptor[] {
  return [...descriptors].sort((left, right) => {
    const leftCompanion = left.companionRole === 'companion' ? 1 : 0
    const rightCompanion = right.companionRole === 'companion' ? 1 : 0
    if (leftCompanion !== rightCompanion) {
      return leftCompanion - rightCompanion
    }
    return left.id.localeCompare(right.id)
  })
}
