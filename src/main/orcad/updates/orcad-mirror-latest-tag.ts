import { MAIN_RELEASE_REPO } from '../../../shared/updater/release-channel'
import { extractReleaseTagFromRedirectLocation } from '../../../shared/updater/release-mirror'

const FETCH_TIMEOUT_MS = 60_000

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
