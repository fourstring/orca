import { PROTOCOL_VERSION } from '../../daemon/protocol/daemon-protocol-version'
import { MAIN_RELEASE_REPO, normalizeTagToVersion } from '../../../shared/updater/release-channel'
import {
  extractReleaseTagFromRedirectLocation,
  getGithubReleaseLatestUrl
} from '../../../shared/updater/release-mirror'
import { configuredGithubReleaseMirror } from './release-mirror-setting'
import { isOfferableUpdate, isPrereleaseVersion, isValidVersion } from './updater-fallback'
import {
  getPlatformManifestStatus,
  requestReleaseHead,
  type PlatformManifestStatus
} from './updater-release-readiness'
import { raceWithAbort } from './updater-release-delay'
import { isHeldForDaemonProtocol } from './updater-daemon-protocol-hold'

const inFlightLatestReleaseTagByUrl = new Map<string, Promise<string | null>>()

async function resolveLatestStableTagName(signal?: AbortSignal): Promise<string | null> {
  if (signal?.aborted) {
    return null
  }
  const mirror = configuredGithubReleaseMirror()
  const latestReleaseUrl = getGithubReleaseLatestUrl(MAIN_RELEASE_REPO, mirror)
  const existing = inFlightLatestReleaseTagByUrl.get(latestReleaseUrl)
  if (existing) {
    return raceWithAbort(existing, signal)
  }
  const load = (async (): Promise<string | null> => {
    try {
      // Resolve only the release-page redirect; installer redirects continue on to signed storage URLs.
      const response = await requestReleaseHead(latestReleaseUrl, 'manual')
      if (!response?.redirectUrl || response.statusCode < 300 || response.statusCode >= 400) {
        return null
      }
      const tag = extractReleaseTagFromRedirectLocation(
        response.redirectUrl,
        MAIN_RELEASE_REPO,
        mirror
      )
      if (!tag) {
        return null
      }
      const version = normalizeTagToVersion(tag)
      return !isValidVersion(version) || isPrereleaseVersion(version) ? null : tag
    } catch {
      return null
    }
  })()
  inFlightLatestReleaseTagByUrl.set(latestReleaseUrl, load)
  void load.finally(() => {
    if (inFlightLatestReleaseTagByUrl.get(latestReleaseUrl) === load) {
      inFlightLatestReleaseTagByUrl.delete(latestReleaseUrl)
    }
  })
  return raceWithAbort(load, signal)
}

export type LatestStableReleaseTagResult = {
  tag: string | null
  /** The latest stable tag, held because it would downgrade the daemon protocol. */
  daemonProtocolHeldTag?: string
  /** The latest stable tag when it is newer than currentVersion but its asset is not ready. */
  notReadyTag?: string
}

export async function fetchLatestStableReleaseTag(
  currentVersion: string,
  runningDaemonProtocolVersion: number = PROTOCOL_VERSION,
  options: {
    probeTagReadiness?: (tag: string, signal?: AbortSignal) => Promise<PlatformManifestStatus>
    skipDaemonProtocolHold?: boolean
    signal?: AbortSignal
  } = {}
): Promise<LatestStableReleaseTagResult> {
  if (options.signal?.aborted) {
    return { tag: null }
  }
  try {
    const tag = await resolveLatestStableTagName(options.signal)
    if (!tag) {
      return { tag: null }
    }
    const version = normalizeTagToVersion(tag)
    const manifest = await (options.probeTagReadiness ?? getPlatformManifestStatus)(
      tag,
      options.signal
    )
    if (manifest.readiness !== 'ready') {
      return manifest.readiness === 'not-ready' && isOfferableUpdate(version, currentVersion)
        ? { tag: null, notReadyTag: tag }
        : { tag: null }
    }
    return !options.skipDaemonProtocolHold &&
      isHeldForDaemonProtocol(currentVersion, runningDaemonProtocolVersion, version, manifest)
      ? { tag: null, daemonProtocolHeldTag: tag }
      : { tag }
  } catch {
    return { tag: null }
  }
}
