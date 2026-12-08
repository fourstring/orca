import { net } from 'electron'
import { parseCompositeOrcaVersion } from '../../../shared/app-lifecycle/identity/app-version'
import {
  parseGithubReleaseAtomChangelog,
  parseGithubReleaseMarkdownChangelog,
  type GithubReleasePayload
} from '../../../shared/updater/github-release-changelog'
import {
  getReleaseRepoForChannel,
  getVersionChannel,
  MAIN_RELEASE_REPO,
  normalizeTagToVersion
} from '../../../shared/updater/release-channel'
import { getGithubReleaseAtomFeedUrl } from '../../../shared/updater/release-mirror'
import type { ChangelogData } from '../../../shared/updater/update-status-types'
import { getGhRateLimitBlockedUntilMs } from '../../git/command-runner/hosted-cli/gh-rate-limit-breaker'
import { configuredGithubReleaseMirror } from './release-mirror-setting'
import { compareVersions } from './updater-fallback'
import { rejectReleaseApiToken, resolveReleaseApiToken } from './updater-release-api-token'

type ChangelogEntry = {
  version: string
  title: string
  description: string
  mediaUrl?: string
  releaseNotesUrl: string
}

const UPSTREAM_RELEASE_REPO = 'stablyai/orca'
const CHANGELOG_URL = 'https://orca.dev/changelog'
const CHANGELOG_FETCH_TIMEOUT_MS = 5000

function isValidEntry(value: unknown): value is ChangelogEntry {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'version' in value &&
    typeof value.version === 'string' &&
    'title' in value &&
    typeof value.title === 'string' &&
    'description' in value &&
    typeof value.description === 'string' &&
    'releaseNotesUrl' in value &&
    typeof value.releaseNotesUrl === 'string'
  )
}

function hasRichContent(entry: ChangelogEntry): boolean {
  return Boolean(entry.mediaUrl)
}

function isGithubReleasePayload(value: unknown): value is GithubReleasePayload {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function fetchGithubReleaseByTagApi(
  repo: string,
  tag: string,
  token: string | null
): Promise<Response> {
  const headers: Record<string, string> = { Accept: 'application/vnd.github+json' }
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }
  return net.fetch(
    `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`,
    {
      headers,
      signal: AbortSignal.timeout(CHANGELOG_FETCH_TIMEOUT_MS)
    }
  )
}

async function fetchCustomReleaseChangelog(
  incomingVersion: string,
  localVersion: string,
  repo: string,
  mirror: string | null
): Promise<ChangelogData | null> {
  const atomUrl = getGithubReleaseAtomFeedUrl(repo, mirror)
  try {
    const atomRes = await net.fetch(atomUrl, {
      signal: AbortSignal.timeout(CHANGELOG_FETCH_TIMEOUT_MS)
    })
    if (atomRes.ok) {
      const xml = await atomRes.text()
      const atomResult = parseGithubReleaseAtomChangelog({
        xml,
        incomingVersion,
        localVersion,
        repo,
        mirror
      })
      if (atomResult.matchedEntry) {
        return atomResult.changelog
      }
    }
  } catch {
    // Fall back to the tag REST API when direct GitHub access is allowed.
  }

  // Mirrors run in networks where direct api.github.com access may blackhole.
  if (mirror) {
    return null
  }

  const tag = `v${normalizeTagToVersion(incomingVersion)}`
  const credential = await resolveReleaseApiToken()
  const tokenBlocked =
    credential !== null &&
    getGhRateLimitBlockedUntilMs('core', Date.now(), credential.rateLimitScope) !== null
  const token = tokenBlocked ? null : (credential?.token ?? null)

  let res = await fetchGithubReleaseByTagApi(repo, tag, token)
  if (token && (res.status === 401 || res.status === 403 || res.status === 429)) {
    if (res.status === 401) {
      rejectReleaseApiToken()
    }
    res = await fetchGithubReleaseByTagApi(repo, tag, null)
  }
  if (!res.ok) {
    return null
  }
  const payload: unknown = await res.json()
  if (!isGithubReleasePayload(payload)) {
    return null
  }
  return parseGithubReleaseMarkdownChangelog({
    release: payload,
    incomingVersion,
    repo,
    mirror
  })
}

// Electron net.fetch honors app proxy/certificate settings and avoids renderer CORS.
export async function fetchChangelog(
  incomingVersion: string,
  localVersion: string
): Promise<ChangelogData | null> {
  const channel = getVersionChannel(incomingVersion)
  const repo = channel ? getReleaseRepoForChannel(channel) : MAIN_RELEASE_REPO
  const mirror = configuredGithubReleaseMirror()
  const isCustomRelease =
    repo !== UPSTREAM_RELEASE_REPO ||
    parseCompositeOrcaVersion(incomingVersion)?.hasExplicitProjectVersion === true

  if (isCustomRelease) {
    return fetchCustomReleaseChangelog(incomingVersion, localVersion, repo, mirror)
  }

  // Corporate mirrors typically run without public orca.dev access; avoid a 5 s firewall blackhole stall.
  if (mirror) {
    return null
  }
  const res = await net.fetch('https://orca.dev/whats-new/changelog.json', {
    signal: AbortSignal.timeout(CHANGELOG_FETCH_TIMEOUT_MS)
  })
  if (!res.ok) {
    return null
  }
  const json: unknown = await res.json()

  if (!Array.isArray(json)) {
    return null
  }
  const entries = json.filter(isValidEntry)

  const localIndex = entries.findIndex((e) => e.version === localVersion)

  const incomingIndex = entries.findIndex((e) => e.version === incomingVersion)
  if (incomingIndex !== -1) {
    const entry = entries[incomingIndex]
    if (isValidEntry(entry) && hasRichContent(entry)) {
      const releasesBehind =
        localIndex === -1
          ? null
          : localIndex - incomingIndex > 0
            ? localIndex - incomingIndex
            : null
      const { version: _, ...release } = entry
      return { release, releasesBehind }
    }
  }

  // Releases without media reuse a recent highlight the user may not have seen.
  for (let i = 0; i < entries.length; i++) {
    const candidate = entries[i]
    if (!isValidEntry(candidate) || !hasRichContent(candidate)) {
      continue
    }

    // Users may have missed their current version's card; reject only older highlights.
    if (localIndex !== -1) {
      if (localIndex < i) {
        continue
      }
    } else if (compareVersions(localVersion, candidate.version) >= 0) {
      // compareVersions also returns zero for unparseable versions; skip uncertain matches.
      continue
    }

    // Count from the incoming update, not the displayed highlight; an unlisted incoming tag starts at zero.
    const effectiveIncomingIndex = incomingIndex !== -1 ? incomingIndex : 0
    const releasesBehind =
      localIndex === -1
        ? null
        : localIndex - effectiveIncomingIndex > 0
          ? localIndex - effectiveIncomingIndex
          : null
    const { version: _, ...release } = candidate
    // Fallback content may not match the incoming version; link to the full changelog.
    return { release: { ...release, releaseNotesUrl: CHANGELOG_URL }, releasesBehind }
  }

  return null
}
