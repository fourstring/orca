import type { WindowTrustRejectionCode } from '../../../shared/multi-window/window-bus-protocol'
import { isWindowSlotKey } from '../../../shared/multi-window/window-descriptor-types'
import { windowRegistry } from './managed-window-registry'
import {
  EMPTY_CAPABILITIES,
  isLiveTopLevelWindowSender,
  readFrameToken,
  readSenderMainFrame,
  ROLE_CAPABILITIES,
  throwIfTrustRejected,
  type ManagedWindowTrustLookup,
  type WindowCapability,
  type WindowTrustCheckOptions,
  type WindowTrustDecision,
  type WindowTrustEventLike,
  type WindowTrustSenderLike
} from './window-sender-trust-types'

export * from './window-sender-trust-types'

export class WindowSenderTrustRegistry {
  private readonly companionCapabilities = new Map<number, Set<WindowCapability>>()
  private readonly logRejection: (message: string) => void

  constructor(
    private readonly registry: ManagedWindowTrustLookup,
    options?: { logRejection?: (message: string) => void }
  ) {
    this.logRejection = options?.logRejection ?? ((message) => console.error(message))
  }

  grantCompanionCapabilities(
    webContentsId: number,
    capabilities: readonly WindowCapability[]
  ): () => void {
    this.companionCapabilities.set(webContentsId, new Set(capabilities))
    return () => this.revokeCompanionCapabilities(webContentsId)
  }

  revokeCompanionCapabilities(webContentsId: number): void {
    this.companionCapabilities.delete(webContentsId)
  }

  isManagedSender(sender: WindowTrustSenderLike | null | undefined): boolean {
    return (
      isLiveTopLevelWindowSender(sender) &&
      (this.registry.fromSender(sender) !== null || this.companionCapabilities.has(sender.id))
    )
  }

  captureSenderFrameToken(sender: WindowTrustSenderLike | null | undefined): string | null {
    if (!isLiveTopLevelWindowSender(sender)) {
      return null
    }
    if (this.registry.fromSender(sender) !== null) {
      return this.registry.reconcileMainFrameToken
        ? this.registry.reconcileMainFrameToken(sender)
        : (readFrameToken(readSenderMainFrame(sender)) ??
            this.registry.fromSender(sender)?.mainFrameToken ??
            null)
    }
    return this.companionCapabilities.has(sender.id)
      ? readFrameToken(readSenderMainFrame(sender))
      : null
  }

  hasSenderCapability(
    sender: WindowTrustSenderLike | null | undefined,
    capability: WindowCapability
  ): boolean {
    return isLiveTopLevelWindowSender(sender) && this.resolveCapabilities(sender).has(capability)
  }

  hasWindowSenderCapability(
    event: WindowTrustEventLike,
    capability: WindowCapability,
    options?: WindowTrustCheckOptions
  ): boolean {
    const sender = event.sender
    return (
      isLiveTopLevelWindowSender(sender) &&
      this.isCurrentMainFrame(event, sender, options) &&
      this.resolveCapabilities(sender).has(capability)
    )
  }

  authorizePrimaryOwnerSender(
    event: WindowTrustEventLike,
    channelLabel: string,
    options?: WindowTrustCheckOptions
  ): WindowTrustDecision {
    return this.authorizeCapability(
      event,
      'primary-owner',
      'PRIMARY_OWNER_REQUIRED',
      channelLabel,
      options
    )
  }

  authorizeWorkbenchSender(
    event: WindowTrustEventLike,
    channelLabel: string,
    options?: WindowTrustCheckOptions
  ): WindowTrustDecision {
    return this.authorizeCapability(
      event,
      'workbench-ui',
      'PRIMARY_OWNER_REQUIRED',
      channelLabel,
      options
    )
  }

  assertAuxiliarySlotSender(
    event: WindowTrustEventLike,
    slotKey: unknown,
    channelLabel: string,
    options?: WindowTrustCheckOptions
  ): WindowTrustDecision {
    const sender = event.sender
    if (!isLiveTopLevelWindowSender(sender)) {
      return this.reject(channelLabel, 'AUXILIARY_SLOT_OWNERSHIP_REQUIRED')
    }
    if (!this.isCurrentMainFrame(event, sender, options)) {
      return this.reject(channelLabel, 'MAIN_FRAME_REQUIRED')
    }
    const record = this.registry.fromSender(sender)
    if (
      !isWindowSlotKey(slotKey) ||
      record?.role !== 'auxiliary-workbench' ||
      this.registry.slotOf(sender) !== slotKey
    ) {
      return this.reject(channelLabel, 'AUXILIARY_SLOT_OWNERSHIP_REQUIRED')
    }
    return { ok: true }
  }

  requirePrimaryOwnerSender(
    event: WindowTrustEventLike,
    channelLabel: string,
    options?: WindowTrustCheckOptions
  ): void {
    throwIfTrustRejected(
      channelLabel,
      this.authorizePrimaryOwnerSender(event, channelLabel, options)
    )
  }

  requireWorkbenchSender(
    event: WindowTrustEventLike,
    channelLabel: string,
    options?: WindowTrustCheckOptions
  ): void {
    throwIfTrustRejected(channelLabel, this.authorizeWorkbenchSender(event, channelLabel, options))
  }

  requireAuxiliarySlotSender(
    event: WindowTrustEventLike,
    slotKey: unknown,
    channelLabel: string,
    options?: WindowTrustCheckOptions
  ): void {
    throwIfTrustRejected(
      channelLabel,
      this.assertAuxiliarySlotSender(event, slotKey, channelLabel, options)
    )
  }

  private authorizeCapability(
    event: WindowTrustEventLike,
    capability: WindowCapability,
    missingCode: WindowTrustRejectionCode,
    channelLabel: string,
    options?: WindowTrustCheckOptions
  ): WindowTrustDecision {
    const sender = event.sender
    if (!isLiveTopLevelWindowSender(sender)) {
      return this.reject(channelLabel, missingCode)
    }
    if (!this.isCurrentMainFrame(event, sender, options)) {
      return this.reject(channelLabel, 'MAIN_FRAME_REQUIRED')
    }
    return this.resolveCapabilities(sender).has(capability)
      ? { ok: true }
      : this.reject(channelLabel, missingCode)
  }

  private isCurrentMainFrame(
    event: WindowTrustEventLike,
    sender: WindowTrustSenderLike,
    options?: WindowTrustCheckOptions
  ): boolean {
    const mainFrame = readSenderMainFrame(sender)
    if (event.senderFrame == null || mainFrame == null || event.senderFrame !== mainFrame) {
      return false
    }
    if (options?.capturedFrameToken === undefined) {
      return true
    }
    const expected = options.capturedFrameToken
    if (
      typeof expected !== 'string' ||
      expected.length === 0 ||
      readFrameToken(mainFrame) !== expected
    ) {
      return false
    }
    if (this.registry.fromSender(sender) === null) {
      return this.companionCapabilities.has(sender.id)
    }
    const managedToken = this.registry.reconcileMainFrameToken
      ? this.registry.reconcileMainFrameToken(sender)
      : (readFrameToken(mainFrame) ?? this.registry.fromSender(sender)?.mainFrameToken ?? null)
    return managedToken === expected
  }

  private resolveCapabilities(sender: WindowTrustSenderLike): ReadonlySet<WindowCapability> {
    const managed = this.registry.fromSender(sender)
    if (managed) {
      return ROLE_CAPABILITIES[managed.role]
    }
    return this.companionCapabilities.get(sender.id) ?? EMPTY_CAPABILITIES
  }

  private reject(
    channelLabel: string,
    code: WindowTrustRejectionCode
  ): { readonly ok: false; readonly code: WindowTrustRejectionCode } {
    this.logRejection(`[multi-window-trust] Rejected ${channelLabel}: ${code}`)
    return { ok: false, code }
  }
}

export function createWindowSenderTrustRegistry(
  registry: ManagedWindowTrustLookup = windowRegistry,
  options?: { logRejection?: (message: string) => void }
): WindowSenderTrustRegistry {
  return new WindowSenderTrustRegistry(registry, options)
}

export const windowSenderTrustRegistry = createWindowSenderTrustRegistry(windowRegistry)

export const authorizePrimaryOwnerSender = (
  event: WindowTrustEventLike,
  channelLabel: string,
  options?: WindowTrustCheckOptions
): WindowTrustDecision =>
  windowSenderTrustRegistry.authorizePrimaryOwnerSender(event, channelLabel, options)

export const authorizeWorkbenchSender = (
  event: WindowTrustEventLike,
  channelLabel: string,
  options?: WindowTrustCheckOptions
): WindowTrustDecision =>
  windowSenderTrustRegistry.authorizeWorkbenchSender(event, channelLabel, options)

export const assertAuxiliarySlotSender = (
  event: WindowTrustEventLike,
  slotKey: unknown,
  channelLabel: string,
  options?: WindowTrustCheckOptions
): WindowTrustDecision =>
  windowSenderTrustRegistry.assertAuxiliarySlotSender(event, slotKey, channelLabel, options)

export const requirePrimaryOwnerSender = (
  event: WindowTrustEventLike,
  channelLabel: string,
  options?: WindowTrustCheckOptions
): void => windowSenderTrustRegistry.requirePrimaryOwnerSender(event, channelLabel, options)

export const requireWorkbenchSender = (
  event: WindowTrustEventLike,
  channelLabel: string,
  options?: WindowTrustCheckOptions
): void => windowSenderTrustRegistry.requireWorkbenchSender(event, channelLabel, options)

export const requireAuxiliarySlotSender = (
  event: WindowTrustEventLike,
  slotKey: unknown,
  channelLabel: string,
  options?: WindowTrustCheckOptions
): void =>
  windowSenderTrustRegistry.requireAuxiliarySlotSender(event, slotKey, channelLabel, options)
