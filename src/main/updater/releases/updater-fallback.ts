import type { UpdateStatus } from '../../../shared/updater/update-status-types'
import {
  compareAppVersions,
  compareCompositeAppVersions,
  getIncomparableVersionDetails,
  isOfferableAppUpdate,
  isPrereleaseAppVersion,
  isValidAppVersion
} from '../../../shared/app-lifecycle/identity/app-version'

export function compareVersions(left: string, right: string): number {
  return compareAppVersions(left, right)
}
export const compareCompositeVersions = compareCompositeAppVersions
export const getIncomparableVersionWarning = getIncomparableVersionDetails
export const isOfferableUpdate = isOfferableAppUpdate
export const isPrereleaseVersion = isPrereleaseAppVersion
export const isValidVersion = isValidAppVersion

export function statusesEqual(left: UpdateStatus, right: UpdateStatus): boolean {
  if (
    left.source !== right.source ||
    left.automaticDownload !== right.automaticDownload ||
    left.installOnQuit !== right.installOnQuit ||
    left.requiredByTeam !== right.requiredByTeam ||
    left.requiredByOrca !== right.requiredByOrca
  ) {
    return false
  }
  switch (left.state) {
    case 'idle':
      return right.state === 'idle'
    case 'checking':
      return right.state === 'checking' && left.userInitiated === right.userInitiated
    case 'not-available':
      return (
        right.state === 'not-available' &&
        left.userInitiated === right.userInitiated &&
        left.delayedUpdate?.version === right.delayedUpdate?.version &&
        left.delayedUpdate?.availableAt === right.delayedUpdate?.availableAt &&
        left.delayedUpdate?.releasedAt === right.delayedUpdate?.releasedAt &&
        left.delayedUpdate?.delayDays === right.delayedUpdate?.delayDays &&
        left.unsupportedSystemUpdate?.version === right.unsupportedSystemUpdate?.version &&
        left.unsupportedSystemUpdate?.minimumMacosVersion ===
          right.unsupportedSystemUpdate?.minimumMacosVersion
      )
    case 'available':
      return (
        right.state === 'available' &&
        left.version === right.version &&
        left.activeNudgeId === right.activeNudgeId &&
        left.releaseUrl === right.releaseUrl &&
        left.externallyManaged === right.externallyManaged &&
        left.incomparableVersion?.currentVersion === right.incomparableVersion?.currentVersion &&
        left.incomparableVersion?.targetVersion === right.incomparableVersion?.targetVersion &&
        // Changelog objects are recreated per check; dedupe by presence rather than reference.
        Boolean(left.changelog) === Boolean(right.changelog)
      )
    case 'downloading':
      return (
        right.state === 'downloading' &&
        left.version === right.version &&
        left.activeNudgeId === right.activeNudgeId &&
        left.percent === right.percent
      )
    case 'downloaded':
      return (
        right.state === 'downloaded' &&
        left.version === right.version &&
        left.activeNudgeId === right.activeNudgeId &&
        left.releaseUrl === right.releaseUrl &&
        left.automaticInstallHeld === right.automaticInstallHeld &&
        left.teamRestart?.phase === right.teamRestart?.phase &&
        left.teamRestart?.deadlineAt === right.teamRestart?.deadlineAt &&
        (left.teamRestart?.phase !== 'countdown' ||
          (right.teamRestart?.phase === 'countdown' &&
            left.teamRestart.countdownEndsAt === right.teamRestart.countdownEndsAt))
      )
    case 'error':
      return (
        right.state === 'error' &&
        left.message === right.message &&
        left.failurePhase === right.failurePhase &&
        left.version === right.version &&
        left.retryable === right.retryable &&
        left.retryAction === right.retryAction &&
        left.userInitiated === right.userInitiated &&
        left.activeNudgeId === right.activeNudgeId &&
        // Recovery identity fences async actions, so same-valued recaptures must reach the renderer.
        left.recovery === right.recovery
      )
  }
}

export function isGitHubReleaseTransitionFailure(normalizedMessage: string): boolean {
  return (
    normalizedMessage.includes('unable to find latest version on github') ||
    normalizedMessage.includes('cannot find channel') ||
    normalizedMessage.includes('latest.yml') ||
    normalizedMessage.includes('latest-arm64.yml') ||
    normalizedMessage.includes('stable.yml') ||
    normalizedMessage.includes('stable-arm64.yml') ||
    normalizedMessage.includes('latest-mac.yml') ||
    normalizedMessage.includes('no published versions on github')
  )
}

export function isMissingUpdateManifestFailure(message: string): boolean {
  const normalizedMessage = message.toLowerCase()
  return (
    normalizedMessage.includes('404') &&
    (normalizedMessage.includes('cannot find channel') ||
      normalizedMessage.includes('latest.yml') ||
      normalizedMessage.includes('latest-arm64.yml') ||
      normalizedMessage.includes('stable.yml') ||
      normalizedMessage.includes('stable-arm64.yml') ||
      normalizedMessage.includes('latest-mac.yml') ||
      normalizedMessage.includes('latest-linux.yml'))
  )
}

export function isReleaseAssetsPublishingFailure(message: string): boolean {
  return message.toLowerCase().includes('latest release assets are still publishing')
}

export function isBenignCheckFailure(message: string): boolean {
  const normalizedMessage = message.toLowerCase()

  if (normalizedMessage.includes('net::err_failed')) {
    return true
  }

  // Half-published GitHub releases can fail checks without a client-side fault.
  return (
    isReleaseAssetsPublishingFailure(message) ||
    isGitHubReleaseTransitionFailure(normalizedMessage) ||
    normalizedMessage.includes('no published versions on github')
  )
}

export function createPrereleaseFallbackContext(primaryTag: string, fallbackTag: string) {
  return {
    primaryTag,
    fallbackTag,
    userInitiated: false,
    suppressedPrimaryPromiseFailureKey: null,
    suppressedPrimaryEventFailure: null,
    suppressedFallbackPromiseFailureKey: null,
    suppressedFallbackEventFailureKey: null,
    fallbackResultHandled: false,
    fallbackCheckingForUpdateSeen: false,
    retryLaunched: false
  }
}
