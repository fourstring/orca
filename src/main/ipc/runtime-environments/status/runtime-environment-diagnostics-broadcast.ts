import type { RemoteRuntimeSharedConnectionDiagnostics } from '../../../../shared/remote-runtime/control/remote-runtime-shared-control-types'
import { RUNTIME_ENVIRONMENT_DIAGNOSTICS_CHANNEL } from '../../../../shared/remote-runtime/host-catalog/runtime-environment-diagnostics'
import { getRuntimeDesktopSurface } from '../../../runtime/construction/runtime-desktop-surface'
import { windowRegistry } from '../../../window/registry/managed-window-registry'
import { broadcastWorkbenchDataFanout } from '../../../window/renderer-relays/workbench-data-fanout'

export type RuntimeEnvironmentDiagnosticsEvent = {
  environmentId: string
  transportGeneration: number
  diagnostics: RemoteRuntimeSharedConnectionDiagnostics
}

export function publishRuntimeEnvironmentDiagnostics(
  event: RuntimeEnvironmentDiagnosticsEvent
): void {
  if (windowRegistry.listWorkbenchWebContents().length > 0) {
    broadcastWorkbenchDataFanout(RUNTIME_ENVIRONMENT_DIAGNOSTICS_CHANNEL, [event])
  } else {
    getRuntimeDesktopSurface().sendToRenderers?.(RUNTIME_ENVIRONMENT_DIAGNOSTICS_CHANNEL, event)
  }
}
