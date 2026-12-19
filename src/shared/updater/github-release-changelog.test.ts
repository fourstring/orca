import { describe, expect, it } from 'vitest'
import {
  parseGithubReleaseAtomChangelog,
  parseGithubReleaseMarkdownChangelog
} from './github-release-changelog'

describe('github-release-changelog', () => {
  it('parses custom release notes from Atom XML, computes releasesBehind, and rewrites mirror URLs', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>tag:github.com,2008:Repository/1/v1.4.214-custom.0.3.0</id>
    <link rel="alternate" type="text/html" href="https://mirror.example.com/fourstring/orca/releases/tag/v1.4.214-custom.0.3.0"/>
    <title>Orca Custom v1.4.214-custom.0.3.0</title>
    <content type="html">&lt;p&gt;Custom Orca release &lt;strong&gt;v1.4.214-custom.0.3.0&lt;/strong&gt; (x86_64) built from commit &lt;code&gt;1fdbd360&lt;/code&gt;.&lt;/p&gt;
&lt;h3&gt;What&amp;#39;s Changed&lt;/h3&gt;
&lt;h4&gt;Features&lt;/h4&gt;
&lt;ul&gt;
&lt;li&gt;&lt;strong&gt;editor&lt;/strong&gt;: Enable full LSP semantic highlighting synced with Orca themes&lt;/li&gt;
&lt;li&gt;&lt;strong&gt;updater&lt;/strong&gt;: Display custom changelogs in update popups&lt;/li&gt;
&lt;/ul&gt;
&lt;p&gt;&lt;strong&gt;Full Changelog&lt;/strong&gt;: &lt;a href="https://github.com/fourstring/orca/compare/v1.4.214-custom.0.2.2...v1.4.214-custom.0.3.0"&gt;compare&lt;/a&gt;&lt;/p&gt;
&lt;h3&gt;Assets&lt;/h3&gt;
&lt;ul&gt;&lt;li&gt;orca-windows-setup.exe&lt;/li&gt;&lt;/ul&gt;</content>
  </entry>
  <entry>
    <id>tag:github.com,2008:Repository/1/v1.4.214-custom.0.2.2</id>
    <link rel="alternate" type="text/html" href="https://github.com/fourstring/orca/releases/tag/v1.4.214-custom.0.2.2"/>
    <title>Orca Custom v1.4.214-custom.0.2.2</title>
    <content type="html">&lt;p&gt;Custom Orca release &lt;strong&gt;v1.4.214-custom.0.2.2&lt;/strong&gt; (x86_64) built from commit &lt;code&gt;f2f757d4&lt;/code&gt;.&lt;/p&gt;
&lt;h3&gt;Assets&lt;/h3&gt;
&lt;ul&gt;&lt;li&gt;orca-windows-setup.exe&lt;/li&gt;&lt;/ul&gt;</content>
  </entry>
  <entry>
    <id>tag:github.com,2008:Repository/1/v1.4.214-custom.0.2.1</id>
    <link rel="alternate" type="text/html" href="https://github.com/fourstring/orca/releases/tag/v1.4.214-custom.0.2.1"/>
    <title>Orca Custom v1.4.214-custom.0.2.1</title>
    <content type="html">&lt;p&gt;Older&lt;/p&gt;</content>
  </entry>
</feed>`

    const result = parseGithubReleaseAtomChangelog({
      xml,
      incomingVersion: '1.4.214-custom.0.3.0',
      localVersion: '1.4.214-custom.0.2.1',
      repo: 'fourstring/orca',
      mirror: 'https://mirror.example.com'
    })

    expect(result).toEqual({
      matchedEntry: true,
      changelog: {
        release: {
          title: 'v1.4.214-custom.0.3.0',
          description: [
            '• editor: Enable full LSP semantic highlighting synced with Orca themes',
            '• updater: Display custom changelogs in update popups'
          ].join('\n'),
          releaseNotesUrl:
            'https://mirror.example.com/fourstring/orca/releases/tag/v1.4.214-custom.0.3.0'
        },
        releasesBehind: 2
      }
    })

    const legacyResult = parseGithubReleaseAtomChangelog({
      xml,
      incomingVersion: '1.4.214-custom.0.2.2',
      localVersion: '1.4.214-custom.0.2.1',
      repo: 'fourstring/orca'
    })
    expect(legacyResult).toEqual({ matchedEntry: true, changelog: null })
  })

  it('parses Markdown release notes with multiple categories and strips Assets and Full Changelog', () => {
    const changelog = parseGithubReleaseMarkdownChangelog({
      release: {
        name: 'Orca Custom v1.4.214-custom.0.3.0',
        html_url: 'https://github.com/fourstring/orca/releases/tag/v1.4.214-custom.0.3.0',
        body: [
          'Custom Orca release **v1.4.214-custom.0.3.0** (x86_64) built from commit `1fdbd360`.',
          '',
          "### What's Changed",
          '',
          '#### Features',
          '- **editor**: Full LSP semantic highlighting (`textDocument/semanticTokens/full`)',
          '',
          '#### Bug Fixes',
          '* Preserve `PYTHON_USERBASE` outside workspace by @fourstring in https://github.com/fourstring/orca/pull/18',
          '',
          '**Full Changelog**: https://github.com/fourstring/orca/compare/v1.4.214-custom.0.2.2...v1.4.214-custom.0.3.0',
          '',
          '### Assets',
          '- **Windows Installer (x64)**: `orca-windows-setup.exe`'
        ].join('\n')
      },
      incomingVersion: '1.4.214-custom.0.3.0',
      repo: 'fourstring/orca'
    })

    expect(changelog).toEqual({
      release: {
        title: 'v1.4.214-custom.0.3.0',
        description: [
          'Features',
          '• editor: Full LSP semantic highlighting (textDocument/semanticTokens/full)',
          'Bug Fixes',
          '• Preserve PYTHON_USERBASE outside workspace (#18)'
        ].join('\n'),
        releaseNotesUrl: 'https://github.com/fourstring/orca/releases/tag/v1.4.214-custom.0.3.0'
      },
      releasesBehind: null
    })
  })
})
