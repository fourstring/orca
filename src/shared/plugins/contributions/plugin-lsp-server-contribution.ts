import { z } from 'zod'
import { BOT_TOOL_ENV_NAME_PATTERN } from '../../bot-tools'
import {
  LspCompanionRoleSchema,
  LspDiffSnapshotStrategySchema,
  type LspServerDescriptor
} from '../../lsp/server-descriptors/lsp-server-descriptor'
import { lazyZodSchema } from '../../schema/lazy-zod-schema'
import { isReservedPluginName } from '../installation/plugin-id-format'
import { isSafePluginRelativePath } from '../installation/plugin-path-safety'
import { safePluginDisplayText } from '../manifest/plugin-display-text'
import { pluginIdSchema } from '../manifest/plugin-manifest-fields'
import { pluginFieldDoc } from '../manifest/plugin-schema-field-docs'
import { pluginFileExtensionSchema } from './plugin-file-match'

/** First release that reads `contributes.lspServers`. */
export const PLUGIN_LSP_SERVERS_SINCE = '1.4.277'
const SINCE = PLUGIN_LSP_SERVERS_SINCE

export const PLUGIN_LSP_SERVER_LIMIT = 16

const SHELL_METACHAR_OR_SPACE_RE = /[;&|`$><*?~(){}[\]!'"\s]/
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/

const oneLineText = (max: number) =>
  z
    .string()
    .max(max)
    .refine((value) => !value.includes('\0') && !/[\r\n]/.test(value), 'must be one line')

export function isRelativePluginLspCommand(command: string): boolean {
  return command.includes('/') || command.includes('\\') || command.startsWith('.')
}

export function stripLeadingDotSlash(command: string): string {
  return command.startsWith('./') || command.startsWith('.\\') ? command.slice(2) : command
}

export function isSafePluginLspCommand(value: string): boolean {
  if (
    value.length === 0 ||
    value.length > 1024 ||
    value.trim() !== value ||
    /[\0\r\n]/.test(value) ||
    SHELL_METACHAR_OR_SPACE_RE.test(value)
  ) {
    return false
  }
  if (value.startsWith('/') || value.startsWith('\\') || WINDOWS_DRIVE_PREFIX_RE.test(value)) {
    return false
  }
  const normalized = isRelativePluginLspCommand(value) ? stripLeadingDotSlash(value) : value
  return isSafePluginRelativePath(normalized)
}

const safeRelativeOrMarker = (max: number, message: string) =>
  oneLineText(max).refine(
    (value) => value.length > 0 && value.trim() === value && !value.split(/[\\/]/).includes('..'),
    message
  )

const safeRecordKey = lazyZodSchema(() =>
  z
    .string()
    .min(1)
    .max(128)
    .refine((key) => !isReservedPluginName(key), 'must not be a reserved key')
)

const lspLanguageIdSchema = lazyZodSchema(() =>
  z
    .string()
    .min(1)
    .max(64)
    .refine(
      (value) => value.trim() === value && !/[\0\r\n\s]/.test(value),
      'must be a non-empty language id'
    )
)

export const pluginLspServerContributionSchema = lazyZodSchema(() =>
  z
    .object({
      id: pluginIdSchema.meta(
        pluginFieldDoc(
          'Language server id, unique in this plugin, kebab-case. The reserved names `constructor` and `prototype` are refused.',
          SINCE,
          ['gleam-lsp']
        )
      ),
      displayName: safePluginDisplayText(z.string().min(1).max(128))
        .optional()
        .meta(pluginFieldDoc('Label shown in diagnostics and LSP status.', SINCE, ['Gleam LSP'])),
      languageIds: z
        .array(lspLanguageIdSchema)
        .min(1)
        .max(32)
        .meta(pluginFieldDoc('Language ids this server handles.', SINCE, [['gleam']])),
      fileExtensions: z
        .array(pluginFileExtensionSchema)
        .max(32)
        .optional()
        .meta(
          pluginFieldDoc(
            'Optional file extensions with leading dot for language-agnostic routing.',
            SINCE,
            [['.gleam']]
          )
        ),
      command: oneLineText(1024)
        .refine(
          isSafePluginLspCommand,
          'must be an executable name or safe plugin-relative path without shell metacharacters'
        )
        .meta(
          pluginFieldDoc(
            'Executable on PATH or relative path inside the plugin directory; shell metacharacters and `..` traversal are refused.',
            SINCE,
            ['gleam']
          )
        ),
      args: z
        .array(oneLineText(4096))
        .max(64)
        .optional()
        .meta(pluginFieldDoc('Arguments passed to `command`.', SINCE, [['lsp']])),
      env: z
        .record(z.string().regex(BOT_TOOL_ENV_NAME_PATTERN), oneLineText(4096))
        .optional()
        .meta(pluginFieldDoc('Environment variables for `command`; nothing secret.', SINCE)),
      rootMarkers: z
        .array(safeRelativeOrMarker(256, 'must not contain path traversal'))
        .max(32)
        .optional()
        .meta(
          pluginFieldDoc(
            'Files or directories that identify a project root. Defaults to `[]`.',
            SINCE,
            [['gleam.toml', '.git']]
          )
        ),
      singleFileSupport: z
        .boolean()
        .optional()
        .meta(
          pluginFieldDoc(
            'Whether the server can start without matching a root marker. Defaults to `true`.',
            SINCE
          )
        ),
      diffSnapshotStrategy: LspDiffSnapshotStrategySchema.optional().meta(
        pluginFieldDoc(
          'How diff snapshots are sent to the server. Defaults to `shadow-sibling`.',
          SINCE,
          ['shadow-sibling']
        )
      ),
      companionRole: LspCompanionRoleSchema.optional().meta(
        pluginFieldDoc(
          'Whether this server is the `primary` language server or a `companion` (e.g. linter/formatter).',
          SINCE,
          ['primary']
        )
      ),
      heavyweight: z
        .boolean()
        .optional()
        .meta(
          pluginFieldDoc(
            'Whether the server counts toward the heavyweight session pool limit.',
            SINCE
          )
        ),
      initializationOptions: z
        .record(safeRecordKey, z.unknown())
        .optional()
        .meta(pluginFieldDoc('JSON object sent as LSP `initializationOptions`.', SINCE)),
      defaultSettings: z
        .record(safeRecordKey, z.unknown())
        .optional()
        .meta(pluginFieldDoc('Default LSP `workspace/configuration` settings object.', SINCE)),
      watchedFileGlobs: z
        .array(safeRelativeOrMarker(256, 'must not contain path traversal'))
        .max(32)
        .optional()
        .meta(
          pluginFieldDoc(
            'Relative glob patterns whose file changes trigger LSP notifications.',
            SINCE
          )
        )
    })
    .strict()
    .meta({
      id: 'LspServerContribution',
      description:
        'A language server Orca launches on the host for matching files. Requires the `declarative` execution profile or higher.'
    })
)

export type PluginLspServerContribution = z.infer<typeof pluginLspServerContributionSchema>

/** Converts a validated manifest `lspServers` contribution into a runtime `LspServerDescriptor`. */
export function toPluginLspServerDescriptor(
  pluginId: string,
  contribution: PluginLspServerContribution,
  resolvedCommand?: string
): LspServerDescriptor {
  return {
    id: contribution.id,
    displayName: contribution.displayName ?? contribution.id,
    languageIds: [...contribution.languageIds],
    ...(contribution.fileExtensions ? { fileExtensions: [...contribution.fileExtensions] } : {}),
    rootMarkers: [...(contribution.rootMarkers ?? [])],
    singleFileSupport: contribution.singleFileSupport ?? true,
    diffSnapshotStrategy: contribution.diffSnapshotStrategy ?? 'shadow-sibling',
    ...(contribution.companionRole ? { companionRole: contribution.companionRole } : {}),
    ...(contribution.heavyweight !== undefined ? { heavyweight: contribution.heavyweight } : {}),
    commandCandidates: [
      {
        command: resolvedCommand ?? contribution.command,
        ...(contribution.args ? { args: [...contribution.args] } : {}),
        ...(contribution.env ? { env: { ...contribution.env } } : {}),
        source: 'plugin'
      }
    ],
    ...(contribution.initializationOptions
      ? { initializationOptions: { ...contribution.initializationOptions } }
      : {}),
    ...(contribution.defaultSettings
      ? { defaultSettings: { ...contribution.defaultSettings } }
      : {}),
    ...(contribution.watchedFileGlobs
      ? { watchedFileGlobs: [...contribution.watchedFileGlobs] }
      : {}),
    source: 'plugin',
    pluginId
  }
}

/** Display summary for UI lists and contribution summaries. */
export function pluginLspServerListing(contribution: PluginLspServerContribution): {
  name: string
  detail: string
} {
  const commandLine = contribution.args?.length
    ? `${contribution.command} ${contribution.args.join(' ')}`
    : contribution.command
  return {
    name: contribution.displayName ?? contribution.id,
    detail: `${contribution.languageIds.join(', ')} · ${commandLine}`
  }
}
