import type { Translate } from '@/i18n/use-translate'
import { comparePlainSemver } from '../../../../../shared/app-lifecycle/identity/orca-composite-version'
import type { IncomparableVersionWarning } from '../../../../../shared/updater/update-status-types'

export function describeIncomparableVersionWarning(
  warning: IncomparableVersionWarning,
  t: Translate
): string {
  const upstreamMovedForward =
    comparePlainSemver(warning.targetUpstreamVersion, warning.currentUpstreamVersion) > 0
  return upstreamMovedForward
    ? t(
        'updates.incomparable.upstreamNewerProjectLower',
        'Upstream base is newer ({{targetUpstream}} vs {{currentUpstream}}), while custom project version is lower ({{targetProject}} vs {{currentProject}}). Automatic update was skipped so you can decide.',
        {
          targetUpstream: warning.targetUpstreamVersion,
          currentUpstream: warning.currentUpstreamVersion,
          targetProject: warning.targetProjectVersion,
          currentProject: warning.currentProjectVersion
        }
      )
    : t(
        'updates.incomparable.projectNewerUpstreamLower',
        'Custom project version is newer ({{targetProject}} vs {{currentProject}}), while upstream base is lower ({{targetUpstream}} vs {{currentUpstream}}). Automatic update was skipped so you can decide.',
        {
          targetProject: warning.targetProjectVersion,
          currentProject: warning.currentProjectVersion,
          targetUpstream: warning.targetUpstreamVersion,
          currentUpstream: warning.currentUpstreamVersion
        }
      )
}
