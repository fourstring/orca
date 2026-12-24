import type { LspServerDescriptor } from '../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import type {
  LspApplyWorkspaceEditParams,
  LspApplyWorkspaceEditResult,
  LspDiagnostic,
  LspServerPushEvent,
  LspSessionLifecycleState,
  LspWorkDoneProgressPayload
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  buildStaticWatchedFileSpecs,
  deduplicateWatchedFileSpecs,
  parseWatchedFileSpecsFromRegisterOptions,
  type LspWatchedFileSpec
} from '../file-watching/lsp-watched-file-matcher'
import { isPlainObjectRecord } from '../process-launch/lsp-file-uri-codec'
import {
  fileUriToHostPath,
  isShadowDocumentUriOrPath
} from '../process-launch/wsl-lsp-uri-translator'

export type DynamicCapabilityRegistration = {
  id: string
  method: string
  registerOptions?: unknown
}

export type LspConfigurationQueryItem = {
  scopeUri?: string
  section?: string
}

export type LspWorkspaceConfigurationProvider = (params: {
  executionHostId: string
  projectRoot: string
  serverId: string
  descriptor: LspServerDescriptor
  trustedWorkspace: boolean
  items: readonly LspConfigurationQueryItem[]
}) => Promise<unknown[]> | unknown[]

export type LspApplyWorkspaceEditHandler = (
  params: LspApplyWorkspaceEditParams & {
    executionHostId: string
    workspaceBoundary?: string
  }
) => Promise<LspApplyWorkspaceEditResult>

export type LspDiagnosticBackpressureTransform = (
  event: Extract<LspServerPushEvent, { type: 'diagnostics' }>
) => LspServerPushEvent | null

export type ServerNotificationContext = {
  readonly sessionKey: string
  readonly serverId: string
  readonly activeProgressTokens: Map<string | number, LspWorkDoneProgressPayload>
  isDocumentShadow(documentUri: string): boolean
  attributeDiagnostic?(
    documentUri: string,
    version: number | undefined
  ): { serviceGeneration?: number; documentStamp?: string }
  getDiagnosticBackpressureTransform(): LspDiagnosticBackpressureTransform | null
  onProgressUpdated(): void
  onServerFailureMessage?(severity: 'error' | 'degraded', message: string): void
  emitPushEvent(event: LspServerPushEvent): void
}

const FATAL_SERVER_CRASH_PATTERN =
  /language service\b.*\bcrashed\b.*will not be restarted|will not be restarted/i
const REPEATED_SERVER_CRASH_PATTERN = /language service\b.*\bcrashed\s+\d+\s+times/i

export function classifyServerFailureMessage(
  level: number,
  message: string
): 'error' | 'degraded' | null {
  if (level === 1 && FATAL_SERVER_CRASH_PATTERN.test(message)) {
    return 'error'
  }
  if ((level === 1 || level === 2) && REPEATED_SERVER_CRASH_PATTERN.test(message)) {
    return 'degraded'
  }
  return null
}

export function reportServerShowMessage(ctx: ServerNotificationContext, params: unknown): void {
  if (!isPlainObjectRecord(params) || typeof params.message !== 'string') {
    return
  }
  const level = typeof params.type === 'number' ? params.type : 4
  ctx.emitPushEvent({
    type: 'logMessage',
    sessionKey: ctx.sessionKey,
    serverId: ctx.serverId,
    level,
    message: params.message
  })
  const severity = classifyServerFailureMessage(level, params.message)
  if (severity) {
    ctx.onServerFailureMessage?.(severity, params.message)
  }
}

function isDiagnosticEntry(value: unknown): value is LspDiagnostic {
  return (
    isPlainObjectRecord(value) &&
    typeof value.message === 'string' &&
    isPlainObjectRecord(value.range)
  )
}

export class LspSessionCapabilityState {
  capabilities: Record<string, unknown> | undefined
  dynamicCapabilities: Record<string, unknown> = {}
  watchedGlobs: string[]
  watchedSpecs: LspWatchedFileSpec[]
  activeToolchainLabel: string | undefined
  activeToolchainPath: string | undefined
  readonly activeProgressTokens = new Map<string | number, LspWorkDoneProgressPayload>()
  readonly registeredCapabilitiesById = new Map<string, DynamicCapabilityRegistration>()

  constructor(private readonly staticWatchedGlobs: readonly string[] | undefined) {
    this.watchedGlobs = [...(staticWatchedGlobs ?? [])]
    this.watchedSpecs = buildStaticWatchedFileSpecs(staticWatchedGlobs)
  }

  setActiveToolchain(path: string | undefined, label?: string): void {
    this.activeToolchainPath = path
    this.activeToolchainLabel = label
  }

  resetForCycle(): void {
    this.capabilities = undefined
    this.activeToolchainPath = undefined
    this.activeProgressTokens.clear()
    this.registeredCapabilitiesById.clear()
    this.dynamicCapabilities = {}
    this.activeToolchainLabel = undefined
    this.watchedGlobs = [...(this.staticWatchedGlobs ?? [])]
    this.watchedSpecs = buildStaticWatchedFileSpecs(this.staticWatchedGlobs)
  }

  reconcileProgressLifecycle(current: LspSessionLifecycleState): LspSessionLifecycleState | null {
    if (current === 'ready' && this.activeProgressTokens.size > 0) {
      return 'indexing'
    }
    if (current === 'indexing' && this.activeProgressTokens.size === 0) {
      return 'ready'
    }
    return null
  }

  applyDynamicUpdate(
    dynamicCapabilities: Record<string, unknown>,
    watchedGlobs: string[],
    watchedSpecs: LspWatchedFileSpec[],
    config: {
      sessionKey: string
      descriptor: { id: string }
      onWatchedFilesGlobsChanged: (
        globs: readonly string[],
        watchers: readonly LspWatchedFileSpec[]
      ) => void
      onEmitEvent: (event: LspServerPushEvent) => void
    }
  ): void {
    this.dynamicCapabilities = dynamicCapabilities
    this.watchedGlobs = watchedGlobs
    this.watchedSpecs = watchedSpecs
    config.onWatchedFilesGlobsChanged(watchedGlobs, watchedSpecs)
    config.onEmitEvent({
      type: 'capabilitiesChanged',
      sessionKey: config.sessionKey,
      serverId: config.descriptor.id,
      dynamicCapabilities
    })
  }
}

export function buildDynamicCapabilitiesSnapshot(
  registrations: ReadonlyMap<string, DynamicCapabilityRegistration>,
  staticWatchedGlobs: readonly string[] | undefined
): {
  dynamicCapabilities: Record<string, unknown>
  watchedGlobs: string[]
  watchedSpecs: LspWatchedFileSpec[]
} {
  const byMethod: Record<string, unknown[]> = {}
  const watchedGlobs = new Set<string>(staticWatchedGlobs ?? [])
  const rawSpecs: LspWatchedFileSpec[] = [...buildStaticWatchedFileSpecs(staticWatchedGlobs)]

  for (const reg of registrations.values()) {
    const bucket = (byMethod[reg.method] ??= [])
    bucket.push(reg.registerOptions ?? true)

    if (reg.method === 'workspace/didChangeWatchedFiles') {
      const parsedSpecs = parseWatchedFileSpecsFromRegisterOptions(reg.registerOptions)
      for (const spec of parsedSpecs) {
        watchedGlobs.add(spec.pattern)
        rawSpecs.push(spec)
      }
    }
  }

  return {
    dynamicCapabilities: byMethod,
    watchedGlobs: [...watchedGlobs],
    watchedSpecs: deduplicateWatchedFileSpecs(rawSpecs)
  }
}

export function handleIncomingServerNotification(
  ctx: ServerNotificationContext,
  method: string,
  params: unknown
): void {
  if (method === '$/progress' && isPlainObjectRecord(params)) {
    const { token, value } = params
    if ((typeof token === 'string' || typeof token === 'number') && isPlainObjectRecord(value)) {
      const kind =
        value.kind === 'begin' || value.kind === 'report' || value.kind === 'end'
          ? value.kind
          : null
      if (!kind) {
        return
      }
      const prev = ctx.activeProgressTokens.get(token)
      const title = typeof value.title === 'string' ? value.title : prev?.title
      const cancellable =
        typeof value.cancellable === 'boolean' ? value.cancellable : prev?.cancellable
      const payload: LspWorkDoneProgressPayload = {
        token,
        kind,
        ...(title ? { title } : {}),
        ...(typeof value.message === 'string' ? { message: value.message } : {}),
        ...(typeof value.percentage === 'number' ? { percentage: value.percentage } : {}),
        ...(cancellable !== undefined ? { cancellable } : {})
      }
      if (kind === 'end') {
        ctx.activeProgressTokens.delete(token)
      } else {
        ctx.activeProgressTokens.set(token, payload)
      }
      ctx.onProgressUpdated()
      ctx.emitPushEvent({
        type: 'progress',
        sessionKey: ctx.sessionKey,
        serverId: ctx.serverId,
        progress: payload
      })
    }
    return
  }

  if (method === 'textDocument/publishDiagnostics' && isPlainObjectRecord(params)) {
    const { uri, version, diagnostics } = params
    if (typeof uri !== 'string' || !Array.isArray(diagnostics)) {
      return
    }
    const validDiagnostics = diagnostics.filter(isDiagnosticEntry)
    const isShadow = ctx.isDocumentShadow(uri) || isShadowDocumentUriOrPath(uri)
    const attribution = ctx.attributeDiagnostic?.(
      uri,
      typeof version === 'number' ? version : undefined
    )
    const rawEvent: Extract<LspServerPushEvent, { type: 'diagnostics' }> = {
      type: 'diagnostics',
      sessionKey: ctx.sessionKey,
      serverId: ctx.serverId,
      filePath: fileUriToHostPath(uri),
      documentUri: uri,
      ...(typeof version === 'number' ? { version } : {}),
      ...(attribution?.serviceGeneration !== undefined
        ? { serviceGeneration: attribution.serviceGeneration }
        : {}),
      ...(attribution?.documentStamp ? { documentStamp: attribution.documentStamp } : {}),
      diagnostics: validDiagnostics,
      ...(isShadow ? { isShadowDocument: true } : {})
    }
    const transform = ctx.getDiagnosticBackpressureTransform()
    const emitted = transform ? transform(rawEvent) : rawEvent
    if (emitted) {
      ctx.emitPushEvent(emitted)
    }
    return
  }

  if (method === 'window/showMessage') {
    reportServerShowMessage(ctx, params)
    return
  }

  if (method === 'window/logMessage' && isPlainObjectRecord(params)) {
    if (typeof params.message === 'string') {
      ctx.emitPushEvent({
        type: 'logMessage',
        sessionKey: ctx.sessionKey,
        serverId: ctx.serverId,
        level: typeof params.type === 'number' ? params.type : 4,
        message: params.message
      })
    }
  }
}
