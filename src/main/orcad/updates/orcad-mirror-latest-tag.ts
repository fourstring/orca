import { MAIN_RELEASE_REPO } from '../../../shared/updater/release-channel'
import {
  extractReleaseTagFromRedirectLocation,
  getGithubReleasesBaseUrl
} from '../../../shared/updater/release-mirror'
import { configuredGithubReleaseMirror } from '../../updater/releases/release-mirror-setting'

export const ORCAD_UPDATE_RELEASE_BASE_URL_TEST_ENV = 'ORCA_TEST_ORCAD_UPDATE_RELEASE_BASE_URL'

const DEFAULT_RELEASES_BASE_URL = `https://github.com/${MAIN_RELEASE_REPO}/releases`
const FETCH_TIMEOUT_MS = 60_000
const GITHUB_RELEASE_HOSTS = new Set([
  'github.com',
  'release-assets.githubusercontent.com',
  'objects.githubusercontent.com'
])
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

function hasIsolatedProfile(): boolean {
  return Boolean(process.env.ORCA_E2E_USER_DATA_DIR?.trim())
}

export function assertVerifiedReleaseUrl(
  url: URL,
  { fixtureOrigin, mirrorOrigin }: { fixtureOrigin?: string; mirrorOrigin?: string } = {}
): void {
  const allowed = fixtureOrigin
    ? hasIsolatedProfile() &&
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      LOOPBACK_HOSTS.has(url.hostname) &&
      url.origin === fixtureOrigin
    : mirrorOrigin
      ? (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === mirrorOrigin
      : url.protocol === 'https:' && !url.port && GITHUB_RELEASE_HOSTS.has(url.hostname)
  if (!allowed || url.username || url.password) {
    const expected = fixtureOrigin
      ? 'the isolated loopback fixture origin'
      : mirrorOrigin
        ? `the configured GitHub release mirror origin (${mirrorOrigin})`
        : 'a trusted GitHub HTTPS release host'
    throw new Error(`Refusing release URL (${url.protocol}//${url.host}): expected ${expected}.`)
  }
}

export function resolveOrcadReleaseBaseUrl(override?: string): {
  baseUrl: string
  fixtureOrigin?: string
  mirror?: string
  mirrorOrigin?: string
} {
  const trimmed = hasIsolatedProfile()
    ? (override ?? process.env[ORCAD_UPDATE_RELEASE_BASE_URL_TEST_ENV])?.trim()
    : undefined
  if (trimmed) {
    const parsed = new URL(trimmed)
    assertVerifiedReleaseUrl(parsed, { fixtureOrigin: parsed.origin })
    return {
      baseUrl: parsed.toString().replace(/\/+$/, ''),
      fixtureOrigin: parsed.origin
    }
  }
  const mirror = configuredGithubReleaseMirror()
  if (mirror) {
    const mirrorUrl = new URL(mirror)
    assertVerifiedReleaseUrl(mirrorUrl, { mirrorOrigin: mirrorUrl.origin })
    return {
      baseUrl: getGithubReleasesBaseUrl(MAIN_RELEASE_REPO, mirror),
      mirror,
      mirrorOrigin: mirrorUrl.origin
    }
  }
  return { baseUrl: DEFAULT_RELEASES_BASE_URL }
}

/**
 * Resolves the latest release tag from a mirror's `releases/latest` redirect without following
 * unrewritten Locations out to unreachable github.com.
 */
export async function fetchMirroredLatestStableTag(options: {
  baseUrl: string
  mirror: string
  signal?: AbortSignal
  fetcher?: typeof fetch
}): Promise<string | null> {
  const latestUrl = `${options.baseUrl}/latest`
  const timeoutSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS)
  const requestSignal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal
  requestSignal.throwIfAborted()
  const response = await (options.fetcher ?? fetch)(latestUrl, {
    method: 'HEAD',
    redirect: 'manual',
    signal: requestSignal
  })
  await response.body?.cancel().catch(() => undefined)
  options.signal?.throwIfAborted()
  if (response.status === 404) {
    return null
  }
  if (response.status < 300 || response.status >= 400) {
    throw new Error(
      response.ok
        ? `Latest release redirect did not name a tag (${latestUrl}).`
        : `Failed to resolve latest release (HTTP ${response.status}).`
    )
  }
  const location = response.headers.get('location')
  if (!location) {
    throw new Error(`Release server returned redirect ${response.status} without Location.`)
  }
  const tag = extractReleaseTagFromRedirectLocation(location, MAIN_RELEASE_REPO, options.mirror)
  if (!tag) {
    throw new Error(`Latest release redirect did not name a tag (${location}).`)
  }
  return tag
}
