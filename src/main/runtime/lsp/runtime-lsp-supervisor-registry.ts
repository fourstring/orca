import { getAppEnvironment, hasAppEnvironment } from '../../../shared/app-lifecycle/app-environment'
import type { OrcaRuntimeService } from '../orca-runtime'
import {
  LspDiagnosticBackpressureController,
  LspWorkspaceBurstDetector
} from './backpressure/lsp-diagnostic-backpressure'
import { createRuntimeLspHostWatcherSource } from './file-watching/lsp-host-watcher-source'
import { LspWatchedFilesBridge } from './file-watching/lsp-watched-files-bridge'
import {
  LspWorkspaceTrustPolicy,
  type LspWorkspaceTrustStoreView
} from './security/lsp-workspace-trust-policy'
import {
  LspSessionSupervisor,
  type LspSessionSupervisorOptions
} from './session-pool/lsp-session-supervisor'
import { AtomicWorkspaceEditApplier } from './workspace-edits/atomic-workspace-edit-applier'

export type RuntimeLspSupervisorOwner = Pick<OrcaRuntimeService, 'resolveRuntimeFileTarget'> & {
  getRuntimeId?: () => string
  requireStore?: () => LspWorkspaceTrustStoreView
}

type RuntimeLspAttachments = {
  readonly bridge: LspWatchedFilesBridge
  readonly backpressure: LspDiagnosticBackpressureController
  readonly burstDetector: LspWorkspaceBurstDetector
  readonly trustPolicy: LspWorkspaceTrustPolicy
  dispose(): Promise<void>
}

const RECONCILE_TRUST_DEBOUNCE_MS = 20

const supervisorsByRuntime = new WeakMap<RuntimeLspSupervisorOwner, LspSessionSupervisor>()
const supervisorInitializers = new WeakMap<
  RuntimeLspSupervisorOwner,
  (supervisor: LspSessionSupervisor) => void
>()
const attachmentsByRuntime = new WeakMap<RuntimeLspSupervisorOwner, RuntimeLspAttachments>()
const disposedRuntimes = new WeakSet<RuntimeLspSupervisorOwner>()
const disposingPromises = new WeakMap<RuntimeLspSupervisorOwner, Promise<void>>()
const defaultWorkspaceEditApplier = new AtomicWorkspaceEditApplier()

function ensureWorkspaceEditApplierInstalled(supervisor: LspSessionSupervisor): void {
  if (!supervisor.getApplyWorkspaceEditHandler()) {
    supervisor.setApplyWorkspaceEditHandler(defaultWorkspaceEditApplier.asHandler())
  }
}

function tryReadRuntimeStore(
  runtime: RuntimeLspSupervisorOwner
): LspWorkspaceTrustStoreView | null {
  if (typeof runtime.requireStore !== 'function') {
    return null
  }
  try {
    return runtime.requireStore()
  } catch {
    return null
  }
}

export function peekRuntimeLspSupervisor(
  runtime: RuntimeLspSupervisorOwner
): LspSessionSupervisor | undefined {
  return supervisorsByRuntime.get(runtime)
}

export function peekRuntimeLspWatchedFilesBridge(
  runtime: RuntimeLspSupervisorOwner
): LspWatchedFilesBridge | undefined {
  return attachmentsByRuntime.get(runtime)?.bridge
}

export function peekRuntimeLspWorkspaceTrustPolicy(
  runtime: RuntimeLspSupervisorOwner
): LspWorkspaceTrustPolicy | undefined {
  return attachmentsByRuntime.get(runtime)?.trustPolicy
}

export function peekRuntimeLspDiagnosticBackpressure(
  runtime: RuntimeLspSupervisorOwner
): LspDiagnosticBackpressureController | undefined {
  return attachmentsByRuntime.get(runtime)?.backpressure
}

function attachRuntimeGovernance(
  runtime: RuntimeLspSupervisorOwner,
  supervisor: LspSessionSupervisor,
  now?: () => number
): RuntimeLspAttachments {
  const previous = attachmentsByRuntime.get(runtime)
  if (previous) {
    void previous.dispose()
  }

  const burstDetector = new LspWorkspaceBurstDetector({ now })
  const backpressure = new LspDiagnosticBackpressureController({
    isDocumentOpen: (sessionKey, uri) => supervisor.hasOpenRealDocument(sessionKey, uri),
    emitDeferredEvent: (sessionKey, event) =>
      supervisor.emitDeferredSessionEvent(sessionKey, event),
    burstDetector,
    now
  })
  supervisor.setDiagnosticBackpressureController(backpressure)

  let stopStoreInvalidation: (() => void) | null = null
  let boundStore: LspWorkspaceTrustStoreView | null = null
  let reconcileTimer: ReturnType<typeof setTimeout> | null = null
  let disposed = false
  const clearReconcileTimer = (): void => {
    if (reconcileTimer !== null) {
      clearTimeout(reconcileTimer)
      reconcileTimer = null
    }
  }
  const scheduleTrustReconcile = (): void => {
    if (disposed) {
      return
    }
    clearReconcileTimer()
    reconcileTimer = setTimeout(() => {
      reconcileTimer = null
      if (!disposed) {
        void supervisor.reconcileWorkspaceTrust().catch(() => undefined)
      }
    }, RECONCILE_TRUST_DEBOUNCE_MS)
    reconcileTimer.unref?.()
  }
  const ensureStoreSubscription = (
    trustPolicy: LspWorkspaceTrustPolicy
  ): LspWorkspaceTrustStoreView | null => {
    const store = tryReadRuntimeStore(runtime)
    if (store && store !== boundStore) {
      stopStoreInvalidation?.()
      boundStore = store
      stopStoreInvalidation = trustPolicy.bindStoreInvalidation(store, scheduleTrustReconcile)
    }
    return store
  }

  const trustPolicy = new LspWorkspaceTrustPolicy({
    getStore: () => ensureStoreSubscription(trustPolicy),
    onWorktreeRecorded: scheduleTrustReconcile,
    now
  })
  if (!supervisor.hasWorkspaceTrustEvaluator()) {
    ensureStoreSubscription(trustPolicy)
    supervisor.setWorkspaceTrustEvaluator(trustPolicy.createEvaluator())
  }

  const bridge = new LspWatchedFilesBridge(supervisor, {
    watcherSource: createRuntimeLspHostWatcherSource({
      runtimeId: runtime.getRuntimeId?.()
    }),
    burstDetector,
    now
  })

  const attachments: RuntimeLspAttachments = {
    bridge,
    backpressure,
    burstDetector,
    trustPolicy,
    async dispose(): Promise<void> {
      disposed = true
      clearReconcileTimer()
      stopStoreInvalidation?.()
      stopStoreInvalidation = null
      boundStore = null
      trustPolicy.invalidateAll()
      backpressure.dispose()
      await bridge.dispose()
    }
  }
  attachmentsByRuntime.set(runtime, attachments)
  return attachments
}

export function setRuntimeLspSupervisor(
  runtime: RuntimeLspSupervisorOwner,
  supervisor: LspSessionSupervisor
): LspSessionSupervisor {
  if (disposedRuntimes.has(runtime)) {
    throw new Error('LSP runtime supervisor is disposed for this runtime')
  }
  ensureWorkspaceEditApplierInstalled(supervisor)
  supervisorsByRuntime.set(runtime, supervisor)
  attachRuntimeGovernance(runtime, supervisor)
  return supervisor
}

export function setRuntimeLspSupervisorInitializer(
  runtime: RuntimeLspSupervisorOwner,
  initializer: (supervisor: LspSessionSupervisor) => void
): void {
  supervisorInitializers.set(runtime, initializer)
  const existing = supervisorsByRuntime.get(runtime)
  if (existing) {
    initializer(existing)
  }
}

export function getRuntimeLspSupervisor(
  runtime: RuntimeLspSupervisorOwner,
  options?: LspSessionSupervisorOptions
): LspSessionSupervisor {
  if (disposedRuntimes.has(runtime)) {
    throw new Error('LSP runtime supervisor is disposed for this runtime')
  }
  const existing = supervisorsByRuntime.get(runtime)
  if (existing) {
    return existing
  }
  const created = new LspSessionSupervisor(options)
  ensureWorkspaceEditApplierInstalled(created)
  supervisorsByRuntime.set(runtime, created)
  supervisorInitializers.get(runtime)?.(created)
  attachRuntimeGovernance(runtime, created, options?.now)
  if (hasAppEnvironment()) {
    getAppEnvironment().onWillQuit(() => {
      void disposeRuntimeLspSupervisor(runtime)
    })
  }
  return created
}

export function disposeRuntimeLspSupervisor(runtime: RuntimeLspSupervisorOwner): Promise<void> {
  disposedRuntimes.add(runtime)
  const inflight = disposingPromises.get(runtime)
  if (inflight) {
    return inflight
  }
  const existing = supervisorsByRuntime.get(runtime)
  const attachments = attachmentsByRuntime.get(runtime)
  supervisorsByRuntime.delete(runtime)
  attachmentsByRuntime.delete(runtime)
  const pending = Promise.allSettled([
    attachments ? attachments.dispose() : Promise.resolve(),
    existing ? existing.dispose() : Promise.resolve()
  ]).then(() => undefined)
  disposingPromises.set(runtime, pending)
  return pending
}
