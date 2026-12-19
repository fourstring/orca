import { describe, expect, it } from 'vitest'
import {
  buildCustomReleaseNotes,
  extractChangelogSection,
  findPreviousCustomTag,
  formatCommitsAsChangelog
} from './build-custom-release-notes.mjs'

describe('build-custom-release-notes', () => {
  it('selects the latest lower custom tag before the current release', () => {
    const tags = [
      'v1.4.214',
      'v1.4.214-custom.0.1.0',
      'v1.4.214-custom.0.2.0',
      'v1.4.214-custom.0.2.2',
      'v1.4.214-custom.0.3.0',
      'v1.4.214-custom.0.4.0'
    ]
    expect(findPreviousCustomTag(tags, 'v1.4.214-custom.0.3.0')).toBe('v1.4.214-custom.0.2.2')
    expect(
      findPreviousCustomTag(['v1.4.214', 'v1.4.214-custom.0.1.0'], 'v1.4.214-custom.0.1.0')
    ).toBe('v1.4.214')
  })

  it('prefers matching CHANGELOG.md section and demotes h3 headings under What is Changed', () => {
    const changelogText = [
      '# Changelog',
      '',
      '## [1.4.214-custom.0.3.0] - 2026-12-08',
      '',
      '### Features',
      '- Enable full LSP semantic highlighting synced with Orca themes',
      '',
      '### Bug Fixes',
      '- Fix release changelog popup rendering',
      '',
      '## [1.4.214-custom.0.2.2] - 2026-12-08',
      '',
      '- Older entry'
    ].join('\n')

    expect(extractChangelogSection(changelogText, '1.4.214-custom.0.3.0')).toBe(
      [
        '#### Features',
        '- Enable full LSP semantic highlighting synced with Orca themes',
        '',
        '#### Bug Fixes',
        '- Fix release changelog popup rendering'
      ].join('\n')
    )

    const notes = buildCustomReleaseNotes({
      version: '1.4.214-custom.0.3.0',
      tag: 'v1.4.214-custom.0.3.0',
      repo: 'fourstring/orca',
      targetSha: '1fdbd360e1234567',
      previousTag: 'v1.4.214-custom.0.2.2',
      changelogText,
      commits: [{ sha: 'aaaaaaaa', subject: 'feat(editor): ignored fallback commit' }]
    })

    expect(notes).toContain(
      'Custom Orca release **v1.4.214-custom.0.3.0** (x86_64) built from commit `1fdbd360`.'
    )
    expect(notes).toContain("### What's Changed")
    expect(notes).toContain(
      '#### Features\n- Enable full LSP semantic highlighting synced with Orca themes'
    )
    expect(notes).not.toContain('ignored fallback commit')
    expect(notes).toContain(
      '**Full Changelog**: https://github.com/fourstring/orca/compare/v1.4.214-custom.0.2.2...v1.4.214-custom.0.3.0'
    )
    expect(notes).toContain('### Assets')
  })

  it('falls back to GitHub generate-notes PR list when CHANGELOG.md lacks the version', () => {
    const notes = buildCustomReleaseNotes({
      version: '1.4.214-custom.0.3.0',
      tag: 'v1.4.214-custom.0.3.0',
      repo: 'fourstring/orca',
      targetSha: '1fdbd360e1234567',
      previousTag: 'v1.4.214-custom.0.2.2',
      generatedNotesBody: [
        "## What's Changed",
        '* Enable semantic highlighting by @fourstring in https://github.com/fourstring/orca/pull/10',
        '',
        '**Full Changelog**: https://github.com/fourstring/orca/compare/v1.4.214-custom.0.2.2...v1.4.214-custom.0.3.0'
      ].join('\n'),
      commits: [{ sha: '1fdbd360', subject: 'feat(editor): duplicate direct commit' }]
    })

    expect(notes).toContain(
      '* Enable semantic highlighting by @fourstring in https://github.com/fourstring/orca/pull/10'
    )
    expect(notes).not.toContain('duplicate direct commit')
    expect(notes.match(/\*\*Full Changelog\*\*/g)).toHaveLength(1)
  })

  it('groups conventional commits and drops release bump commits when neither changelog nor PRs exist', () => {
    const formatted = formatCommitsAsChangelog([
      { sha: '1fdbd360e99', subject: 'feat(editor): enable full LSP semantic highlighting' },
      { sha: 'e4a570fff11', subject: 'fix(lsp): inherit login-shell environment' },
      {
        sha: 'f2f757d4422',
        subject: 'chore(release): bump custom version to 1.4.214-custom.0.2.2'
      },
      { sha: 'abc12345678', subject: 'perf: speed up startup' }
    ])

    expect(formatted).toBe(
      [
        '#### Features',
        '- **editor**: enable full LSP semantic highlighting (`1fdbd360`)',
        '',
        '#### Bug Fixes',
        '- **lsp**: inherit login-shell environment (`e4a570ff`)',
        '',
        '#### Improvements',
        '- speed up startup (`abc12345`)'
      ].join('\n')
    )
  })
})
