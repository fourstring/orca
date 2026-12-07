export type BuildComparableEditorFileKeyArgs = {
  environmentId?: string | null
  hostId?: string | null
  filePath: string
  platform?: NodeJS.Platform
}

function isCaseInsensitiveFilePath(filePath: string, platform?: NodeJS.Platform): boolean {
  return (
    platform === 'win32' ||
    platform === 'darwin' ||
    /^[A-Za-z]:[\\/]/.test(filePath) ||
    filePath.startsWith('\\\\')
  )
}

function normalizeComparableEditorPath(filePath: string, platform?: NodeJS.Platform): string {
  const slashed = filePath.replace(/\\/g, '/')
  // Preserve leading UNC `//host/share` prefix while collapsing all other consecutive slashes.
  const isUnc = /^\/\/[^/]/.test(slashed)
  const collapsed = isUnc
    ? `//${slashed.slice(2).replace(/\/+/g, '/')}`
    : slashed.replace(/\/+/g, '/')
  const trimmed =
    collapsed.length > 1 && !/^[A-Za-z]:\/$/.test(collapsed)
      ? collapsed.replace(/\/+$/, '')
      : collapsed
  return isCaseInsensitiveFilePath(filePath, platform) ? trimmed.toLowerCase() : trimmed
}

export function buildComparableEditorFileKey(args: BuildComparableEditorFileKeyArgs): string {
  const scope = args.environmentId || args.hostId || 'local'
  const platform = args.platform ?? (typeof process !== 'undefined' ? process.platform : undefined)
  return `${scope}::${normalizeComparableEditorPath(args.filePath, platform)}`
}
