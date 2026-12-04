import type { LspServerDescriptor } from '../lsp-server-descriptor'
import { BASEDPYRIGHT_SERVER_DESCRIPTOR } from './basedpyright-server-descriptor'
import { RUFF_SERVER_DESCRIPTOR } from './ruff-server-descriptor'
import { VTSLS_SERVER_DESCRIPTOR } from './vtsls-server-descriptor'

export const DEFAULT_BUILTIN_LSP_DESCRIPTORS: readonly LspServerDescriptor[] = [
  VTSLS_SERVER_DESCRIPTOR,
  BASEDPYRIGHT_SERVER_DESCRIPTOR,
  RUFF_SERVER_DESCRIPTOR
]
