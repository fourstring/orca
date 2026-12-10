import {
  normalizeGitRemoteUrl,
  parseGitRemoteVerboseOutput
} from '../../shared/git/remotes/git-remote-identity'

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

const URL_SCHEME_RE = /^([a-z][a-z0-9+.-]*):\/\//i
const GIT_SUFFIX_RE = /\.git$/i

function hasSupportedRemoteUrlScheme(trimmed: string): boolean {
  const schemeMatch = URL_SCHEME_RE.exec(trimmed)
  if (!schemeMatch) {
    return true
  }
  return ALLOWED_GIT_URL_PROTOCOLS.has(`${schemeMatch[1].toLowerCase()}:`)
}

/**
 * Normalize a single Git remote URL into canonical `git-remote:<host>/<path>` form,
 * returning null for local filesystem paths, `file://` URLs, or malformed values.
 */
export function normalizeInlineChatRemoteKey(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim()
  if (!trimmed || !hasSupportedRemoteUrlScheme(trimmed)) {
    return null
  }
  const canonical = normalizeGitRemoteUrl(trimmed)
  if (!canonical) {
    return null
  }
  const slashIndex = canonical.indexOf('/')
  if (slashIndex <= 0 || slashIndex === canonical.length - 1) {
    return null
  }
  const host = canonical.slice(0, slashIndex)
  const rawPath = canonical.slice(slashIndex + 1)
  const normalizedPath = rawPath.replace(GIT_SUFFIX_RE, '').replace(/\/+$/, '')
  if (!normalizedPath) {
    return null
  }
  return `${INLINE_CHAT_REMOTE_KEY_PREFIX}${host}/${normalizedPath}`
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
