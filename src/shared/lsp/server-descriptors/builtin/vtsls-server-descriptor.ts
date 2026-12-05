import type { LspServerDescriptor } from '../lsp-server-descriptor'

const SHARED_INLAY_HINTS = {
  parameterNames: { enabled: 'all' },
  parameterTypes: { enabled: true },
  variableTypes: { enabled: true },
  propertyDeclarationTypes: { enabled: true },
  functionLikeReturnTypes: { enabled: true },
  enumMemberValues: { enabled: true }
} as const

const DEFAULT_MAX_TS_SERVER_MEMORY_MB = 8192

const SHARED_TS_JS_LANGUAGE_SETTINGS = {
  suggest: { autoImports: true },
  preferences: {
    includePackageJsonAutoImports: 'auto',
    preferTypeOnlyAutoImports: true
  },
  inlayHints: SHARED_INLAY_HINTS,
  tsserver: {
    maxTsServerMemory: DEFAULT_MAX_TS_SERVER_MEMORY_MB
  }
} as const

const UNTRUSTED_VTSLS_SECTION = {
  autoUseWorkspaceTsdk: false,
  tsserver: {
    globalTsdk: null,
    globalPlugins: []
  },
  experimental: {
    completion: {
      enableServerSideFuzzyMatch: true
    }
  }
} as const

const UNTRUSTED_TS_LANGUAGE_SETTINGS = {
  ...SHARED_TS_JS_LANGUAGE_SETTINGS,
  tsdk: null,
  tsserver: {
    maxTsServerMemory: DEFAULT_MAX_TS_SERVER_MEMORY_MB,
    pluginPaths: [],
    globalPlugins: []
  },
  disableAutomaticTypeAcquisition: true
} as const

export const VTSLS_SERVER_DESCRIPTOR: LspServerDescriptor = {
  id: 'vtsls',
  displayName: 'TypeScript (vtsls)',
  languageIds: ['typescript', 'typescriptreact', 'javascript', 'javascriptreact'],
  fileExtensions: ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'],
  rootMarkers: ['tsconfig.json', 'jsconfig.json', 'package.json'],
  singleFileSupport: true,
  diffSnapshotStrategy: 'shadow-sibling',
  companionRole: 'primary',
  heavyweight: true,
  source: 'builtin',
  commandCandidates: [
    {
      command: 'node_modules/.bin/vtsls',
      args: ['--stdio'],
      source: 'workspace',
      requiresWorkspaceTrust: true
    },
    {
      command: 'vtsls',
      args: ['--stdio'],
      source: 'system'
    },
    {
      command: 'bunx',
      args: ['--bun', '@vtsls/language-server', '--stdio'],
      source: 'managed'
    },
    {
      command: 'npx',
      args: ['--yes', '@vtsls/language-server', '--stdio'],
      source: 'managed'
    }
  ],
  defaultSettings: {
    vtsls: {
      autoUseWorkspaceTsdk: true,
      experimental: {
        completion: {
          enableServerSideFuzzyMatch: true
        }
      }
    },
    typescript: SHARED_TS_JS_LANGUAGE_SETTINGS,
    javascript: SHARED_TS_JS_LANGUAGE_SETTINGS
  },
  workspaceTrust: {
    allowUntrustedStaticMode: true,
    // Block workspace tsdk and tsserver plugins when the workspace is untrusted.
    untrustedInitializationOptions: {
      vtsls: UNTRUSTED_VTSLS_SECTION,
      typescript: UNTRUSTED_TS_LANGUAGE_SETTINGS
    },
    untrustedSettings: {
      vtsls: UNTRUSTED_VTSLS_SECTION,
      typescript: UNTRUSTED_TS_LANGUAGE_SETTINGS,
      javascript: {
        ...SHARED_TS_JS_LANGUAGE_SETTINGS,
        tsserver: {
          maxTsServerMemory: DEFAULT_MAX_TS_SERVER_MEMORY_MB,
          pluginPaths: [],
          globalPlugins: []
        },
        disableAutomaticTypeAcquisition: true
      }
    }
  }
}
