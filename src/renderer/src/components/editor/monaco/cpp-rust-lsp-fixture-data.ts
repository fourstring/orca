import { getDefaultSettings } from '../../../../../shared/orca-profiles/constants'
import type {
  LspDiagnostic,
  LspRequestParams,
  LspRequestResult,
  LspServerPushEvent,
  LspSessionStatusSnapshot
} from '../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { makeRepo, makeWorktree } from '../../worktree-jump/worktree-jump-palette-test-fixtures'
import {
  LOCAL_LSP_HOST_ROUTE,
  type LspEventListener,
  type LspRuntimeClient
} from '@/runtime/lsp/lsp-runtime-client'

export const FIXTURE_ROOT = '/Users/dev/native-engine'
export const CPP_SRC_PATH = `${FIXTURE_ROOT}/src/tensor_kernel.cpp`
export const CPP_HDR_PATH = `${FIXTURE_ROOT}/include/tensor_kernel.hpp`
export const RUST_FILE_PATH = `${FIXTURE_ROOT}/crates/scheduler/src/pipeline.rs`

export const fixtureRepo = { ...makeRepo(), path: FIXTURE_ROOT, displayName: 'native-engine' }
export const fixtureWorktree = makeWorktree('wt-native-lsp', 'native-engine', {
  path: FIXTURE_ROOT,
  isMainWorktree: true
})

export const CPP_SRC_CODE = `#include "tensor_kernel.hpp"

namespace orca::cuda {
float accumulate_tile(const TileView& tile, int stride) {
  int unused_lanes = stride * 2;
  return tile.dot("invalid_scalar");
}
} // namespace orca::cuda`

export const CPP_HDR_CODE = `#pragma once
#include <cstddef>

namespace orca::cuda {
struct TileView {
  const float* data;
  std::size_t length;
  float dot(float scale) const noexcept;
};

float accumulate_tile(const TileView& tile, int stride);
constexpr int kTileWidth = "bad_width";
} // namespace orca::cuda`

export const RUST_CODE = `#[derive(Debug)]
struct Batch { active: bool, tokens: usize }

pub fn active_token_counts(batches: &[Batch]) -> Vec<usize> {
    let counts = batches
        .iter()
        .filter(|batch| batch.active)
        .map(|batch| batch.tokens)
        .collect::<Vec<_>>();
    counts
}`

const makeOpenFile = (filePath: string, relativePath: string, language: string): OpenFile => ({
  id: filePath,
  filePath,
  relativePath,
  worktreeId: fixtureWorktree.id,
  language,
  isDirty: false,
  mode: 'edit'
})

export const CPP_SRC_OPEN = makeOpenFile(CPP_SRC_PATH, 'src/tensor_kernel.cpp', 'cpp')
export const RUST_OPEN = makeOpenFile(RUST_FILE_PATH, 'crates/scheduler/src/pipeline.rs', 'rust')

export const CLANGD_SESSION: LspSessionStatusSnapshot = {
  sessionKey: `local|${FIXTURE_ROOT}|clangd`,
  serverId: 'clangd',
  displayName: 'clangd',
  languageIds: ['c', 'cpp', 'cuda-cpp', 'cuda', 'objective-c', 'objective-cpp'],
  state: 'ready',
  projectRoot: FIXTURE_ROOT,
  executionHostId: 'local',
  trustedWorkspace: true,
  activeToolchainLabel: 'compile_commands.json (build)',
  activeToolchainPath: `${FIXTURE_ROOT}/build/compile_commands.json`,
  capabilities: { hoverProvider: true, definitionProvider: true }
}

export const RUST_SESSION: LspSessionStatusSnapshot = {
  sessionKey: `local|${FIXTURE_ROOT}|rust-analyzer`,
  serverId: 'rust-analyzer',
  displayName: 'rust-analyzer',
  languageIds: ['rust'],
  state: 'ready',
  projectRoot: FIXTURE_ROOT,
  executionHostId: 'local',
  trustedWorkspace: true,
  activeToolchainLabel: 'Rust (stable-x86_64-pc-windows-msvc)',
  activeToolchainPath: '/toolchains/stable/bin/rust-analyzer',
  capabilities: { hoverProvider: true, inlayHintProvider: true, definitionProvider: true }
}

const diag = (
  line: number,
  startCol: number,
  endCol: number,
  severity: 1 | 2,
  code: string,
  message: string,
  tags?: 1[]
): LspDiagnostic => ({
  range: { start: { line, character: startCol }, end: { line, character: endCol } },
  severity,
  code,
  source: 'clangd',
  ...(tags ? { tags } : {}),
  message
})

const CPP_DIAGNOSTICS_BY_PATH: Record<string, LspDiagnostic[]> = {
  [CPP_SRC_PATH]: [
    diag(4, 6, 18, 2, '-Wunused-variable', "Unused variable 'unused_lanes'", [1]),
    diag(5, 18, 34, 1, 'typecheck_convert_incompatible', "No viable conversion to 'float'")
  ],
  [CPP_HDR_PATH]: [
    diag(11, 27, 38, 1, 'init_conversion_failed', "Cannot initialize 'const int' with string")
  ]
}

const hint = (line: number, character: number, label: string, paddingLeft = true) => ({
  position: { line, character },
  kind: 1,
  ...(paddingLeft ? { paddingLeft: true } : {}),
  label
})

const RUST_INLAY_HINTS = [
  hint(4, 14, ': Vec<usize>', false),
  hint(5, 15, "Iter<'_, Batch>"),
  hint(6, 37, "Filter<Iter<'_, Batch>, _>"),
  hint(7, 34, 'Map<Filter<...>, _>'),
  hint(8, 28, 'Vec<usize>')
]

export const makeCppRustFixtureStore = (file: OpenFile) => ({
  settings: getDefaultSettings('/home/fixture'),
  repos: [fixtureRepo],
  worktreesByRepo: { [fixtureRepo.id]: [fixtureWorktree] },
  activeWorktreeId: fixtureWorktree.id,
  activeTabType: 'editor' as const,
  openFiles: [file],
  activeFileId: file.id
})

export function createCppRustFixtureLspClient(
  sessions: LspSessionStatusSnapshot[]
): LspRuntimeClient {
  const events = new Set<LspEventListener>()
  const addListener = (wrapped: LspEventListener): (() => void) => {
    events.add(wrapped)
    return () => void events.delete(wrapped)
  }
  const handleRequest = (params: LspRequestParams): LspRequestResult => {
    if (params.method === 'textDocument/switchSourceHeader') {
      const target = params.filePath.endsWith('.cpp') ? CPP_HDR_PATH : CPP_SRC_PATH
      return {
        responses: [
          { serverId: 'clangd', sessionKey: CLANGD_SESSION.sessionKey, result: `file://${target}` }
        ]
      }
    }
    if (params.method === 'textDocument/inlayHint') {
      return {
        responses: [
          {
            serverId: 'rust-analyzer',
            sessionKey: RUST_SESSION.sessionKey,
            result: RUST_INLAY_HINTS
          }
        ]
      }
    }
    return { responses: [] }
  }
  return {
    ensureSession: async () => ({ sessions }),
    syncDocument: async (_r, p) => {
      const diags = CPP_DIAGNOSTICS_BY_PATH[p.filePath]
      if (diags && (p.syncKind === 'open' || p.syncKind === 'change')) {
        queueMicrotask(() => {
          const ev: LspServerPushEvent = {
            type: 'diagnostics',
            sessionKey: CLANGD_SESSION.sessionKey,
            serverId: 'clangd',
            filePath: p.filePath,
            documentUri: p.documentUri,
            version: p.version,
            diagnostics: diags
          }
          events.forEach((fn) => fn(ev, LOCAL_LSP_HOST_ROUTE))
        })
      }
      return { syncedSessions: sessions.map((s) => s.sessionKey) }
    },
    request: async (_r, p) => handleRequest(p),
    notify: async () => ({ deliveredSessions: [] }),
    applyWorkspaceEdit: async () => ({
      applied: true,
      modifiedDiskPaths: [],
      createdPaths: [],
      deletedPaths: [],
      renamedPaths: []
    }),
    restartSession: async () => ({ restartedSessions: sessions }),
    statusList: async () => ({ sessions }),
    readExternalDefinition: async (_r, p) => ({
      filePath: p.filePath,
      content: '',
      isBinary: false,
      readOnly: true
    }),
    trackOpenDocument: () => {},
    untrackOpenDocument: () => {},
    getTrackedOpenDocuments: () => [],
    ensureEventStream: async () => undefined,
    disconnectEventStream: () => {},
    subscribeEvents: (fn) => {
      events.add(fn)
      return () => void events.delete(fn)
    },
    onDiagnostics: (l) => addListener((ev, r) => ev.type === 'diagnostics' && l(ev, r)),
    onSessionStatus: (l) => addListener((ev, r) => ev.type === 'sessionStatus' && l(ev, r)),
    onProgress: (l) => addListener((ev, r) => ev.type === 'progress' && l(ev, r)),
    onCapabilitiesChanged: (l) =>
      addListener((ev, r) => ev.type === 'capabilitiesChanged' && l(ev, r)),
    onRefresh: (l) => addListener((ev, r) => ev.type === 'refresh' && l(ev, r)),
    onLogMessage: (l) => addListener((ev, r) => ev.type === 'logMessage' && l(ev, r)),
    getSessionsForScope: () => sessions,
    subscribeSessions: () => () => {},
    dispose: () => events.clear()
  }
}
