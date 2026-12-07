export const CUSTOM_ORCA_VERSION_SEPARATOR = '-custom.'
export const DEFAULT_PROJECT_SEMVER = '0.0.0'

export type ParsedPlainSemver = {
  core: [string, string, string]
  prerelease: string[]
  buildMetadata: string | null
}

export type ParsedCompositeOrcaVersion = {
  upstreamVersion: string
  projectVersion: string
  hasExplicitProjectVersion: boolean
  buildMetadata: string | null
}

export type CompositeVersionComparison = 'newer' | 'equal' | 'older' | 'incomparable' | 'invalid'

export type IncomparableVersionDetails = {
  currentVersion: string
  currentUpstreamVersion: string
  currentProjectVersion: string
  targetVersion: string
  targetUpstreamVersion: string
  targetProjectVersion: string
}

const PLAIN_SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-.]+))?(?:\+([0-9A-Za-z-.]+))?$/
const STRICT_CORE_SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/
const STRICT_PROJECT_SEMVER_RE =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const COMPOSITE_PREFIX_RE = /^(\d+\.\d+\.\d+)-custom\.(.+)$/
const COMPOSITE_REST_RE =
  /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/

function compareAscii(left: string, right: string): number {
  return left === right ? 0 : left < right ? -1 : 1
}

function compareIdentifiers(left: string, right: string): number {
  const leftNumeric = /^\d+$/.test(left)
  const rightNumeric = /^\d+$/.test(right)

  if (leftNumeric && rightNumeric) {
    const leftDigits = left.replace(/^0+(?=\d)/, '')
    const rightDigits = right.replace(/^0+(?=\d)/, '')
    return leftDigits.length - rightDigits.length || compareAscii(leftDigits, rightDigits)
  }
  if (leftNumeric) {
    return -1
  }
  if (rightNumeric) {
    return 1
  }
  return compareAscii(left, right)
}

export function parsePlainSemver(value: string): ParsedPlainSemver | null {
  const normalized = value.trim().replace(/^v/i, '')
  const match = normalized.match(PLAIN_SEMVER_RE)
  if (!match) {
    return null
  }
  const prerelease = match[4]?.split('.') ?? []
  if (prerelease.some((part) => part.length === 0)) {
    return null
  }
  const buildParts = match[5]?.split('.') ?? []
  if (buildParts.some((part) => part.length === 0)) {
    return null
  }
  return {
    core: [match[1], match[2], match[3]],
    prerelease,
    buildMetadata: match[5] ?? null
  }
}

export function comparePlainSemver(left: string, right: string): number {
  const leftVersion = parsePlainSemver(left)
  const rightVersion = parsePlainSemver(right)
  if (!leftVersion || !rightVersion) {
    return 0
  }

  for (let index = 0; index < leftVersion.core.length; index += 1) {
    const comparison = compareIdentifiers(leftVersion.core[index], rightVersion.core[index])
    if (comparison !== 0) {
      return comparison
    }
  }

  const leftPrerelease = leftVersion.prerelease
  const rightPrerelease = rightVersion.prerelease
  if (leftPrerelease.length === 0 && rightPrerelease.length === 0) {
    return 0
  }
  if (leftPrerelease.length === 0) {
    return 1
  }
  if (rightPrerelease.length === 0) {
    return -1
  }

  const maxLen = Math.max(leftPrerelease.length, rightPrerelease.length)
  for (let index = 0; index < maxLen; index += 1) {
    const leftPart = leftPrerelease[index]
    const rightPart = rightPrerelease[index]
    if (leftPart === undefined) {
      return -1
    }
    if (rightPart === undefined) {
      return 1
    }
    const comparison = compareIdentifiers(leftPart, rightPart)
    if (comparison !== 0) {
      return comparison
    }
  }

  return 0
}

export function parseCompositeOrcaVersion(value: string): ParsedCompositeOrcaVersion | null {
  const normalized = value.trim().replace(/^v/i, '')
  const compositePrefix = normalized.match(COMPOSITE_PREFIX_RE)
  if (compositePrefix) {
    const restMatch = compositePrefix[2].match(COMPOSITE_REST_RE)
    if (!restMatch) {
      return null
    }
    const upstreamParsed = parsePlainSemver(compositePrefix[1])
    const projectParsed = parsePlainSemver(restMatch[1])
    if (!upstreamParsed || !projectParsed) {
      return null
    }
    return {
      upstreamVersion: compositePrefix[1],
      projectVersion: restMatch[1],
      hasExplicitProjectVersion: true,
      buildMetadata: restMatch[2] ?? null
    }
  }

  const plain = parsePlainSemver(normalized)
  if (!plain) {
    return null
  }
  const coreStr = `${plain.core[0]}.${plain.core[1]}.${plain.core[2]}`
  const upstreamVersion =
    plain.prerelease.length > 0 ? `${coreStr}-${plain.prerelease.join('.')}` : coreStr
  return {
    upstreamVersion,
    projectVersion: DEFAULT_PROJECT_SEMVER,
    hasExplicitProjectVersion: false,
    buildMetadata: plain.buildMetadata
  }
}

export function formatCompositeOrcaVersion(
  upstreamVersion: string,
  projectVersion: string,
  buildMetadata?: string | null
): string {
  const upstream = upstreamVersion.trim().replace(/^v/i, '')
  const project = projectVersion.trim().replace(/^v/i, '')
  if (!STRICT_CORE_SEMVER_RE.test(upstream)) {
    throw new Error(`Invalid upstream base SemVer (expected MAJOR.MINOR.PATCH): ${upstreamVersion}`)
  }
  if (!STRICT_PROJECT_SEMVER_RE.test(project)) {
    throw new Error(`Invalid project SemVer: ${projectVersion}`)
  }
  const build = buildMetadata?.trim()
  if (build && !/^[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*$/.test(build)) {
    throw new Error(`Invalid SemVer build metadata: ${buildMetadata}`)
  }
  return `${upstream}${CUSTOM_ORCA_VERSION_SEPARATOR}${project}${build ? `+${build}` : ''}`
}

/**
 * 2D partial-order comparison on `(upstreamVersion, projectVersion)`:
 * - `'newer'`: both >, or one > and the other ==
 * - `'equal'`: both ==
 * - `'older'`: both <, or one < and the other ==
 * - `'incomparable'`: one > and the other < (requires explicit user decision)
 */
export function compareCompositeAppVersions(
  candidate: string,
  current: string
): CompositeVersionComparison {
  const cand = parseCompositeOrcaVersion(candidate)
  const curr = parseCompositeOrcaVersion(current)
  if (!cand || !curr) {
    return 'invalid'
  }
  const uCmp = comparePlainSemver(cand.upstreamVersion, curr.upstreamVersion)
  const pCmp = comparePlainSemver(cand.projectVersion, curr.projectVersion)
  if (uCmp === 0 && pCmp === 0) {
    return 'equal'
  }
  if ((uCmp > 0 && pCmp >= 0) || (uCmp === 0 && pCmp > 0)) {
    return 'newer'
  }
  if ((uCmp < 0 && pCmp <= 0) || (uCmp === 0 && pCmp < 0)) {
    return 'older'
  }
  return 'incomparable'
}

export function isOfferableAppUpdate(candidate: string, current: string): boolean {
  const relation = compareCompositeAppVersions(candidate, current)
  return relation === 'newer' || relation === 'incomparable'
}

export function getIncomparableVersionDetails(
  targetVersion: string,
  currentVersion: string
): IncomparableVersionDetails | undefined {
  if (compareCompositeAppVersions(targetVersion, currentVersion) !== 'incomparable') {
    return undefined
  }
  const target = parseCompositeOrcaVersion(targetVersion)
  const current = parseCompositeOrcaVersion(currentVersion)
  if (!target || !current) {
    return undefined
  }
  return {
    currentVersion: currentVersion.trim().replace(/^v/i, ''),
    currentUpstreamVersion: current.upstreamVersion,
    currentProjectVersion: current.projectVersion,
    targetVersion: targetVersion.trim().replace(/^v/i, ''),
    targetUpstreamVersion: target.upstreamVersion,
    targetProjectVersion: target.projectVersion
  }
}
