import { BrowserWindow } from 'electron'
import { RUNTIME_ENVIRONMENT_CATALOG_CHANGED_CHANNEL } from '../../../../shared/remote-runtime/host-catalog/runtime-environment-catalog-channel'
import { broadcastWorkbenchDataFanout } from '../../../window/renderer-relays/workbench-data-fanout'

export function publishRuntimeEnvironmentCatalogChanged(): void {
  const fallbackWindows =
    typeof BrowserWindow?.getAllWindows === 'function' ? BrowserWindow.getAllWindows() : undefined
  broadcastWorkbenchDataFanout(RUNTIME_ENVIRONMENT_CATALOG_CHANGED_CHANNEL, [], { fallbackWindows })
}
