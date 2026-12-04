import { getAppEnvironment, hasAppEnvironment } from '../../../shared/app-lifecycle/app-environment'
import type { OrcaRuntimeService } from '../orca-runtime'
import { createRuntimeLspHostWatcherSource } from './file-watching/lsp-host-watcher-source'
import { LspWatchedFilesBridge } from './file-watching/lsp-watched-files-bridge'
import {
  LspSessionSupervisor,
  type LspSessionSupervisorOptions
} from './session-pool/lsp-session-supervisor'
import { AtomicWorkspaceEditApplier } from './workspace-edits/atomic-workspace-edit-applier'

export type RuntimeLspSupervisorOwner = Pick<OrcaRuntimeService, 'resolveRuntimeFileTarget'> & {
  getRuntimeId?: () => string
}

const supervisorsByRuntime = new WeakMap<RuntimeLspSupervisorOwner, LspSessionSupervisor>()
const watchedFilesBridgesByRuntime = new WeakMap<RuntimeLspSupervisorOwner, LspWatchedFilesBridge>()
const disposedRuntimes = new WeakSet<RuntimeLspSupervisorOwner>()
const disposingPromises = new WeakMap<RuntimeLspSupervisorOwner, Promise<void>>()
const defaultWorkspaceEditApplier = new AtomicWorkspaceEditApplier()

function ensureWorkspaceEditApplierInstalled(supervisor: LspSessionSupervisor): void {
  if (!supervisor.getApplyWorkspaceEditHandler()) {
    supervisor.setApplyWorkspaceEditHandler(defaultWorkspaceEditApplier.asHandler())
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
  return watchedFilesBridgesByRuntime.get(runtime)
}

function attachWatchedFilesBridge(
  runtime: RuntimeLspSupervisorOwner,
  supervisor: LspSessionSupervisor
): LspWatchedFilesBridge {
  const previous = watchedFilesBridgesByRuntime.get(runtime)
  if (previous) {
    void previous.dispose()
  }
  const bridge = new LspWatchedFilesBridge(supervisor, {
    watcherSource: createRuntimeLspHostWatcherSource({
      runtimeId: runtime.getRuntimeId?.()
    })
  })
  watchedFilesBridgesByRuntime.set(runtime, bridge)
  return bridge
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
  attachWatchedFilesBridge(runtime, supervisor)
  return supervisor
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
  attachWatchedFilesBridge(runtime, created)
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
  const bridge = watchedFilesBridgesByRuntime.get(runtime)
  supervisorsByRuntime.delete(runtime)
  watchedFilesBridgesByRuntime.delete(runtime)
  if (!existing) {
    return bridge ? bridge.dispose() : Promise.resolve()
  }
  const pending = existing.dispose()
  disposingPromises.set(runtime, pending)
  return pending
}
