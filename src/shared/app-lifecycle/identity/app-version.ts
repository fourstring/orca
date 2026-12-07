import {
  compareCompositeAppVersions,
  comparePlainSemver,
  CUSTOM_ORCA_VERSION_SEPARATOR,
  formatCompositeOrcaVersion,
  getIncomparableVersionDetails,
  isOfferableAppUpdate,
  parseCompositeOrcaVersion,
  parsePlainSemver,
  type CompositeVersionComparison,
  type IncomparableVersionDetails,
  type ParsedCompositeOrcaVersion
} from './orca-composite-version'

export {
  compareCompositeAppVersions,
  CUSTOM_ORCA_VERSION_SEPARATOR,
  formatCompositeOrcaVersion,
  getIncomparableVersionDetails,
  isOfferableAppUpdate,
  parseCompositeOrcaVersion,
  type CompositeVersionComparison,
  type IncomparableVersionDetails,
  type ParsedCompositeOrcaVersion
}

export function isValidAppVersion(value: string): boolean {
  return parseCompositeOrcaVersion(value) !== null
}

/** Extracts the first valid semver (with prerelease/build) from CLI `--version` output. */
export function parseCliVersion(output: string | null | undefined): string | null {
  // A sentence may end on the version ("GitHub Copilot CLI 1.0.109."); a fourth part may not.
  const version = output?.match(
    /(?<![\w.-])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)(?![\w+-]|\.\w)/
  )?.[1]
  return version && isValidAppVersion(version) ? version : null
}

function getEffectiveReleaseSemver(value: string): ReturnType<typeof parsePlainSemver> {
  const composite = parseCompositeOrcaVersion(value)
  if (!composite) {
    return null
  }
  return parsePlainSemver(
    composite.hasExplicitProjectVersion ? composite.projectVersion : composite.upstreamVersion
  )
}

export function isPrereleaseAppVersion(value: string): boolean {
  const parsed = getEffectiveReleaseSemver(value)
  return parsed !== null && parsed.prerelease.length > 0
}

export function isPerfPrereleaseAppVersion(value: string): boolean {
  const parsed = getEffectiveReleaseSemver(value)
  return parsed?.prerelease.some((identifier) => identifier.toLowerCase() === 'perf') ?? false
}

/**
 * Total weak order on `(upstreamVersion, projectVersion)` for sorting release lists and 1D callers.
 * For 2D update eligibility with incomparable detection, use `compareCompositeAppVersions`.
 */
export function compareAppVersions(left: string, right: string): number {
  const leftComposite = parseCompositeOrcaVersion(left)
  const rightComposite = parseCompositeOrcaVersion(right)
  if (!leftComposite || !rightComposite) {
    return 0
  }
  const upstreamComparison = comparePlainSemver(
    leftComposite.upstreamVersion,
    rightComposite.upstreamVersion
  )
  if (upstreamComparison !== 0) {
    return upstreamComparison
  }
  return comparePlainSemver(leftComposite.projectVersion, rightComposite.projectVersion)
}

/** True when `current` is at or past `target` in both upstream and project SemVer dimensions. */
export function hasReachedAppVersion(current: string, target: string | null): boolean {
  if (target === null) {
    return false
  }
  const relation = compareCompositeAppVersions(current, target)
  return relation === 'equal' || relation === 'newer'
}
