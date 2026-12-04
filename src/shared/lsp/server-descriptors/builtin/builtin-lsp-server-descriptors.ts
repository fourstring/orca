import type { LspServerDescriptor } from '../lsp-server-descriptor'
import { CLANGD_SERVER_DESCRIPTOR } from './clangd-server-descriptor'
import { RUST_ANALYZER_SERVER_DESCRIPTOR } from './rust-analyzer-server-descriptor'
import { VTSLS_SERVER_DESCRIPTOR } from './vtsls-server-descriptor'

export { CLANGD_SERVER_DESCRIPTOR, RUST_ANALYZER_SERVER_DESCRIPTOR, VTSLS_SERVER_DESCRIPTOR }

export const BUILTIN_LSP_SERVER_DESCRIPTORS: readonly LspServerDescriptor[] = [
  VTSLS_SERVER_DESCRIPTOR,
  CLANGD_SERVER_DESCRIPTOR,
  RUST_ANALYZER_SERVER_DESCRIPTOR
]
