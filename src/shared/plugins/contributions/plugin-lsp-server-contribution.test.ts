import { describe, expect, it } from 'vitest'
import { LspServerDescriptorSchema } from '../../lsp/server-descriptors/lsp-server-descriptor'
import { parsePluginManifest } from '../manifest/plugin-manifest'
import {
  PLUGIN_LSP_SERVERS_SINCE,
  toPluginLspServerDescriptor
} from './plugin-lsp-server-contribution'

function buildManifest(overrides: Record<string, unknown> = {}) {
  return {
    manifestVersion: 2,
    id: 'gleam',
    name: 'Gleam',
    version: '1.0.0',
    execution: 'declarative',
    engines: { orca: `>=${PLUGIN_LSP_SERVERS_SINCE}` },
    contributes: {
      syntaxes: [
        {
          id: 'gleam',
          title: 'Gleam',
          scopeName: 'source.gleam',
          path: 'syntaxes/gleam.tmLanguage.json',
          extensions: ['.gleam'],
          filenames: ['gleam.toml']
        }
      ],
      lspServers: [
        {
          id: 'gleam-lsp',
          displayName: 'Gleam Language Server',
          languageIds: ['gleam'],
          fileExtensions: ['.gleam'],
          command: 'gleam',
          args: ['lsp'],
          env: { GLEAM_LOG: 'info' },
          rootMarkers: ['gleam.toml', '.git'],
          singleFileSupport: false,
          companionRole: 'primary',
          initializationOptions: { checkOnSave: true },
          defaultSettings: { gleam: { formatOnSave: true } },
          watchedFileGlobs: ['**/*.gleam', 'gleam.toml']
        }
      ]
    },
    ...overrides
  }
}

describe('pluginLspServerContribution', () => {
  it('parses a language plugin manifest with syntaxes and lspServers and converts to LspServerDescriptor', () => {
    const parsed = parsePluginManifest(buildManifest())
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) {
      return
    }

    const [contribution] = parsed.manifest.contributes.lspServers
    expect(contribution).toBeDefined()

    const descriptor = toPluginLspServerDescriptor('acme.gleam', contribution)
    expect(LspServerDescriptorSchema.parse(descriptor)).toEqual(descriptor)
    expect(descriptor).toEqual({
      id: 'gleam-lsp',
      displayName: 'Gleam Language Server',
      languageIds: ['gleam'],
      fileExtensions: ['.gleam'],
      rootMarkers: ['gleam.toml', '.git'],
      singleFileSupport: false,
      diffSnapshotStrategy: 'shadow-sibling',
      companionRole: 'primary',
      commandCandidates: [
        {
          command: 'gleam',
          args: ['lsp'],
          env: { GLEAM_LOG: 'info' },
          source: 'plugin'
        }
      ],
      initializationOptions: { checkOnSave: true },
      defaultSettings: { gleam: { formatOnSave: true } },
      watchedFileGlobs: ['**/*.gleam', 'gleam.toml'],
      source: 'plugin',
      pluginId: 'acme.gleam'
    })
  })

  it('allows safe plugin-relative executable paths and applies descriptor defaults', () => {
    const parsed = parsePluginManifest(
      buildManifest({
        contributes: {
          lspServers: [
            {
              id: 'gleam-bundled',
              languageIds: ['gleam'],
              command: './bin/gleam-lsp'
            }
          ]
        }
      })
    )
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) {
      return
    }

    const descriptor = toPluginLspServerDescriptor(
      'acme.gleam',
      parsed.manifest.contributes.lspServers[0]
    )
    expect(descriptor.displayName).toBe('gleam-bundled')
    expect(descriptor.rootMarkers).toEqual([])
    expect(descriptor.singleFileSupport).toBe(true)
    expect(descriptor.diffSnapshotStrategy).toBe('shadow-sibling')
    expect(descriptor.commandCandidates[0]?.command).toBe('./bin/gleam-lsp')
  })

  it('rejects duplicate lspServers ids within the same manifest', () => {
    const server = {
      id: 'gleam-lsp',
      languageIds: ['gleam'],
      command: 'gleam'
    }
    const parsed = parsePluginManifest(
      buildManifest({
        contributes: {
          lspServers: [server, { ...server, command: 'gleam-alt' }]
        }
      })
    )
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) {
      expect(parsed.error).toContain('duplicate lspServers id: gleam-lsp')
    }
  })

  it('rejects unsafe command traversal, absolute paths, and shell metacharacters', () => {
    const unsafeCommands = [
      '../bin/evil',
      'bin/../../evil',
      '..\\evil.exe',
      '/usr/bin/gleam',
      'C:\\Windows\\System32\\cmd.exe',
      'gleam; rm -rf /',
      'gleam && whoami',
      '$(whoami)',
      '`id`',
      'gleam | cat',
      'gleam lsp'
    ]
    for (const command of unsafeCommands) {
      const parsed = parsePluginManifest(
        buildManifest({
          contributes: {
            lspServers: [
              {
                id: 'gleam-lsp',
                languageIds: ['gleam'],
                command
              }
            ]
          }
        })
      )
      expect(parsed.ok, `expected command "${command}" to be rejected`).toBe(false)
    }
  })

  it('rejects lspServers in a data execution profile manifest', () => {
    const parsed = parsePluginManifest(
      buildManifest({
        execution: 'data',
        contributes: {
          lspServers: [
            {
              id: 'gleam-lsp',
              languageIds: ['gleam'],
              command: 'gleam'
            }
          ]
        }
      })
    )
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) {
      expect(parsed.error).toContain('declarative')
    }
  })
})
