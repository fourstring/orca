import { getMainHttpClient } from '../../network/http-client'
import { MAIN_RELEASE_REPO, normalizeTagToVersion } from '../../../shared/updater/release-channel'
import {
  getGithubReleaseAtomFeedUrl,
  getGithubReleasesBaseUrl
} from '../../../shared/updater/release-mirror'
import { configuredGithubReleaseMirror } from './release-mirror-setting'
import { compareVersions, isValidVersion } from './updater-fallback'
import { raceWithAbort, type DatedReleaseTag } from './updater-release-delay'
import { FETCH_TIMEOUT_MS } from './updater-release-readiness'

// Atom includes stable and prerelease tags without channel filtering.
const ENTRY_RE = /<entry>([\s\S]*?)<\/entry>/g
const DEFAULT_TAG_HREF_PREFIX = `href="https://github.com/${MAIN_RELEASE_REPO}/releases/tag/`
const ENTRY_UPDATED_RE = /<updated>([^<]+)<\/updated>/
// Why: the feed is ~3 MB uncompressed and GitHub can take seconds to render it, so a total 5 s
// deadline failed slow links mid-body (#55015). Only a body stall fails fast; retries and the
// slow first byte all share the cap, which bounds the update check.
const FEED_TOTAL_TIMEOUT_MS = 15_000
const FEED_MAX_ATTEMPTS = 3
const inFlightFeedFetchByUrl = new Map<string, Promise<DatedReleaseTag[] | null>>()

export async function fetchReleaseFeedTags(
  signal?: AbortSignal
): Promise<DatedReleaseTag[] | null> {
  if (signal?.aborted) {
    return null
  }
  const mirror = configuredGithubReleaseMirror()
  const atomFeedUrl = getGithubReleaseAtomFeedUrl(MAIN_RELEASE_REPO, mirror)
  const existing = inFlightFeedFetchByUrl.get(atomFeedUrl)
  if (existing) {
    return raceWithAbort(existing, signal)
  }
  const load = loadReleaseFeedTags(atomFeedUrl, mirror)
  inFlightFeedFetchByUrl.set(atomFeedUrl, load)
  void load.finally(() => {
    if (inFlightFeedFetchByUrl.get(atomFeedUrl) === load) {
      inFlightFeedFetchByUrl.delete(atomFeedUrl)
    }
  })
  return raceWithAbort(load, signal)
}

async function loadReleaseFeedTags(
  atomFeedUrl: string,
  mirror: string | null
): Promise<DatedReleaseTag[] | null> {
  const deadline = AbortSignal.timeout(FEED_TOTAL_TIMEOUT_MS)
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetchReleaseFeedOnce(atomFeedUrl, mirror, deadline)
    } catch {
      // Stalls, resets, TLS errors and 5xx retry below while the shared deadline allows.
    }
    if (attempt === FEED_MAX_ATTEMPTS || deadline.aborted) {
      return null
    }
    const backoff = new Promise<void>((resolve) => setTimeout(resolve, 500 * attempt))
    await raceWithAbort(backoff, deadline)
  }
}

async function fetchReleaseFeedOnce(
  atomFeedUrl: string,
  mirror: string | null,
  deadline: AbortSignal
): Promise<DatedReleaseTag[] | null> {
  const stalled = new AbortController()
  let stallTimer: ReturnType<typeof setTimeout> | undefined
  const armStallTimer = (): void => {
    clearTimeout(stallTimer)
    stallTimer = setTimeout(() => stalled.abort(), FETCH_TIMEOUT_MS)
  }
  try {
    // Headers wait on the total deadline only; the stall timer starts with the body.
    const res = await getMainHttpClient().fetch(atomFeedUrl, {
      signal: AbortSignal.any([stalled.signal, deadline])
    })
    if (!res.ok || !res.body) {
      res.body?.cancel().catch(() => {})
      // GitHub 5xx is transient and retries below; a 4xx will not change on retry.
      if (res.status >= 500) {
        throw new Error(`Release feed HTTP ${res.status}`)
      }
      return null
    }
    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    for (;;) {
      armStallTimer()
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      chunks.push(value)
    }
    return parseReleaseFeed(Buffer.concat(chunks).toString('utf8'), mirror)
  } finally {
    clearTimeout(stallTimer)
  }
}

function extractAtomEntryTag(entryXml: string, tagHrefPrefixes: readonly string[]): string | null {
  for (const prefix of tagHrefPrefixes) {
    const start = entryXml.indexOf(prefix)
    if (start === -1) {
      continue
    }
    const end = entryXml.indexOf('"', start + prefix.length)
    if (end !== -1) {
      return entryXml.slice(start + prefix.length, end) || null
    }
  }
  return null
}

function parseReleaseFeed(body: string, mirror: string | null): DatedReleaseTag[] {
  const tagHrefPrefixes = mirror
    ? [`href="${getGithubReleasesBaseUrl(MAIN_RELEASE_REPO, mirror)}/tag/`, DEFAULT_TAG_HREF_PREFIX]
    : [DEFAULT_TAG_HREF_PREFIX]
  const tags: DatedReleaseTag[] = []
  for (const entry of body.matchAll(ENTRY_RE)) {
    const tag = extractAtomEntryTag(entry[1], tagHrefPrefixes)
    if (!tag) {
      continue
    }
    const version = normalizeTagToVersion(tag)
    if (isValidVersion(version)) {
      const releasedAt = Date.parse(entry[1].match(ENTRY_UPDATED_RE)?.[1] ?? '')
      tags.push({ tag, version, releasedAt: Number.isNaN(releasedAt) ? null : releasedAt })
    }
  }
  tags.sort((left, right) => compareVersions(right.version, left.version))
  return tags
}
