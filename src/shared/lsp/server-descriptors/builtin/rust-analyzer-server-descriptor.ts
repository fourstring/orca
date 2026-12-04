import type { LspServerDescriptor } from '../lsp-server-descriptor'

const RUST_ANALYZER_INLAY_HINTS = {
  chainingHints: { enable: true },
  typeHints: { enable: true },
  parameterHints: { enable: true }
} as const

const RUST_ANALYZER_TRUSTED_SETTINGS = {
  cargo: {
    buildScripts: { enable: true }
  },
  procMacro: { enable: true },
  checkOnSave: true,
  inlayHints: RUST_ANALYZER_INLAY_HINTS,
  lens: { enable: true }
} as const

const RUST_ANALYZER_UNTRUSTED_SETTINGS = {
  cargo: {
    buildScripts: { enable: false },
    runBuildScripts: false
  },
  procMacro: {
    enable: false,
    attributes: { enable: false }
  },
  rustc: { source: null },
  checkOnSave: false,
  check: {
    enable: false,
    command: '',
    workspace: false
  },
  inlayHints: RUST_ANALYZER_INLAY_HINTS,
  lens: { enable: false }
} as const

export const RUST_ANALYZER_SERVER_DESCRIPTOR: LspServerDescriptor = {
  id: 'rust-analyzer',
  displayName: 'rust-analyzer',
  languageIds: ['rust'],
  fileExtensions: ['.rs'],
  rootMarkers: ['Cargo.toml', 'rust-project.json'],
  singleFileSupport: true,
  // Hunk-mapped diff mode preserves Cargo module-tree resolution for historical snapshots.
  diffSnapshotStrategy: 'hunk-mapped',
  companionRole: 'primary',
  heavyweight: true,
  source: 'builtin',
  watchedFileGlobs: [
    '**/Cargo.toml',
    '**/Cargo.lock',
    '**/rust-project.json',
    '**/rust-toolchain.toml',
    '**/rust-toolchain'
  ],
  commandCandidates: [
    {
      command: 'rust-analyzer',
      args: [],
      source: 'system'
    }
  ],
  initializationOptions: RUST_ANALYZER_TRUSTED_SETTINGS,
  defaultSettings: {
    'rust-analyzer': RUST_ANALYZER_TRUSTED_SETTINGS,
    ...RUST_ANALYZER_TRUSTED_SETTINGS
  },
  workspaceTrust: {
    allowUntrustedStaticMode: true,
    untrustedInitializationOptions: RUST_ANALYZER_UNTRUSTED_SETTINGS,
    untrustedSettings: {
      'rust-analyzer': RUST_ANALYZER_UNTRUSTED_SETTINGS,
      ...RUST_ANALYZER_UNTRUSTED_SETTINGS
    }
  }
}
