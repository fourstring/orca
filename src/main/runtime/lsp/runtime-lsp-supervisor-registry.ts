import { getAppEnvironment, hasAppEnvironment } from '../../../shared/app-lifecycle/app-environment'
import type { OrcaRuntimeService } from '../orca-runtime'
import {
  LspSessionSupervisor,
  type LspSessionSupervisorOptions
} from './session-pool/lsp-session-supervisor'

export type RuntimeLspSupervisorOwner = Pick<OrcaRuntimeService, 'resolveRuntimeFileTarget'>

const supervisorsByRuntime = new WeakMap<RuntimeLspSupervisorOwner, LspSessionSupervisor>()
const disposedRuntimes = new WeakSet<RuntimeLspSupervisorOwner>()
const disposingPromises = new WeakMap<RuntimeLspSupervisorOwner, Promise<void>>()

export function peekRuntimeLspSupervisor(
  runtime: RuntimeLspSupervisorOwner
): LspSessionSupervisor | undefined {
  return supervisorsByRuntime.get(runtime)
}

export function setRuntimeLspSupervisor(
  runtime: RuntimeLspSupervisorOwner,
  supervisor: LspSessionSupervisor
): LspSessionSupervisor {
  if (disposedRuntimes.has(runtime)) {
    throw new Error('LSP runtime supervisor is disposed for this runtime')
  }
  supervisorsByRuntime.set(runtime, supervisor)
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
  supervisorsByRuntime.set(runtime, created)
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
  if (!existing) {
    return Promise.resolve()
  }
  supervisorsByRuntime.delete(runtime)
  const pending = existing.dispose()
  disposingPromises.set(runtime, pending)
  return pending
}
