import type { LspServerDescriptor } from '../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import { isPlainObjectRecord } from '../process-launch/lsp-file-uri-codec'
import { lookupConfigurationSection } from '../session-pool/lsp-client-capabilities'
import type { LspConfigurationQueryItem } from '../session-pool/lsp-session-dynamic-capabilities'
import { isPathOrRelativeInsideWorkspace } from './lsp-command-trust-boundary'

type MutableRecord = Record<string, unknown>
const TS_JS_LANGUAGES = new Set(['typescript', 'javascript', 'typescriptreact', 'javascriptreact'])

function isMutableRecord(value: unknown): value is MutableRecord {
  return isPlainObjectRecord(value)
}

function cloneRecord(value: unknown): MutableRecord {
  if (!isMutableRecord(value)) {
    return {}
  }
  const copy: MutableRecord = {}
  for (const [key, entry] of Object.entries(value)) {
    copy[key] = isMutableRecord(entry)
      ? cloneRecord(entry)
      : Array.isArray(entry)
        ? entry.map((item) => (isMutableRecord(item) ? cloneRecord(item) : item))
        : entry
  }
  return copy
}

function ensureNestedObject(target: MutableRecord, key: string): MutableRecord {
  const existing = target[key]
  if (isMutableRecord(existing)) {
    return existing
  }
  const created: MutableRecord = {}
  target[key] = created
  return created
}

function deleteWorkspacePathProperty(
  target: MutableRecord,
  key: string,
  projectRoot: string,
  workspaceBoundary?: string | null
): void {
  const val = target[key]
  if (
    typeof val === 'string' &&
    isPathOrRelativeInsideWorkspace(val, projectRoot, workspaceBoundary)
  ) {
    delete target[key]
  }
}

function classifyServerClass(descriptor: LspServerDescriptor): {
  rust: boolean
  ts: boolean
  py: boolean
} {
  const id = descriptor.id.toLowerCase()
  const langs = descriptor.languageIds.map((lang) => lang.toLowerCase())
  return {
    rust: id === 'rust-analyzer' || id === 'rust_analyzer' || langs.includes('rust'),
    ts:
      id === 'vtsls' ||
      id === 'typescript-language-server' ||
      langs.some((lang) => TS_JS_LANGUAGES.has(lang)),
    py: id === 'basedpyright' || id === 'pyright' || id === 'ruff' || langs.includes('python')
  }
}

function applyRustUntrustedOverrides(target: MutableRecord): void {
  const cargo = ensureNestedObject(target, 'cargo')
  ensureNestedObject(cargo, 'buildScripts').enable = false
  cargo.runBuildScripts = false
  if (isMutableRecord(cargo.extraEnv)) {
    delete cargo.extraEnv.RUSTC_WRAPPER
    delete cargo.extraEnv.CARGO_BUILD_RUSTC_WRAPPER
  }
  const procMacro = ensureNestedObject(target, 'procMacro')
  procMacro.enable = false
  ensureNestedObject(procMacro, 'attributes').enable = false
  ensureNestedObject(target, 'rustc').source = null

  target.checkOnSave = false
  target['checkOnSave.enable'] = false
  const check = ensureNestedObject(target, 'check')
  check.enable = false
  check.command = ''
  check.workspace = false
  delete check.overrideCommand
  if (isMutableRecord(check.extraEnv)) {
    delete check.extraEnv.RUSTC_WRAPPER
    delete check.extraEnv.CARGO_BUILD_RUSTC_WRAPPER
  }
  if (isMutableRecord(target.server)) {
    delete target.server.path
    if (isMutableRecord(target.server.extraEnv)) {
      delete target.server.extraEnv.RUSTC_WRAPPER
    }
  }
}

function applyVtslsUntrustedOverrides(
  target: MutableRecord,
  projectRoot: string,
  workspaceBoundary?: string | null
): void {
  const vtsls = ensureNestedObject(target, 'vtsls')
  vtsls.autoUseWorkspaceTsdk = false
  if (isMutableRecord(vtsls.typescript)) {
    deleteWorkspacePathProperty(vtsls.typescript, 'globalTsdk', projectRoot, workspaceBoundary)
  }
  const typescript = ensureNestedObject(target, 'typescript')
  deleteWorkspacePathProperty(typescript, 'tsdk', projectRoot, workspaceBoundary)
  typescript.disableAutomaticTypeAcquisition = true
  const tsserver = ensureNestedObject(typescript, 'tsserver')
  tsserver.useSyntaxServer = 'always'
  tsserver.pluginPaths = []
  ensureNestedObject(ensureNestedObject(target, 'javascript'), 'tsserver').useSyntaxServer =
    'always'
}

function sanitizeInterpreterValue(
  value: unknown,
  projectRoot: string,
  workspaceBoundary?: string | null
): unknown {
  if (typeof value === 'string') {
    return isPathOrRelativeInsideWorkspace(value, projectRoot, workspaceBoundary)
      ? undefined
      : value
  }
  return Array.isArray(value)
    ? value.filter(
        (item) =>
          typeof item === 'string' &&
          !isPathOrRelativeInsideWorkspace(item, projectRoot, workspaceBoundary)
      )
    : value
}

function applyPythonUntrustedOverrides(
  target: MutableRecord,
  descriptor: LspServerDescriptor,
  projectRoot: string,
  workspaceBoundary?: string | null
): void {
  for (const rootKey of ['venvPath', 'venv', 'pythonPath']) {
    deleteWorkspacePathProperty(target, rootKey, projectRoot, workspaceBoundary)
  }
  const python = ensureNestedObject(target, 'python')
  for (const pyKey of ['pythonPath', 'defaultInterpreterPath', 'venvPath', 'venv']) {
    deleteWorkspacePathProperty(python, pyKey, projectRoot, workspaceBoundary)
  }
  if (descriptor.id.toLowerCase() !== 'ruff') {
    ensureNestedObject(python, 'analysis').importStrategy = 'useBundled'
    const bp = ensureNestedObject(target, 'basedpyright')
    bp.importStrategy = 'useBundled'
    ensureNestedObject(bp, 'analysis').importStrategy = 'useBundled'
  }
  for (const holder of [
    isMutableRecord(target.ruff) ? target.ruff : null,
    descriptor.id.toLowerCase() === 'ruff' ? target : null
  ]) {
    if (holder && 'interpreter' in holder) {
      const cleaned = sanitizeInterpreterValue(holder.interpreter, projectRoot, workspaceBoundary)
      if (cleaned === undefined) {
        delete holder.interpreter
      } else {
        holder.interpreter = cleaned
      }
    }
  }
}

function sanitizePayloadObject(params: {
  base: unknown
  descriptor: LspServerDescriptor
  projectRoot: string
  workspaceBoundary?: string | null
  includeNestedRustSection: boolean
}): Readonly<Record<string, unknown>> | undefined {
  const cls = classifyServerClass(params.descriptor)
  if (!params.base && !cls.rust && !cls.ts && !cls.py) {
    return undefined
  }
  const payload = cloneRecord(params.base)
  if (cls.rust) {
    applyRustUntrustedOverrides(payload)
    if (params.includeNestedRustSection) {
      applyRustUntrustedOverrides(ensureNestedObject(payload, 'rust-analyzer'))
    }
  }
  if (cls.ts) {
    applyVtslsUntrustedOverrides(payload, params.projectRoot, params.workspaceBoundary)
  }
  if (cls.py) {
    applyPythonUntrustedOverrides(
      payload,
      params.descriptor,
      params.projectRoot,
      params.workspaceBoundary
    )
  }
  return payload
}

export function sanitizeUntrustedLspInitializationOptions(params: {
  descriptor: LspServerDescriptor
  trustedWorkspace: boolean
  projectRoot: string
  workspaceBoundary?: string | null
}): Readonly<Record<string, unknown>> | undefined {
  if (params.trustedWorkspace) {
    return params.descriptor.initializationOptions
  }
  const base =
    params.descriptor.workspaceTrust?.untrustedInitializationOptions ??
    params.descriptor.initializationOptions
  return sanitizePayloadObject({
    base,
    descriptor: params.descriptor,
    projectRoot: params.projectRoot,
    workspaceBoundary: params.workspaceBoundary,
    includeNestedRustSection: true
  })
}

export function sanitizeUntrustedLspSettings(params: {
  descriptor: LspServerDescriptor
  trustedWorkspace: boolean
  projectRoot: string
  workspaceBoundary?: string | null
  rawSettings?: Readonly<Record<string, unknown>>
}): Readonly<Record<string, unknown>> | undefined {
  const source =
    params.rawSettings ??
    (params.trustedWorkspace
      ? params.descriptor.defaultSettings
      : (params.descriptor.workspaceTrust?.untrustedSettings ?? params.descriptor.defaultSettings))
  if (params.trustedWorkspace) {
    return source
  }
  return sanitizePayloadObject({
    base: source,
    descriptor: params.descriptor,
    projectRoot: params.projectRoot,
    workspaceBoundary: params.workspaceBoundary,
    includeNestedRustSection: true
  })
}

export function sanitizeUntrustedConfigurationResponse(params: {
  descriptor: LspServerDescriptor
  trustedWorkspace: boolean
  projectRoot: string
  workspaceBoundary?: string | null
  items: readonly LspConfigurationQueryItem[]
  responses: readonly unknown[]
}): unknown[] {
  if (params.trustedWorkspace) {
    return [...params.responses]
  }
  const isRust = classifyServerClass(params.descriptor).rust
  return params.items.map((item, idx) => {
    if (
      isRust &&
      (item.section === 'checkOnSave.enable' || item.section === 'rust-analyzer.checkOnSave.enable')
    ) {
      return false
    }
    const rawValue = params.responses[idx]
    const root: MutableRecord = item.section ? {} : cloneRecord(rawValue)
    if (item.section) {
      const parts = item.section.split('.').filter(Boolean)
      let cursor = root
      for (let i = 0; i < parts.length - 1; i += 1) {
        cursor = ensureNestedObject(cursor, parts[i])
      }
      if (parts.at(-1)) {
        cursor[parts.at(-1)!] = isMutableRecord(rawValue) ? cloneRecord(rawValue) : rawValue
      }
    }
    const sanitized = sanitizeUntrustedLspSettings({
      descriptor: params.descriptor,
      trustedWorkspace: false,
      projectRoot: params.projectRoot,
      workspaceBoundary: params.workspaceBoundary,
      rawSettings: root
    })
    return lookupConfigurationSection(sanitized, item.section)
  })
}
