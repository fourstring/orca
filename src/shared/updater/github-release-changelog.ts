import { normalizeTagToVersion } from './release-channel'
import { getGithubReleasesBaseUrl, getGithubReleaseTagUrl } from './release-mirror'
import type { ChangelogData } from './update-status-types'

const ATOM_ENTRY_RE = /<entry>([\s\S]*?)<\/entry>/gi
const ATOM_TITLE_RE = /<title[^>]*>([\s\S]*?)<\/title>/i
const ATOM_CONTENT_RE = /<content[^>]*>([\s\S]*?)<\/content>/i
const ATOM_ID_TAG_RE = /<id[^>]*>[^<]*\/([^/<]+)<\/id>/i

const SKIPPED_SECTION_RE = /^(?:assets|downloads?|checksums?|sha256sums?|new contributors?)$/i
const WRAPPER_HEADING_RE = /^(?:what'?s changed|changelog|release notes?)$/i
const BOILERPLATE_LINE_RE =
  /^(?:Custom Orca release\b.*\bbuilt from commit\b|\*{0,2}Full Changelog\*{0,2}\s*:)/i
const PR_LINK_TRAILER_RE = /\s+by\s+@[\w.-]+\s+in\s+https?:\/\/\S+\/pull\/(\d+)\b/gi

const MAX_DESCRIPTION_LINES = 10
const MAX_DESCRIPTION_CHARS = 900

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' '
}

export type GithubReleasePayload = {
  name?: unknown
  body?: unknown
  html_url?: unknown
}

export type AtomChangelogLookupResult = {
  matchedEntry: boolean
  changelog: ChangelogData | null
}

function decodeHtmlEntitiesOnce(input: string): string {
  return input.replace(
    /&(?:#(\d+)|#x([0-9a-fA-F]+)|(amp|lt|gt|quot|apos|nbsp));/gi,
    (match, dec: string | undefined, hex: string | undefined, named: string | undefined) => {
      const codePoint =
        dec !== undefined
          ? Number.parseInt(dec, 10)
          : hex !== undefined
            ? Number.parseInt(hex, 16)
            : Number.NaN
      if (Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff) {
        return String.fromCodePoint(codePoint)
      }
      return named ? (NAMED_HTML_ENTITIES[named.toLowerCase()] ?? match) : match
    }
  )
}

function htmlToStructuredLines(encodedHtml: string): string[] {
  const structured = decodeHtmlEntitiesOnce(encodedHtml)
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_match, level: string, inner: string) => {
      return `\n${'#'.repeat(Number(level))} ${inner.replace(/<[^>]+>/g, '')}\n`
    })
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_match, inner: string) => {
      return `\n- ${inner.replace(/<[^>]+>/g, '')}\n`
    })
    .replace(/<(?:br|\/p|\/div|\/tr|\/ul|\/ol)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')

  return decodeHtmlEntitiesOnce(structured).replace(/\r\n/g, '\n').split('\n')
}

function cleanInlineMarkdown(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(PR_LINK_TRAILER_RE, ' (#$1)')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,;:!?]|$)/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim()
}

function boundDescriptionLines(lines: string[]): string {
  const result: string[] = []
  let totalChars = 0
  let truncated = false

  for (const line of lines) {
    if (result.length >= MAX_DESCRIPTION_LINES) {
      truncated = true
      break
    }
    const separatorChars = result.length > 0 ? 1 : 0
    const remainingChars = MAX_DESCRIPTION_CHARS - totalChars - separatorChars
    if (remainingChars <= 0) {
      truncated = true
      break
    }
    if (line.length > remainingChars) {
      if (result.length === 0 || remainingChars >= 24) {
        result.push(`${line.slice(0, Math.max(1, remainingChars - 1)).trimEnd()}…`)
      }
      truncated = true
      break
    }
    result.push(line)
    totalChars += separatorChars + line.length
  }

  const lastLine = result.at(-1)
  if (truncated && lastLine !== undefined && !lastLine.endsWith('…')) {
    result[result.length - 1] = `${lastLine}…`
  }
  return result.join('\n')
}

export function extractChangelogDescriptionFromLines(rawLines: readonly string[]): string | null {
  const sections: { heading: string | null; items: string[] }[] = []
  let currentSection: { heading: string | null; items: string[] } | null = null
  let skipHeadingLevel: number | null = null

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim()
    if (!trimmed) {
      continue
    }
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/)
    if (headingMatch) {
      const level = headingMatch[1].length
      const headingText = cleanInlineMarkdown(headingMatch[2]).replace(/:$/, '').trim()
      if (skipHeadingLevel !== null && level <= skipHeadingLevel) {
        skipHeadingLevel = null
      }
      if (skipHeadingLevel !== null) {
        continue
      }
      if (SKIPPED_SECTION_RE.test(headingText)) {
        skipHeadingLevel = level
        continue
      }
      if (!WRAPPER_HEADING_RE.test(headingText)) {
        currentSection = { heading: headingText, items: [] }
        sections.push(currentSection)
      }
      continue
    }
    if (skipHeadingLevel !== null || BOILERPLATE_LINE_RE.test(trimmed)) {
      continue
    }
    const bulletMatch = trimmed.match(/^(?:[-*•])\s+(.+)$/)
    const cleaned = cleanInlineMarkdown(bulletMatch ? bulletMatch[1] : trimmed)
    if (!cleaned || BOILERPLATE_LINE_RE.test(cleaned)) {
      continue
    }
    if (!currentSection) {
      currentSection = { heading: null, items: [] }
      sections.push(currentSection)
    }
    currentSection.items.push(bulletMatch ? `• ${cleaned}` : cleaned)
  }

  const nonEmptySections = sections.filter((section) => section.items.length > 0)
  if (nonEmptySections.length === 0) {
    return null
  }
  const headedSectionCount = nonEmptySections.filter((section) => section.heading !== null).length
  const outputLines: string[] = []
  for (const section of nonEmptySections) {
    if (headedSectionCount >= 2 && section.heading) {
      outputLines.push(section.heading)
    }
    outputLines.push(...section.items)
  }
  const description = boundDescriptionLines(outputLines)
  return description.length > 0 ? description : null
}

export function normalizeCustomReleaseTitle(
  rawTitle: string | null | undefined,
  normalizedVersion: string
): string {
  const tag = `v${normalizedVersion}`
  const trimmed = (rawTitle ?? '').trim().replace(/^New:\s*/i, '')
  if (!trimmed) {
    return tag
  }
  const lower = trimmed.toLowerCase()
  const canonicalMatches = new Set([
    normalizedVersion.toLowerCase(),
    tag.toLowerCase(),
    `orca ${tag}`.toLowerCase(),
    `orca ${normalizedVersion}`.toLowerCase(),
    `orca custom ${tag}`.toLowerCase(),
    `orca custom ${normalizedVersion}`.toLowerCase()
  ])
  return canonicalMatches.has(lower) ? tag : trimmed
}

function extractAtomEntryTag(entryXml: string, tagHrefPrefixes: readonly string[]): string | null {
  for (const prefix of tagHrefPrefixes) {
    const start = entryXml.indexOf(prefix)
    if (start === -1) {
      continue
    }
    const end = entryXml.indexOf('"', start + prefix.length)
    if (end !== -1) {
      const rawTag = entryXml.slice(start + prefix.length, end)
      if (rawTag) {
        try {
          return decodeURIComponent(rawTag)
        } catch {
          return rawTag
        }
      }
    }
  }
  return entryXml.match(ATOM_ID_TAG_RE)?.[1]?.trim() || null
}

export function parseGithubReleaseAtomChangelog({
  xml,
  incomingVersion,
  localVersion,
  repo,
  mirror
}: {
  xml: string
  incomingVersion: string
  localVersion: string
  repo: string
  mirror?: string | null
}): AtomChangelogLookupResult {
  const normalizedIncoming = normalizeTagToVersion(incomingVersion)
  const normalizedLocal = normalizeTagToVersion(localVersion)
  const defaultPrefix = `href="https://github.com/${repo}/releases/tag/`
  const tagHrefPrefixes = mirror
    ? [`href="${getGithubReleasesBaseUrl(repo, mirror)}/tag/`, defaultPrefix]
    : [defaultPrefix]

  const entries: { version: string; title: string; contentHtml: string }[] = []
  for (const match of xml.matchAll(ATOM_ENTRY_RE)) {
    const entryXml = match[1]
    const tag = extractAtomEntryTag(entryXml, tagHrefPrefixes)
    if (!tag) {
      continue
    }
    entries.push({
      version: normalizeTagToVersion(tag),
      title: decodeHtmlEntitiesOnce(entryXml.match(ATOM_TITLE_RE)?.[1] ?? '').trim(),
      contentHtml: entryXml.match(ATOM_CONTENT_RE)?.[1] ?? ''
    })
  }

  const incomingIndex = entries.findIndex((entry) => entry.version === normalizedIncoming)
  if (incomingIndex === -1) {
    return { matchedEntry: false, changelog: null }
  }
  const incomingEntry = entries[incomingIndex]
  const description = extractChangelogDescriptionFromLines(
    htmlToStructuredLines(incomingEntry.contentHtml)
  )
  if (!description) {
    return { matchedEntry: true, changelog: null }
  }

  const localIndex = entries.findIndex((entry) => entry.version === normalizedLocal)
  const releasesBehind =
    localIndex !== -1 && localIndex - incomingIndex > 0 ? localIndex - incomingIndex : null

  return {
    matchedEntry: true,
    changelog: {
      release: {
        title: normalizeCustomReleaseTitle(incomingEntry.title, normalizedIncoming),
        description,
        releaseNotesUrl: getGithubReleaseTagUrl(repo, `v${normalizedIncoming}`, mirror)
      },
      releasesBehind
    }
  }
}

export function parseGithubReleaseMarkdownChangelog({
  release,
  incomingVersion,
  repo,
  mirror,
  releasesBehind = null
}: {
  release: GithubReleasePayload
  incomingVersion: string
  repo: string
  mirror?: string | null
  releasesBehind?: number | null
}): ChangelogData | null {
  if (typeof release.body !== 'string' || !release.body.trim()) {
    return null
  }
  const normalizedIncoming = normalizeTagToVersion(incomingVersion)
  const description = extractChangelogDescriptionFromLines(
    release.body.replace(/\r\n/g, '\n').split('\n')
  )
  if (!description) {
    return null
  }

  const rawName = typeof release.name === 'string' ? release.name : null
  const htmlUrl =
    !mirror && typeof release.html_url === 'string' && release.html_url.trim()
      ? release.html_url.trim()
      : getGithubReleaseTagUrl(repo, `v${normalizedIncoming}`, mirror)

  return {
    release: {
      title: normalizeCustomReleaseTitle(rawName, normalizedIncoming),
      description,
      releaseNotesUrl: htmlUrl
    },
    releasesBehind
  }
}
