import path from 'node:path'
import type { LspServerDescriptor } from '../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import {
  LspWorkspaceEditSchema,
  type LspWorkspaceEdit
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  comparablePathKey,
  isWindowsStylePath,
  normalizeHostFilesystemPath
} from '../descriptor-registry/lsp-project-root-resolver'
import type { LspWatchedFileSpec } from '../file-watching/lsp-watched-file-matcher'
import {
  JsonRpcRemoteError,
  METHOD_NOT_FOUND_CODE
} from '../jsonrpc-framing/jsonrpc-channel-protocol'
import { isPlainObjectRecord } from '../process-launch/lsp-file-uri-codec'
import { fileUriToHostPath } from '../process-launch/wsl-lsp-uri-translator'
import { isInsideOrEqualKey } from '../workspace-edits/workspace-edit-path-guard'
import { collectOrderedOperations } from '../workspace-edits/workspace-edit-precondition-check'
import {
  applySessionToolchainToConfig,
  type ResolvedLspSessionToolchain
} from '../toolchain-discovery/lsp-session-toolchain-probes'
import { lookupConfigurationSection } from './lsp-client-capabilities'
import {
  sanitizeUntrustedConfigurationResponse,
  sanitizeUntrustedLspSettings
} from '../security/lsp-untrusted-payload-sanitizer'
import {
  buildDynamicCapabilitiesSnapshot,
  reportServerShowMessage,
  type DynamicCapabilityRegistration,
  type LspApplyWorkspaceEditHandler,
  type LspConfigurationQueryItem,
  type LspWorkspaceConfigurationProvider,
  type ServerNotificationContext
} from './lsp-session-dynamic-capabilities'

const REFRESH_TARGETS_BY_METHOD: Readonly<
  Record<string, 'semanticTokens' | 'inlayHint' | 'codeLens' | 'diagnostic'>
> = {
  'workspace/semanticTokens/refresh': 'semanticTokens',
  'workspace/inlayHint/refresh': 'inlayHint',
  'workspace/codeLens/refresh': 'codeLens',
  'workspace/diagnostic/refresh': 'diagnostic'
}

export type ServerMessageSessionContext = ServerNotificationContext & {
  readonly executionHostId: string
  readonly projectRoot: string
  readonly workspaceBoundary?: string
  readonly projectRootUri: string
  readonly descriptor: LspServerDescriptor
  readonly trustedWorkspace: boolean
  readonly activeToolchain?: ResolvedLspSessionToolchain | null
  readonly registeredCapabilitiesById: Map<string, DynamicCapabilityRegistration>
  getOpenDocuments?(): readonly { documentUri: string; filePath: string }[]
  getConfigurationProvider(): LspWorkspaceConfigurationProvider | null
  getApplyWorkspaceEditHandler(): LspApplyWorkspaceEditHandler | null
  onCapabilitiesUpdated(
    dynamicCapabilities: Record<string, unknown>,
    watchedGlobs: string[],
    watchedSpecs: LspWatchedFileSpec[]
  ): void
}

function toCanonicalTargetKey(uriOrPath: string, rootPath: string): string {
  const decoded = fileUriToHostPath(uriOrPath)
  const pathApi =
    isWindowsStylePath(rootPath) || isWindowsStylePath(decoded) ? path.win32 : path.posix
  const resolved = pathApi.isAbsolute(decoded)
    ? pathApi.normalize(decoded)
    : pathApi.resolve(rootPath, decoded)
  return comparablePathKey(normalizeHostFilesystemPath(resolved))
}

function doesServerEditTouchOpenBuffers(
  edit: LspWorkspaceEdit,
  openDocs: readonly { documentUri: string; filePath: string }[],
  rootPath: string
): boolean {
  if (openDocs.length === 0) {
    return false
  }
  const openKeys = new Set<string>()
  for (const doc of openDocs) {
    if (doc.filePath) {
      openKeys.add(toCanonicalTargetKey(doc.filePath, rootPath))
    }
    if (doc.documentUri) {
      openKeys.add(toCanonicalTargetKey(doc.documentUri, rootPath))
    }
  }
  if (openKeys.size === 0) {
    return false
  }

  for (const op of collectOrderedOperations(edit)) {
    if ('kind' in op) {
      if (op.kind === 'create') {
        if (openKeys.has(toCanonicalTargetKey(op.uri, rootPath))) {
          return true
        }
      } else if (op.kind === 'rename') {
        const oldKey = toCanonicalTargetKey(op.oldUri, rootPath)
        const newKey = toCanonicalTargetKey(op.newUri, rootPath)
        if (
          [...openKeys].some((k) => isInsideOrEqualKey(k, oldKey) || isInsideOrEqualKey(k, newKey))
        ) {
          return true
        }
      } else {
        const delKey = toCanonicalTargetKey(op.uri, rootPath)
        if ([...openKeys].some((k) => isInsideOrEqualKey(k, delKey))) {
          return true
        }
      }
      continue
    }
    if (op.edits.length > 0 && openKeys.has(toCanonicalTargetKey(op.textDocument.uri, rootPath))) {
      return true
    }
  }
  return false
}

function parseConfigurationItems(params: unknown): LspConfigurationQueryItem[] {
  if (!isPlainObjectRecord(params) || !Array.isArray(params.items)) {
    return []
  }
  return params.items.map((item): LspConfigurationQueryItem => {
    if (!isPlainObjectRecord(item)) {
      return {}
    }
    return {
      ...(typeof item.scopeUri === 'string' ? { scopeUri: item.scopeUri } : {}),
      ...(typeof item.section === 'string' ? { section: item.section } : {})
    }
  })
}

export function buildEffectiveLspWorkspaceSettings(params: {
  descriptor: LspServerDescriptor
  trustedWorkspace: boolean
  projectRoot: string
  workspaceBoundary?: string
  toolchain: ResolvedLspSessionToolchain | null | undefined
}): Readonly<Record<string, unknown>> | undefined {
  const sanitizedSettings = sanitizeUntrustedLspSettings({
    descriptor: params.descriptor,
    trustedWorkspace: params.trustedWorkspace,
    projectRoot: params.projectRoot,
    workspaceBoundary: params.workspaceBoundary
  })
  return applySessionToolchainToConfig({
    base: sanitizedSettings,
    descriptor: params.descriptor,
    trustedWorkspace: params.trustedWorkspace,
    toolchain: params.toolchain
  })
}

export async function handleIncomingServerRequest(
  ctx: ServerMessageSessionContext,
  method: string,
  params: unknown
): Promise<unknown> {
  if (method === 'window/workDoneProgress/create') {
    const token = isPlainObjectRecord(params) ? params.token : undefined
    if (typeof token === 'string' || typeof token === 'number') {
      ctx.activeProgressTokens.set(token, { token, kind: 'begin' })
    }
    return null
  }

  const refreshTarget = Object.hasOwn(REFRESH_TARGETS_BY_METHOD, method)
    ? REFRESH_TARGETS_BY_METHOD[method]
    : undefined
  if (refreshTarget) {
    ctx.emitPushEvent({
      type: 'refresh',
      sessionKey: ctx.sessionKey,
      serverId: ctx.serverId,
      target: refreshTarget
    })
    return null
  }

  if (method === 'window/showDocument') {
    return { success: false }
  }
  if (method === 'window/showMessageRequest') {
    reportServerShowMessage(ctx, params)
    return null
  }

  if (method === 'client/registerCapability') {
    const registrations = isPlainObjectRecord(params) ? params.registrations : undefined
    if (Array.isArray(registrations)) {
      for (const item of registrations) {
        if (
          isPlainObjectRecord(item) &&
          typeof item.id === 'string' &&
          typeof item.method === 'string'
        ) {
          ctx.registeredCapabilitiesById.set(item.id, {
            id: item.id,
            method: item.method,
            registerOptions: item.registerOptions
          })
        }
      }
      const { dynamicCapabilities, watchedGlobs, watchedSpecs } = buildDynamicCapabilitiesSnapshot(
        ctx.registeredCapabilitiesById,
        ctx.descriptor.watchedFileGlobs
      )
      ctx.onCapabilitiesUpdated(dynamicCapabilities, watchedGlobs, watchedSpecs)
    }
    return null
  }

  if (method === 'client/unregisterCapability') {
    const list = isPlainObjectRecord(params)
      ? Array.isArray(params.unregisterations)
        ? params.unregisterations
        : Array.isArray(params.unregistrations)
          ? params.unregistrations
          : []
      : []
    for (const item of list) {
      if (isPlainObjectRecord(item) && typeof item.id === 'string') {
        ctx.registeredCapabilitiesById.delete(item.id)
      }
    }
    const { dynamicCapabilities, watchedGlobs, watchedSpecs } = buildDynamicCapabilitiesSnapshot(
      ctx.registeredCapabilitiesById,
      ctx.descriptor.watchedFileGlobs
    )
    ctx.onCapabilitiesUpdated(dynamicCapabilities, watchedGlobs, watchedSpecs)
    return null
  }

  if (method === 'workspace/configuration') {
    const rawItems = parseConfigurationItems(params)
    const customProvider = ctx.getConfigurationProvider()
    if (customProvider) {
      const rawResponses = await customProvider({
        executionHostId: ctx.executionHostId,
        projectRoot: ctx.projectRoot,
        serverId: ctx.serverId,
        descriptor: ctx.descriptor,
        trustedWorkspace: ctx.trustedWorkspace,
        items: rawItems
      })
      return sanitizeUntrustedConfigurationResponse({
        descriptor: ctx.descriptor,
        trustedWorkspace: ctx.trustedWorkspace,
        projectRoot: ctx.projectRoot,
        workspaceBoundary: ctx.workspaceBoundary,
        items: rawItems,
        responses: rawResponses
      })
    }
    const effectiveSettings = buildEffectiveLspWorkspaceSettings({
      descriptor: ctx.descriptor,
      trustedWorkspace: ctx.trustedWorkspace,
      projectRoot: ctx.projectRoot,
      workspaceBoundary: ctx.workspaceBoundary,
      toolchain: ctx.activeToolchain
    })
    return rawItems.map((item) => lookupConfigurationSection(effectiveSettings, item.section))
  }

  if (method === 'workspace/workspaceFolders') {
    const name =
      path.posix.basename(ctx.projectRoot.replace(/\\/g, '/').replace(/\/+$/, '')) || 'workspace'
    return [{ uri: ctx.projectRootUri, name }]
  }

  if (method === 'workspace/applyEdit') {
    const editHandler = ctx.getApplyWorkspaceEditHandler()
    const parsedEdit = isPlainObjectRecord(params)
      ? LspWorkspaceEditSchema.safeParse(params.edit)
      : null
    if (!editHandler || !parsedEdit?.success) {
      return { applied: false, failureReason: 'Workspace edit handler is not configured' }
    }
    const effectiveBoundary = ctx.workspaceBoundary ?? ctx.projectRoot
    const openDocs = ctx.getOpenDocuments?.() ?? []
    if (doesServerEditTouchOpenBuffers(parsedEdit.data, openDocs, effectiveBoundary)) {
      return { applied: false, failureReason: 'Target document is open in editor buffer' }
    }
    const outcome = await editHandler({
      executionHostId: ctx.executionHostId,
      worktree: effectiveBoundary,
      workspaceBoundary: effectiveBoundary,
      edit: parsedEdit.data
    })
    return {
      applied: outcome.applied,
      ...(outcome.conflictReason ? { failureReason: outcome.conflictReason } : {})
    }
  }

  throw new JsonRpcRemoteError({
    code: METHOD_NOT_FOUND_CODE,
    message: `Method not found: ${method}`
  })
}
