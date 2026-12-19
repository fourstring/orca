import type { LspServerDescriptor } from '../lsp-server-descriptor'

const BASEDPYRIGHT_INLAY_HINTS = {
  variableTypes: true,
  callArgumentNames: true,
  functionReturnTypes: true,
  genericTypes: true
} as const

const BASEDPYRIGHT_ANALYSIS_SETTINGS = {
  typeCheckingMode: 'standard',
  autoImportCompletions: true,
  autoSearchPaths: true,
  useLibraryCodeForTypes: true,
  diagnosticMode: 'openFilesOnly',
  semanticTokens: true,
  inlayHints: BASEDPYRIGHT_INLAY_HINTS
} as const

const UNTRUSTED_BASEDPYRIGHT_ANALYSIS_SETTINGS = {
  ...BASEDPYRIGHT_ANALYSIS_SETTINGS,
  importStrategy: 'useBundled'
} as const

export const BASEDPYRIGHT_SERVER_DESCRIPTOR: LspServerDescriptor = {
  id: 'basedpyright',
  displayName: 'BasedPyright',
  languageIds: ['python'],
  fileExtensions: ['.py', '.pyi'],
  rootMarkers: [
    'pyrightconfig.json',
    'pyproject.toml',
    'setup.py',
    'setup.cfg',
    'requirements.txt',
    'Pipfile'
  ],
  singleFileSupport: true,
  diffSnapshotStrategy: 'shadow-sibling',
  companionRole: 'primary',
  heavyweight: true,
  source: 'builtin',
  commandCandidates: [
    {
      command: '.venv/bin/basedpyright-langserver',
      args: ['--stdio'],
      source: 'workspace',
      requiresWorkspaceTrust: true
    },
    {
      command: '.venv/Scripts/basedpyright-langserver.exe',
      args: ['--stdio'],
      source: 'workspace',
      requiresWorkspaceTrust: true
    },
    {
      command: 'basedpyright-langserver',
      args: ['--stdio'],
      source: 'system'
    },
    {
      command: 'uvx',
      args: ['--from', 'basedpyright', 'basedpyright-langserver', '--stdio'],
      source: 'managed'
    },
    {
      command: 'npx',
      args: ['--yes', 'basedpyright-langserver', '--stdio'],
      source: 'managed'
    }
  ],
  defaultSettings: {
    basedpyright: {
      analysis: BASEDPYRIGHT_ANALYSIS_SETTINGS
    },
    python: {
      analysis: BASEDPYRIGHT_ANALYSIS_SETTINGS
    }
  },
  watchedFileGlobs: ['**/*.py', '**/*.pyi', '**/pyrightconfig.json', '**/pyproject.toml'],
  workspaceTrust: {
    allowUntrustedStaticMode: true,
    untrustedInitializationOptions: {
      basedpyright: {
        importStrategy: 'useBundled',
        analysis: UNTRUSTED_BASEDPYRIGHT_ANALYSIS_SETTINGS
      },
      python: {
        analysis: UNTRUSTED_BASEDPYRIGHT_ANALYSIS_SETTINGS
      }
    },
    untrustedSettings: {
      basedpyright: {
        importStrategy: 'useBundled',
        analysis: UNTRUSTED_BASEDPYRIGHT_ANALYSIS_SETTINGS
      },
      python: {
        analysis: UNTRUSTED_BASEDPYRIGHT_ANALYSIS_SETTINGS
      }
    }
  }
}
