import { parseGitRemoteVerboseOutput } from '../../shared/git/remotes/git-remote-identity'

export const INLINE_CHAT_REMOTE_KEY_PREFIX = 'git-remote:'

const ALLOWED_GIT_URL_PROTOCOLS = new Set([
  'http:',
  'https:',
  'ssh:',
  'git:',
  'git+ssh:',
  'git+http:',
  'git+https:'
])

const REJECTED_SINGLE_COLON_SCHEMES = new Set([
  'about',
  'blob',
  'data',
  'file',
  'ftp',
  'ftps',
  'git',
  'http',
  'https',
  'javascript',
  'mailto',
  'ssh',
  'urn'
])

const URL_SCHEME_RE = /^([a-z][a-z0-9+.-]*):\/\//i
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/
const GIT_SUFFIX_RE = /\.git$/i

function containsWhitespaceOrControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x20 || code === 0x7f) {
      return true
    }
  }
  return false
}

function normalizeRemotePath(rawPath: string): string | null {
  if (!rawPath || rawPath.includes('@') || rawPath.includes('\\')) {
    return null
  }
  const normalized = rawPath
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(GIT_SUFFIX_RE, '')
    .replace(/\/+$/, '')
  return normalized.length > 0 ? normalized : null
}

function normalizeIpv6Host(bracketedHost: string): string | null {
  try {
    const parsed = new URL(`ssh://${bracketedHost}/`)
    const hostname = parsed.hostname.toLowerCase()
    return hostname.startsWith('[') && hostname.endsWith(']') ? hostname : null
  } catch {
    return null
  }
}

function stripScpUserinfo(trimmed: string): { rest: string; hadUserinfo: boolean } {
  if (trimmed.startsWith('[')) {
    return { rest: trimmed, hadUserinfo: false }
  }
  const slashIndex = trimmed.indexOf('/')
  const backslashIndex = trimmed.indexOf('\\')
  let boundary = trimmed.length
  if (slashIndex !== -1) {
    boundary = Math.min(boundary, slashIndex)
  }
  if (backslashIndex !== -1) {
    boundary = Math.min(boundary, backslashIndex)
  }
  const atIndex = trimmed.lastIndexOf('@', boundary - 1)
  if (atIndex === -1) {
    return { rest: trimmed, hadUserinfo: false }
  }
  return { rest: trimmed.slice(atIndex + 1), hadUserinfo: true }
}

function parseScpRemote(trimmed: string): { host: string; path: string } | null {
  if (WINDOWS_DRIVE_PREFIX_RE.test(trimmed)) {
    return null
  }
  const { rest, hadUserinfo } = stripScpUserinfo(trimmed)
  if (!rest) {
    return null
  }

  let host: string
  let rawPath: string
  if (rest.startsWith('[')) {
    const closeBracket = rest.indexOf(']')
    if (closeBracket <= 1 || rest[closeBracket + 1] !== ':') {
      return null
    }
    const ipv6 = normalizeIpv6Host(rest.slice(0, closeBracket + 1))
    if (!ipv6) {
      return null
    }
    host = ipv6
    rawPath = rest.slice(closeBracket + 2)
  } else {
    const colonIndex = rest.indexOf(':')
    if (colonIndex <= 0) {
      return null
    }
    const rawHost = rest.slice(0, colonIndex)
    // Git treats a colon as SCP syntax only when no path separator precedes it.
    if (
      rawHost.includes('/') ||
      rawHost.includes('\\') ||
      rawHost.includes('@') ||
      rawHost.includes('[') ||
      rawHost.includes(']')
    ) {
      return null
    }
    const lowerHost = rawHost.toLowerCase()
    if (!hadUserinfo && REJECTED_SINGLE_COLON_SCHEMES.has(lowerHost)) {
      return null
    }
    host = lowerHost
    rawPath = rest.slice(colonIndex + 1)
  }

  const normalizedPath = normalizeRemotePath(rawPath)
  if (!normalizedPath || host.includes('@')) {
    return null
  }
  return { host, path: normalizedPath }
}

function parseStandardUrlRemote(trimmed: string): { host: string; path: string } | null {
  const schemeMatch = URL_SCHEME_RE.exec(trimmed)
  if (!schemeMatch || !ALLOWED_GIT_URL_PROTOCOLS.has(`${schemeMatch[1].toLowerCase()}:`)) {
    return null
  }
  try {
    const parsed = new URL(trimmed)
    const host = parsed.hostname.trim().toLowerCase()
    if (!host || host.includes('@') || host.includes('/') || host.includes('\\')) {
      return null
    }
    const path = normalizeRemotePath(parsed.pathname)
    return path ? { host, path } : null
  } catch {
    return null
  }
}

/**
 * Normalize a single Git remote URL into canonical `git-remote:<host>/<path>` form,
 * returning null for local filesystem paths, `file:` URLs, credentials in host/path, or malformed values.
 */
export function normalizeInlineChatRemoteKey(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim()
  if (!trimmed || containsWhitespaceOrControlChar(trimmed)) {
    return null
  }
  const parsed = trimmed.includes('://') ? parseStandardUrlRemote(trimmed) : parseScpRemote(trimmed)
  return parsed ? `${INLINE_CHAT_REMOTE_KEY_PREFIX}${parsed.host}/${parsed.path}` : null
}

/** Extract all unique, deterministically sorted `git-remote:<host>/<path>` keys from `git remote -v` output. */
export function extractInlineChatRemoteKeys(remoteVerboseStdout: string): string[] {
  const keys = new Set<string>()
  for (const entry of parseGitRemoteVerboseOutput(remoteVerboseStdout)) {
    const remoteKey = normalizeInlineChatRemoteKey(entry.url)
    if (remoteKey) {
      keys.add(remoteKey)
    }
  }
  return [...keys].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
}
