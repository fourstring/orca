import { ipcMain } from 'electron'
import { registerRuntimeEnvironmentSubscriptionControls } from './runtime-environment-binary-payload'
import {
  runtimeEnvironmentSubscriptionId,
  type RuntimeEnvironmentSubscribeArgs,
  type RuntimeEnvironmentSubscriptionHandlerDependencies
} from './runtime-environment-subscription-setup'
import { isHostWindowDocument } from '../teammate-view/teammate-view-channel'
import { openTeammateViewSubscription } from '../teammate-view/teammate-view-window-subscription'
import { isTeammateViewSelector } from '../../../bots/team-share/teammate-view-caller'
import { subscribeRuntimeEnvironmentForDocument } from './runtime-environment-document-subscription'
import { electronDocumentEndpoint } from '../../../backend-desktop/electron-document-endpoint'
import {
  captureRemoteLspSenderLease,
  guardInboundRendererLspRpcCall
} from '../connectivity/runtime-environment-lsp-sender-leases'

export function registerRuntimeEnvironmentSubscriptionHandlers(
  args: RuntimeEnvironmentSubscriptionHandlerDependencies
): void {
  ipcMain.handle(
    'runtimeEnvironments:subscribe',
    (event, subscribe: RuntimeEnvironmentSubscribeArgs) => {
      const lspForbidden = guardInboundRendererLspRpcCall(event, subscribe.method)
      if (lspForbidden) {
        throw new Error(lspForbidden.error.message)
      }
      const capturedLspLease = captureRemoteLspSenderLease(
        event,
        subscribe.method,
        args.getUserDataPath
      )
      return isTeammateViewSelector(subscribe.selector)
        ? openTeammateViewSubscription(
            electronDocumentEndpoint(event),
            { ...subscribe, subscriptionId: runtimeEnvironmentSubscriptionId(subscribe) },
            isHostWindowDocument(event),
            args.remoteRuntimeSubscriptions
          )
        : subscribeRuntimeEnvironmentForDocument(
            args,
            electronDocumentEndpoint(event),
            subscribe,
            capturedLspLease
          )
    }
  )
  registerRuntimeEnvironmentSubscriptionControls(
    args.pendingSubscriptions,
    args.remoteRuntimeSubscriptions
  )
}
