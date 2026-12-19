import { describe, expect, it } from 'vitest'
import {
  extractReleaseTagFromRedirectLocation,
  getGithubReleaseDownloadUrl,
  getGithubReleaseLatestUrl,
  getGithubReleaseTagUrl,
  normalizeGithubReleaseMirrorUrl,
  resolveGithubReleaseMirrorUrl
} from './release-mirror'

describe('github release mirror', () => {
  it('normalizes valid prefix URLs and rejects credentials, queries, and non-http protocols', () => {
    expect(normalizeGithubReleaseMirrorUrl('  https://mirror.corp.internal/gh///  ')).toEqual({
      ok: true,
      value: 'https://mirror.corp.internal/gh'
    })
    expect(normalizeGithubReleaseMirrorUrl('')).toEqual({ ok: true, value: '' })
    expect(normalizeGithubReleaseMirrorUrl('ftp://mirror.corp.internal/gh').ok).toBe(false)
    expect(normalizeGithubReleaseMirrorUrl('https://user:pass@mirror.corp.internal/gh').ok).toBe(
      false
    )
    expect(normalizeGithubReleaseMirrorUrl('https://mirror.corp.internal/gh?foo=1').ok).toBe(false)
  })

  it('prefers persisted setting over ORCA_GITHUB_RELEASE_MIRROR env var', () => {
    expect(
      resolveGithubReleaseMirrorUrl('https://settings.corp.internal/gh/', {
        ORCA_GITHUB_RELEASE_MIRROR: 'https://env.corp.internal/gh'
      })
    ).toBe('https://settings.corp.internal/gh')
    expect(
      resolveGithubReleaseMirrorUrl('', {
        ORCA_GITHUB_RELEASE_MIRROR: 'https://env.corp.internal/gh/'
      })
    ).toBe('https://env.corp.internal/gh')
    expect(resolveGithubReleaseMirrorUrl('', {})).toBeNull()
  })

  it('builds prefixed latest, tag, and download release URLs', () => {
    const mirror = 'https://mirror.corp.internal:8443/prefix'
    expect(getGithubReleaseLatestUrl('fourstring/orca', mirror)).toBe(
      'https://mirror.corp.internal:8443/prefix/fourstring/orca/releases/latest'
    )
    expect(getGithubReleaseTagUrl('fourstring/orca', 'v1.4.214-custom.0.2.0', mirror)).toBe(
      'https://mirror.corp.internal:8443/prefix/fourstring/orca/releases/tag/v1.4.214-custom.0.2.0'
    )
    expect(getGithubReleaseDownloadUrl('fourstring/orca', 'v1.4.214-custom.0.2.0', mirror)).toBe(
      'https://mirror.corp.internal:8443/prefix/fourstring/orca/releases/download/v1.4.214-custom.0.2.0'
    )
  })

  it('extracts tags from rewritten, unprefixed, and verbatim GitHub redirects while rejecting other origins or repos', () => {
    const mirror = 'https://mirror.corp.internal:8443/gh'
    expect(
      extractReleaseTagFromRedirectLocation(
        'https://mirror.corp.internal:8443/gh/fourstring/orca/releases/tag/v1.4.214-custom.0.2.0',
        'fourstring/orca',
        mirror
      )
    ).toBe('v1.4.214-custom.0.2.0')
    expect(
      extractReleaseTagFromRedirectLocation(
        '/gh/fourstring/orca/releases/tag/v1.4.214-custom.0.2.0',
        'fourstring/orca',
        mirror
      )
    ).toBe('v1.4.214-custom.0.2.0')
    expect(
      extractReleaseTagFromRedirectLocation(
        '/fourstring/orca/releases/tag/v1.4.214-custom.0.2.0',
        'fourstring/orca',
        mirror
      )
    ).toBe('v1.4.214-custom.0.2.0')
    expect(
      extractReleaseTagFromRedirectLocation(
        'https://github.com/fourstring/orca/releases/tag/v1.4.214-custom.0.2.0',
        'fourstring/orca',
        mirror
      )
    ).toBe('v1.4.214-custom.0.2.0')

    // Security boundaries: reject foreign origin, foreign repo, nested path, and direct-mode non-GitHub redirect.
    expect(
      extractReleaseTagFromRedirectLocation(
        'https://evil.example/gh/fourstring/orca/releases/tag/v1.4.214-custom.0.2.0',
        'fourstring/orca',
        mirror
      )
    ).toBeNull()
    expect(
      extractReleaseTagFromRedirectLocation(
        'https://mirror.corp.internal:8443/gh/other/repo/releases/tag/v1.4.214-custom.0.2.0',
        'fourstring/orca',
        mirror
      )
    ).toBeNull()
    expect(
      extractReleaseTagFromRedirectLocation(
        'https://mirror.corp.internal:8443/gh/fourstring/orca/releases/tag/v1.0.0/extra',
        'fourstring/orca',
        mirror
      )
    ).toBeNull()
    expect(
      extractReleaseTagFromRedirectLocation(
        'https://mirror.corp.internal:8443/gh/fourstring/orca/releases/tag/v1.4.214-custom.0.2.0',
        'fourstring/orca',
        null
      )
    ).toBeNull()
  })
})
