#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { isDirectInvocation } from '../../tool-invocation/script-entry-detection.mjs'

const COMPOSITE_TAG_RE =
  /^v?(\d+)\.(\d+)\.(\d+)(?:-custom\.(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?)?$/
const CONVENTIONAL_COMMIT_RE = /^([a-zA-Z]+)(?:\(([^)]+)\))?(!)?:\s*(.+)$/
const RELEASE_BUMP_RE = /^(?:chore\(release\):|release:|bump custom version\b)/i
const MERGE_COMMIT_RE = /^Merge (?:pull request|branch)\b/i

const COMMIT_CATEGORY_ORDER = ['Features', 'Bug Fixes', 'Improvements', 'Other Changes']

function compareNumericTuple(left, right) {
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) {
      return left[i] - right[i]
    }
  }
  return 0
}

function comparePrerelease(left, right) {
  if (!left && !right) {
    return 0
  }
  if (!left) {
    return 1
  }
  if (!right) {
    return -1
  }
  const leftParts = left.split('.')
  const rightParts = right.split('.')
  const len = Math.max(leftParts.length, rightParts.length)
  for (let i = 0; i < len; i += 1) {
    const a = leftParts[i]
    const b = rightParts[i]
    if (a === undefined) {
      return -1
    }
    if (b === undefined) {
      return 1
    }
    const aNum = /^\d+$/.test(a)
    const bNum = /^\d+$/.test(b)
    if (aNum && bNum) {
      const diff = Number(a) - Number(b)
      if (diff !== 0) {
        return diff
      }
    } else if (a !== b) {
      return a < b ? -1 : 1
    }
  }
  return 0
}

export function parseCustomReleaseTag(tag) {
  const match = String(tag ?? '')
    .trim()
    .match(COMPOSITE_TAG_RE)
  if (!match) {
    return null
  }
  const hasCustom = match[4] !== undefined
  return {
    tag: String(tag).trim(),
    upstream: [Number(match[1]), Number(match[2]), Number(match[3])],
    project: hasCustom ? [Number(match[4]), Number(match[5]), Number(match[6])] : [0, 0, 0],
    prerelease: match[7] ?? null,
    hasCustom
  }
}

export function compareCustomReleaseTags(leftTag, rightTag) {
  const left = parseCustomReleaseTag(leftTag)
  const right = parseCustomReleaseTag(rightTag)
  if (!left || !right) {
    return 0
  }
  return (
    compareNumericTuple(left.upstream, right.upstream) ||
    compareNumericTuple(left.project, right.project) ||
    comparePrerelease(left.prerelease, right.prerelease)
  )
}

export function findPreviousCustomTag(tags, currentTag) {
  const parsedCurrent = parseCustomReleaseTag(currentTag)
  const normalizedCurrent = String(currentTag ?? '').trim()
  const candidates = tags
    .map((tag) => parseCustomReleaseTag(tag))
    .filter((entry) => {
      if (!entry || entry.tag === normalizedCurrent) {
        return false
      }
      if (!parsedCurrent) {
        return true
      }
      return compareCustomReleaseTags(entry.tag, normalizedCurrent) < 0
    })
    .sort((left, right) => compareCustomReleaseTags(right.tag, left.tag))

  const customCandidate = candidates.find((entry) => entry.hasCustom)
  return customCandidate?.tag ?? candidates[0]?.tag ?? null
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function extractChangelogSection(markdown, version) {
  if (typeof markdown !== 'string' || !markdown.trim()) {
    return null
  }
  const normalizedVersion = String(version ?? '')
    .trim()
    .replace(/^v/i, '')
  if (!normalizedVersion) {
    return null
  }
  const headingRe = new RegExp(
    `^##\\s+\\[?v?${escapeRegExp(normalizedVersion)}\\]?(?:\\s|$|[-—(])`,
    'i'
  )
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  const startIndex = lines.findIndex((line) => headingRe.test(line.trim()))
  if (startIndex === -1) {
    return null
  }
  const sectionLines = []
  for (let i = startIndex + 1; i < lines.length; i += 1) {
    if (/^##\s+/.test(lines[i])) {
      break
    }
    sectionLines.push(lines[i].replace(/^###(\s+)/, '####$1'))
  }
  const section = sectionLines.join('\n').trim()
  return section.length > 0 ? section : null
}

export function extractGithubGeneratedChanges(body) {
  if (typeof body !== 'string' || !body.trim()) {
    return null
  }
  const lines = body.replace(/\r\n/g, '\n').split('\n')
  const kept = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (/^#{1,6}\s+What'?s Changed$/i.test(trimmed)) {
      continue
    }
    if (/^\*{0,2}Full Changelog\*{0,2}\s*:/i.test(trimmed)) {
      continue
    }
    kept.push(line)
  }
  const cleaned = kept.join('\n').trim()
  return /^[-*]\s+/m.test(cleaned) ? cleaned : null
}

function classifyCommitType(type) {
  const normalized = type.toLowerCase()
  if (normalized === 'feat') {
    return 'Features'
  }
  if (normalized === 'fix') {
    return 'Bug Fixes'
  }
  if (normalized === 'perf' || normalized === 'refactor') {
    return 'Improvements'
  }
  return 'Other Changes'
}

export function formatCommitsAsChangelog(commits) {
  const buckets = new Map(COMMIT_CATEGORY_ORDER.map((category) => [category, []]))
  for (const commit of commits) {
    const subject = String(commit?.subject ?? '').trim()
    if (!subject || RELEASE_BUMP_RE.test(subject) || MERGE_COMMIT_RE.test(subject)) {
      continue
    }
    const shortSha = String(commit?.sha ?? '')
      .trim()
      .slice(0, 8)
    const shaSuffix = shortSha ? ` (\`${shortSha}\`)` : ''
    const match = subject.match(CONVENTIONAL_COMMIT_RE)
    if (match) {
      const [, type, scope, breaking, description] = match
      const category = classifyCommitType(type)
      const breakingPrefix = breaking ? '**Breaking**: ' : ''
      const scopePrefix = scope ? `**${scope}**: ` : ''
      buckets
        .get(category)
        .push(`- ${breakingPrefix}${scopePrefix}${description.trim()}${shaSuffix}`)
    } else {
      buckets.get('Other Changes').push(`- ${subject}${shaSuffix}`)
    }
  }

  const sections = []
  for (const category of COMMIT_CATEGORY_ORDER) {
    const items = buckets.get(category)
    if (items.length > 0) {
      sections.push(`#### ${category}\n${items.join('\n')}`)
    }
  }
  return sections.length > 0 ? sections.join('\n\n') : null
}

export function buildCustomReleaseNotes({
  version,
  tag,
  repo,
  targetSha,
  previousTag = '',
  changelogText = '',
  generatedNotesBody = '',
  commits = []
}) {
  const shortSha = String(targetSha ?? '')
    .trim()
    .slice(0, 8)
  const normalizedPreviousTag = typeof previousTag === 'string' ? previousTag.trim() : ''
  const changesBody =
    extractChangelogSection(changelogText, version) ??
    extractGithubGeneratedChanges(generatedNotesBody) ??
    formatCommitsAsChangelog(commits)

  const blocks = [`Custom Orca release **${tag}** (x86_64) built from commit \`${shortSha}\`.`]

  if (changesBody) {
    blocks.push(`### What's Changed\n\n${changesBody}`)
  }

  if (normalizedPreviousTag) {
    blocks.push(
      `**Full Changelog**: https://github.com/${repo}/compare/${normalizedPreviousTag}...${tag}`
    )
  }

  blocks.push(
    [
      '### Assets',
      `- **Windows Installer (x64)**: \`orca-windows-setup.exe\` (auto-updates from \`${repo}\`)`,
      '- **Windows Portable (x64)**: `orca-windows-x64-portable.zip`',
      `- **Linux AppImage (x64)**: \`orca-linux.AppImage\` (auto-updates from \`${repo}\`)`,
      '- **Linux Server (x64 / arm64)**: `orca-server-linux-x64.tar.gz`, `orca-server-linux-arm64.tar.gz`',
      '- **Checksums**: `SHA256SUMS.txt`, `orca-server-sha256sums.txt`'
    ].join('\n')
  )

  return `${blocks.join('\n\n')}\n`
}

function readGitLines(args) {
  try {
    const stdout = execFileSync('git', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    })
    return stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
  } catch {
    return []
  }
}

function readGitCommits(previousTag, targetSha) {
  const range = previousTag ? `${previousTag}..${targetSha}` : targetSha
  const maxArgs = previousTag ? [] : ['-n', '20']
  const lines = readGitLines(['log', '--no-merges', '--format=%H\x1f%s', ...maxArgs, range])
  return lines
    .map((line) => {
      const separatorIndex = line.indexOf('\x1f')
      if (separatorIndex === -1) {
        return null
      }
      return {
        sha: line.slice(0, separatorIndex),
        subject: line.slice(separatorIndex + 1)
      }
    })
    .filter(Boolean)
}

async function fetchGithubGeneratedNotes({ repo, tag, targetSha, previousTag, token }) {
  if (!token || !repo) {
    return ''
  }
  try {
    const response = await fetch(`https://api.github.com/repos/${repo}/releases/generate-notes`, {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28'
      },
      body: JSON.stringify({
        tag_name: tag,
        target_commitish: targetSha,
        ...(previousTag ? { previous_tag_name: previousTag } : {})
      }),
      signal: AbortSignal.timeout(10_000)
    })
    if (!response.ok) {
      return ''
    }
    const payload = await response.json()
    return typeof payload?.body === 'string' ? payload.body : ''
  } catch {
    return ''
  }
}

function readArg(argv, flag) {
  const index = argv.indexOf(flag)
  if (index === -1) {
    return null
  }
  const value = argv[index + 1]
  if (!value || value.startsWith('--')) {
    throw new Error(`Missing value for ${flag}`)
  }
  return value
}

export async function runBuildCustomReleaseNotesCli(argv = process.argv.slice(2)) {
  const version = readArg(argv, '--version') ?? process.env.VERSION ?? ''
  const tag =
    readArg(argv, '--tag') ?? process.env.TAG ?? (version ? `v${version.replace(/^v/i, '')}` : '')
  const repo = readArg(argv, '--repo') ?? process.env.REPO ?? 'fourstring/orca'
  const targetSha = readArg(argv, '--target-sha') ?? process.env.TARGET_SHA ?? 'HEAD'
  const changelogPath = resolve(readArg(argv, '--changelog-path') ?? 'CHANGELOG.md')
  const outputPath = readArg(argv, '--output')
  const explicitPreviousTag = readArg(argv, '--previous-tag') ?? process.env.PREVIOUS_TAG ?? null
  const token =
    readArg(argv, '--github-token') ?? process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? ''

  if (!version || !tag) {
    throw new Error('Both --version and --tag (or VERSION and TAG env vars) are required')
  }

  const resolvedSha = readGitLines(['rev-parse', targetSha])[0] ?? targetSha
  const previousTag =
    explicitPreviousTag ||
    findPreviousCustomTag(readGitLines(['tag', '--list', 'v*', '--merged', resolvedSha]), tag)
  const changelogText = existsSync(changelogPath) ? readFileSync(changelogPath, 'utf8') : ''
  const curatedSection = extractChangelogSection(changelogText, version)
  const generatedNotesBody = curatedSection
    ? ''
    : await fetchGithubGeneratedNotes({ repo, tag, targetSha: resolvedSha, previousTag, token })
  const commits =
    curatedSection || extractGithubGeneratedChanges(generatedNotesBody)
      ? []
      : readGitCommits(previousTag, resolvedSha)

  const notes = buildCustomReleaseNotes({
    version,
    tag,
    repo,
    targetSha: resolvedSha,
    previousTag,
    changelogText,
    generatedNotesBody,
    commits
  })

  if (outputPath) {
    writeFileSync(outputPath, notes, 'utf8')
  } else {
    process.stdout.write(notes)
  }
  return notes
}

if (isDirectInvocation(import.meta.url, process.argv[1])) {
  await runBuildCustomReleaseNotesCli()
}
