import type { OrcaRuntimeService } from '../orca-runtime'
import type { LspWorkspaceTrustStoreView } from './security/lsp-workspace-trust-policy'
import type { LspSessionSupervisor } from './session-pool/lsp-session-supervisor'

export type RuntimeLspSupervisorOwner = Pick<OrcaRuntimeService, 'resolveRuntimeFileTarget'> & {
  getRuntimeId?: () => string
  requireStore?: () => LspWorkspaceTrustStoreView
}

type LoadedRuntimeLspRegistry = {
  peek(runtime: RuntimeLspSupervisorOwner): LspSessionSupervisor | undefined
  dispose(runtime: RuntimeLspSupervisorOwner): Promise<void>
}

const pendingInitializers = new WeakMap<
  RuntimeLspSupervisorOwner,
  (supervisor: LspSessionSupervisor) => void
>()

let loadedRegistry: LoadedRuntimeLspRegistry | null = null

export function bindLoadedRuntimeLspRegistry(registry: LoadedRuntimeLspRegistry): void {
  loadedRegistry = registry
}

export function registerRuntimeLspSupervisorInitializer(
  runtime: RuntimeLspSupervisorOwner,
  initializer: (supervisor: LspSessionSupervisor) => void
): void {
  pendingInitializers.set(runtime, initializer)
  const existing = loadedRegistry?.peek(runtime)
  if (existing) {
    initializer(existing)
  }
}

export function runRuntimeLspSupervisorInitializer(
  runtime: RuntimeLspSupervisorOwner,
  supervisor: LspSessionSupervisor
): void {
  pendingInitializers.get(runtime)?.(supervisor)
}

export function peekLoadedRuntimeLspSupervisor(
  runtime: RuntimeLspSupervisorOwner
): LspSessionSupervisor | undefined {
  return loadedRegistry?.peek(runtime)
}

export function disposeLoadedRuntimeLspSupervisor(
  runtime: RuntimeLspSupervisorOwner
): Promise<void> {
  return loadedRegistry ? loadedRegistry.dispose(runtime) : Promise.resolve()
}
