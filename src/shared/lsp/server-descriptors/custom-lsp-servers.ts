import { z } from 'zod'
import { lazyZodSchema } from '../../schema/lazy-zod-schema'
import { CustomLspServerConfigSchema, type CustomLspServerConfig } from './lsp-server-descriptor'

export const CUSTOM_LSP_SERVERS_MAX = 64

export type CustomLspGlobalSettings = {
  /** User-configured global stdio LSP servers merged with builtins and plugins. */
  customLspServers?: CustomLspServerConfig[]
}

export const CustomLspServersSchema = lazyZodSchema(() =>
  z.array(CustomLspServerConfigSchema).max(CUSTOM_LSP_SERVERS_MAX)
)

export const CustomLspConfigFileSchema = lazyZodSchema(() =>
  z.union([
    CustomLspServersSchema,
    z.object({
      lspServers: CustomLspServersSchema.optional(),
      customLspServers: CustomLspServersSchema.optional()
    })
  ])
)

function sanitizeStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined
  }
  const items = value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
  return items.length > 0 ? items : undefined
}

function sanitizeOptionalArgs(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined
  }
  return value.filter((item): item is string => typeof item === 'string')
}

function toPlainObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null
  }
  return Object.fromEntries(Object.entries(value))
}

function sanitizeRawConfigEntry(raw: unknown): unknown {
  const candidate = toPlainObject(raw)
  if (!candidate) {
    return null
  }
  if (typeof candidate.id === 'string') {
    candidate.id = candidate.id.trim()
  }
  if (typeof candidate.displayName === 'string') {
    const trimmed = candidate.displayName.trim()
    if (trimmed) {
      candidate.displayName = trimmed
    } else {
      delete candidate.displayName
    }
  }
  if (typeof candidate.command === 'string') {
    const trimmed = candidate.command.trim()
    if (trimmed) {
      candidate.command = trimmed
    } else {
      delete candidate.command
    }
  }
  const languageIds = sanitizeStringList(candidate.languageIds)
  if (languageIds) {
    candidate.languageIds = languageIds
  }
  const args = sanitizeOptionalArgs(candidate.args)
  if (args !== undefined) {
    candidate.args = args
  }
  const fileExtensions = sanitizeStringList(candidate.fileExtensions)
  if (fileExtensions) {
    candidate.fileExtensions = fileExtensions
  } else if ('fileExtensions' in candidate) {
    delete candidate.fileExtensions
  }
  const rootMarkers = sanitizeStringList(candidate.rootMarkers)
  if (rootMarkers) {
    candidate.rootMarkers = rootMarkers
  } else if ('rootMarkers' in candidate) {
    delete candidate.rootMarkers
  }
  const watchedFileGlobs = sanitizeStringList(candidate.watchedFileGlobs)
  if (watchedFileGlobs) {
    candidate.watchedFileGlobs = watchedFileGlobs
  } else if ('watchedFileGlobs' in candidate) {
    delete candidate.watchedFileGlobs
  }
  return candidate
}

/** Normalizes and deduplicates custom LSP server entries by id, discarding malformed items. */
export function normalizeCustomLspServers(input: unknown): CustomLspServerConfig[] {
  if (!Array.isArray(input)) {
    return []
  }
  const byId = new Map<string, CustomLspServerConfig>()
  for (const raw of input) {
    const parsed = CustomLspServerConfigSchema.safeParse(sanitizeRawConfigEntry(raw))
    if (!parsed.success) {
      continue
    }
    byId.set(parsed.data.id, parsed.data)
    if (byId.size >= CUSTOM_LSP_SERVERS_MAX) {
      break
    }
  }
  return [...byId.values()]
}

/** Parses `.orca/lsp.json` content (`[...]`, `{ lspServers: [...] }`, or `{ customLspServers: [...] }`). */
export function parseCustomLspConfigFile(rawJson: unknown): CustomLspServerConfig[] {
  if (Array.isArray(rawJson)) {
    return normalizeCustomLspServers(rawJson)
  }
  const record = toPlainObject(rawJson)
  if (!record) {
    return []
  }
  const combined = [
    ...(Array.isArray(record.lspServers) ? record.lspServers : []),
    ...(Array.isArray(record.customLspServers) ? record.customLspServers : [])
  ]
  return normalizeCustomLspServers(combined)
}
