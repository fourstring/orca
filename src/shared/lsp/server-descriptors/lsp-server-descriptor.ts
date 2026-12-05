import { z } from 'zod'
import { lazyZodSchema } from '../../schema/lazy-zod-schema'

export type LspDiffSnapshotStrategy = 'shadow-sibling' | 'hunk-mapped' | 'disabled'

export type LspServerSource = 'builtin' | 'custom' | 'plugin' | 'workspace'

export type LspCompanionRole = 'primary' | 'companion'

export type LspCommandCandidateSource =
  | 'workspace'
  | 'toolchain'
  | 'system'
  | 'managed'
  | 'custom'
  | 'plugin'

export type LspCommandCandidate = {
  command: string
  args?: readonly string[]
  env?: Readonly<Record<string, string>>
  requiresWorkspaceTrust?: boolean
  source?: LspCommandCandidateSource
}

export type LspWorkspaceTrustPolicyConfig = {
  allowUntrustedStaticMode?: boolean
  disallowedUntrustedArgs?: readonly string[]
  untrustedInitializationOptions?: Readonly<Record<string, unknown>>
  untrustedSettings?: Readonly<Record<string, unknown>>
}

export type LspServerDescriptor = {
  id: string
  displayName: string
  languageIds: readonly string[]
  fileExtensions?: readonly string[]
  rootMarkers: readonly string[]
  singleFileSupport: boolean
  diffSnapshotStrategy: LspDiffSnapshotStrategy
  companionRole?: LspCompanionRole
  heavyweight?: boolean
  commandCandidates: readonly LspCommandCandidate[]
  initializationOptions?: Readonly<Record<string, unknown>>
  defaultSettings?: Readonly<Record<string, unknown>>
  watchedFileGlobs?: readonly string[]
  workspaceTrust?: LspWorkspaceTrustPolicyConfig
  source?: LspServerSource
  pluginId?: string
}

export const LspDiffSnapshotStrategySchema = lazyZodSchema(() =>
  z.enum(['shadow-sibling', 'hunk-mapped', 'disabled'])
)

export const LspServerSourceSchema = lazyZodSchema(() =>
  z.enum(['builtin', 'custom', 'plugin', 'workspace'])
)

export const LspCompanionRoleSchema = lazyZodSchema(() => z.enum(['primary', 'companion']))

export const LspCommandCandidateSourceSchema = lazyZodSchema(() =>
  z.enum(['workspace', 'toolchain', 'system', 'managed', 'custom', 'plugin'])
)

export const LspCommandCandidateSchema = lazyZodSchema(() =>
  z.object({
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    requiresWorkspaceTrust: z.boolean().optional(),
    source: LspCommandCandidateSourceSchema.optional()
  })
)

export const LspWorkspaceTrustPolicyConfigSchema = lazyZodSchema(() =>
  z.object({
    allowUntrustedStaticMode: z.boolean().optional(),
    disallowedUntrustedArgs: z.array(z.string()).optional(),
    untrustedInitializationOptions: z.record(z.string(), z.unknown()).optional(),
    untrustedSettings: z.record(z.string(), z.unknown()).optional()
  })
)

export const LspServerDescriptorSchema = lazyZodSchema(() =>
  z.object({
    id: z.string().min(1),
    displayName: z.string().min(1),
    languageIds: z.array(z.string().min(1)).min(1),
    fileExtensions: z.array(z.string().min(1)).optional(),
    rootMarkers: z.array(z.string().min(1)),
    singleFileSupport: z.boolean(),
    diffSnapshotStrategy: LspDiffSnapshotStrategySchema,
    companionRole: LspCompanionRoleSchema.optional(),
    heavyweight: z.boolean().optional(),
    commandCandidates: z.array(LspCommandCandidateSchema).min(1),
    initializationOptions: z.record(z.string(), z.unknown()).optional(),
    defaultSettings: z.record(z.string(), z.unknown()).optional(),
    watchedFileGlobs: z.array(z.string().min(1)).optional(),
    workspaceTrust: LspWorkspaceTrustPolicyConfigSchema.optional(),
    source: LspServerSourceSchema.optional(),
    pluginId: z.string().min(1).optional()
  })
)

/**
 * Permissive config schema for user `customLspServers` entries and plugin `lspServers`
 * contributions, allowing shorthand `command`/`args`/`env` alongside `commandCandidates`.
 */
export const CustomLspServerConfigSchema = lazyZodSchema(() =>
  z
    .object({
      id: z.string().min(1),
      displayName: z.string().min(1).optional(),
      enabled: z.boolean().optional(),
      languageIds: z.array(z.string().min(1)).min(1).optional(),
      fileExtensions: z.array(z.string().min(1)).optional(),
      rootMarkers: z.array(z.string().min(1)).optional(),
      singleFileSupport: z.boolean().optional(),
      diffSnapshotStrategy: LspDiffSnapshotStrategySchema.optional(),
      companionRole: LspCompanionRoleSchema.optional(),
      heavyweight: z.boolean().optional(),
      command: z.string().min(1).optional(),
      args: z.array(z.string()).optional(),
      env: z.record(z.string(), z.string()).optional(),
      requiresWorkspaceTrust: z.boolean().optional(),
      commandCandidates: z.array(LspCommandCandidateSchema).min(1).optional(),
      initializationOptions: z.record(z.string(), z.unknown()).optional(),
      defaultSettings: z.record(z.string(), z.unknown()).optional(),
      watchedFileGlobs: z.array(z.string().min(1)).optional(),
      workspaceTrust: LspWorkspaceTrustPolicyConfigSchema.optional(),
      source: LspServerSourceSchema.optional(),
      pluginId: z.string().min(1).optional()
    })
    .refine(
      (config) =>
        config.enabled === false ||
        (Boolean(config.languageIds?.length) &&
          (Boolean(config.command?.trim()) ||
            (config.commandCandidates !== undefined && config.commandCandidates.length > 0))),
      {
        message:
          'LSP server configuration requires languageIds and command or commandCandidates unless disabled'
      }
    )
)

export type CustomLspServerConfig = z.infer<typeof CustomLspServerConfigSchema>
