import type { LspServerDescriptor } from '../lsp-server-descriptor'
import { BASEDPYRIGHT_SERVER_DESCRIPTOR } from './basedpyright-server-descriptor'
import { CLANGD_SERVER_DESCRIPTOR } from './clangd-server-descriptor'
import { RUFF_SERVER_DESCRIPTOR } from './ruff-server-descriptor'
import { RUST_ANALYZER_SERVER_DESCRIPTOR } from './rust-analyzer-server-descriptor'
import { VTSLS_SERVER_DESCRIPTOR } from './vtsls-server-descriptor'

export {
  BASEDPYRIGHT_SERVER_DESCRIPTOR,
  CLANGD_SERVER_DESCRIPTOR,
  RUFF_SERVER_DESCRIPTOR,
  RUST_ANALYZER_SERVER_DESCRIPTOR,
  VTSLS_SERVER_DESCRIPTOR
}

export const DEFAULT_BUILTIN_LSP_DESCRIPTORS: readonly LspServerDescriptor[] = [
  VTSLS_SERVER_DESCRIPTOR,
  BASEDPYRIGHT_SERVER_DESCRIPTOR,
  RUFF_SERVER_DESCRIPTOR,
  CLANGD_SERVER_DESCRIPTOR,
  RUST_ANALYZER_SERVER_DESCRIPTOR
]
