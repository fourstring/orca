import type { LspServerDescriptor } from '../lsp-server-descriptor'

const DEFAULT_RUFF_LSP_SETTINGS = {
  lint: {
    enable: true
  },
  fixAll: true,
  organizeImports: true,
  showSyntaxErrors: true,
  codeAction: {
    fixViolation: {
      enable: true
    },
    disableRuleComment: {
      enable: true
    }
  }
} as const

export const RUFF_SERVER_DESCRIPTOR: LspServerDescriptor = {
  id: 'ruff',
  displayName: 'Ruff',
  languageIds: ['python'],
  fileExtensions: ['.py', '.pyi'],
  rootMarkers: ['ruff.toml', '.ruff.toml', 'pyproject.toml'],
  singleFileSupport: true,
  diffSnapshotStrategy: 'shadow-sibling',
  companionRole: 'companion',
  heavyweight: false,
  source: 'builtin',
  commandCandidates: [
    {
      command: '.venv/bin/ruff',
      args: ['server'],
      source: 'workspace',
      requiresWorkspaceTrust: true
    },
    {
      command: '.venv/Scripts/ruff.exe',
      args: ['server'],
      source: 'workspace',
      requiresWorkspaceTrust: true
    },
    {
      command: 'ruff',
      args: ['server'],
      source: 'system'
    },
    {
      command: 'uvx',
      args: ['ruff', 'server'],
      source: 'managed'
    }
  ],
  initializationOptions: {
    settings: DEFAULT_RUFF_LSP_SETTINGS
  },
  defaultSettings: {
    ruff: DEFAULT_RUFF_LSP_SETTINGS,
    codeActionsOnSave: {
      'source.fixAll.ruff': 'explicit',
      'source.organizeImports.ruff': 'explicit'
    }
  },
  watchedFileGlobs: ['**/*.py', '**/*.pyi', '**/ruff.toml', '**/.ruff.toml', '**/pyproject.toml'],
  workspaceTrust: {
    allowUntrustedStaticMode: true
  }
}
