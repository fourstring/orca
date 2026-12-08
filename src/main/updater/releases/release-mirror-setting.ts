import { getReleaseNotesUrlForVersion } from '../../../shared/updater/release-channel'
import { resolveGithubReleaseMirrorUrl } from '../../../shared/updater/release-mirror'

let readMirrorSetting: (() => string | undefined) | null = null

/** Register after settings initialization; reread on every update check so changes apply immediately. */
export function setGithubReleaseMirrorSettingReader(read: (() => string | undefined) | null): void {
  readMirrorSetting = read
}

export function configuredGithubReleaseMirror(
  env: Record<string, string | undefined> = process.env
): string | null {
  return resolveGithubReleaseMirrorUrl(readMirrorSetting?.(), env)
}

/** Standard stable checks on a mirror resolve via `releases/latest` directly because mirrors rarely serve `releases.atom`. */
export function shouldSkipAtomForMirror(selection: {
  includePrerelease: boolean
  isPerfCheck: boolean
  minimumVersion?: string
  delayDays: number
}): boolean {
  return (
    configuredGithubReleaseMirror() !== null &&
    !selection.includePrerelease &&
    !selection.isPerfCheck &&
    !selection.minimumVersion &&
    selection.delayDays === 0
  )
}

export function getMirrorReleaseNotesUrl(version: string, skipMirrorUrl: boolean): string | null {
  const mirror = skipMirrorUrl ? null : configuredGithubReleaseMirror()
  return mirror ? getReleaseNotesUrlForVersion(version, mirror) : null
}
