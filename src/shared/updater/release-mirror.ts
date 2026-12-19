import {
  normalizeNodeDistMirrorUrl,
  type NodeDistMirrorRefusal,
  type NodeDistMirrorValidationResult
} from '../node-runtime/node-dist-mirror'

/** Environment variable for headless servers (orcad) and corporate deployments. */
export const GITHUB_RELEASE_MIRROR_ENV_KEYS = ['ORCA_GITHUB_RELEASE_MIRROR'] as const

export const DEFAULT_GITHUB_RELEASE_HOST_BASE = 'https://github.com'

export type GithubReleaseMirrorRefusal = NodeDistMirrorRefusal
export type GithubReleaseMirrorValidationResult = NodeDistMirrorValidationResult

/** An http(s) prefix URL with no credentials, query, fragment, or trailing slash; empty means direct GitHub. */
export function normalizeGithubReleaseMirrorUrl(
  value: unknown
): GithubReleaseMirrorValidationResult {
  return normalizeNodeDistMirrorUrl(value)
}

/** First valid mirror among the persisted setting and environment variables; null means direct GitHub. */
export function resolveGithubReleaseMirrorUrl(
  setting: string | undefined,
  env: Record<string, string | undefined>
): string | null {
  for (const candidate of [setting, ...GITHUB_RELEASE_MIRROR_ENV_KEYS.map((key) => env[key])]) {
    const normalized = normalizeGithubReleaseMirrorUrl(candidate)
    if (normalized.ok && normalized.value) {
      return normalized.value
    }
  }
  return null
}

function resolveReleaseHostBase(mirror?: string | null): string {
  const normalized = normalizeGithubReleaseMirrorUrl(mirror)
  return normalized.ok && normalized.value ? normalized.value : DEFAULT_GITHUB_RELEASE_HOST_BASE
}

export function getGithubReleasesBaseUrl(repo: string, mirror?: string | null): string {
  return `${resolveReleaseHostBase(mirror)}/${repo}/releases`
}

export function getGithubReleaseAtomFeedUrl(repo: string, mirror?: string | null): string {
  return `${getGithubReleasesBaseUrl(repo, mirror)}.atom`
}

export function getGithubReleaseLatestUrl(repo: string, mirror?: string | null): string {
  return `${getGithubReleasesBaseUrl(repo, mirror)}/latest`
}

export function getGithubReleaseLatestDownloadUrl(repo: string, mirror?: string | null): string {
  return `${getGithubReleasesBaseUrl(repo, mirror)}/latest/download`
}

export function getGithubReleaseTagUrl(repo: string, tag: string, mirror?: string | null): string {
  return `${getGithubReleasesBaseUrl(repo, mirror)}/tag/${encodeURIComponent(tag)}`
}

export function getGithubReleaseDownloadUrl(
  repo: string,
  tag: string,
  mirror?: string | null
): string {
  return `${getGithubReleasesBaseUrl(repo, mirror)}/download/${encodeURIComponent(tag)}`
}

/**
 * Extracts a release tag from a `releases/latest` redirect Location header.
 * Supports rewritten mirror Locations (`PREFIX/<repo>/releases/tag/<tag>`), unprefixed mirror paths
 * (`/<repo>/releases/tag/<tag>`), and verbatim upstream GitHub Locations when a mirror is active.
 */
export function extractReleaseTagFromRedirectLocation(
  redirectUrl: string,
  repo: string,
  mirror?: string | null
): string | null {
  const latestUrl = getGithubReleaseLatestUrl(repo, mirror)
  let target: URL
  try {
    target = new URL(redirectUrl, latestUrl)
  } catch {
    return null
  }
  const repoTagPath = `/${repo}/releases/tag/`
  const normalizedMirror = normalizeGithubReleaseMirrorUrl(mirror)
  const activeMirror = normalizedMirror.ok && normalizedMirror.value ? normalizedMirror.value : null

  let rawTag: string | null = null
  if (activeMirror) {
    const mirrorUrl = new URL(activeMirror)
    const mirrorPathPrefix = mirrorUrl.pathname.replace(/\/+$/u, '')
    const prefixedTagPath = `${mirrorPathPrefix}${repoTagPath}`
    if (target.origin === mirrorUrl.origin && target.pathname.startsWith(prefixedTagPath)) {
      rawTag = target.pathname.slice(prefixedTagPath.length)
    } else if (
      target.origin === mirrorUrl.origin &&
      mirrorPathPrefix !== '' &&
      target.pathname.startsWith(repoTagPath)
    ) {
      rawTag = target.pathname.slice(repoTagPath.length)
    } else if (
      target.origin === DEFAULT_GITHUB_RELEASE_HOST_BASE &&
      target.pathname.startsWith(repoTagPath)
    ) {
      rawTag = target.pathname.slice(repoTagPath.length)
    }
  } else if (
    target.origin === DEFAULT_GITHUB_RELEASE_HOST_BASE &&
    target.pathname.startsWith(repoTagPath)
  ) {
    rawTag = target.pathname.slice(repoTagPath.length)
  }

  if (!rawTag || rawTag.includes('/')) {
    return null
  }
  try {
    return decodeURIComponent(rawTag)
  } catch {
    return null
  }
}
