import type { LspServerDescriptor } from '../lsp-server-descriptor'

const CLANGD_DEFAULT_ARGS = [
  '--offset-encoding=utf-16',
  '--background-index',
  '--clang-tidy',
  '--header-insertion=iwyu',
  '--completion-style=detailed',
  '--query-driver=**'
] as const

export const CLANGD_SERVER_DESCRIPTOR: LspServerDescriptor = {
  id: 'clangd',
  displayName: 'clangd',
  languageIds: ['c', 'cpp', 'cuda-cpp', 'cuda', 'objective-c', 'objective-cpp'],
  fileExtensions: [
    '.c',
    '.h',
    '.cc',
    '.cpp',
    '.cxx',
    '.c++',
    '.hh',
    '.hpp',
    '.hxx',
    '.h++',
    '.cu',
    '.cuh',
    '.m',
    '.mm'
  ],
  rootMarkers: [
    'compile_commands.json',
    'compile_flags.txt',
    '.clangd',
    'CMakeLists.txt',
    'Makefile',
    'meson.build',
    'BUILD.bazel'
  ],
  singleFileSupport: true,
  diffSnapshotStrategy: 'shadow-sibling',
  companionRole: 'primary',
  heavyweight: true,
  source: 'builtin',
  watchedFileGlobs: ['**/compile_commands.json', '**/compile_flags.txt', '**/.clangd'],
  commandCandidates: [
    {
      command: 'clangd',
      args: CLANGD_DEFAULT_ARGS,
      source: 'system'
    }
  ],
  workspaceTrust: {
    allowUntrustedStaticMode: true,
    // Strip --query-driver in untrusted workspaces so clangd never invokes arbitrary repo compilers.
    disallowedUntrustedArgs: ['--query-driver', '-query-driver']
  }
}
