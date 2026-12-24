import type { LspSyncDocumentParams } from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type {
  LspDocumentSyncSnapshot,
  LspRuntimeClient
} from '../../../../runtime/lsp/lsp-runtime-client'
import {
  captureHostIdentityFence,
  isHostIdentityFenceCurrent,
  type HostIdentityFence
} from '../../../../runtime/rpc/environment-revisions/host-identity-fence'
import type { HostRoute } from '../../../../runtime/rpc/targets/runtime-client-target'

type Publication = LspSyncDocumentParams & { syncKind: 'open' | 'change'; version: number }
const MAX_REPLAYS_PER_GAP = 2
type Target = Pick<
  Publication,
  'documentUri' | 'version' | 'filePath' | 'languageId' | 'isShadowDocument'
> & {
  fence: HostIdentityFence
  settled: boolean
  replayed?: boolean
}

export class LspDocumentPublisher {
  readonly leaseGeneration: number
  private latest?: Target
  private everConfirmed = false
  private needsReplay = false
  private replayAttempts = 0
  private recovery?: { target: Target; controller: AbortController }

  constructor(
    private readonly client: LspRuntimeClient,
    private readonly route: HostRoute
  ) {
    this.leaseGeneration = client.mintDocumentLeaseGeneration()
  }

  dispose(): void {
    this.latest = undefined
    this.recovery?.controller.abort()
  }

  isInitialPublishPending(): boolean {
    return !this.everConfirmed && this.latest !== undefined && !this.latest.settled
  }

  publish(params: Publication, getText: () => string): void {
    if (this.latest && (!this.everConfirmed || this.needsReplay || this.replayAttempts)) {
      this.observeConfirmation(
        this.client.getDocumentSyncSnapshot(this.route, params.documentUri),
        this.latest
      )
    }
    if (!this.recovery?.target.replayed) {
      this.recovery?.controller.abort()
    }
    const { documentUri, version, filePath, languageId, isShadowDocument, syncKind } = params
    const fence = captureHostIdentityFence(this.route)
    const target: Target = {
      documentUri,
      version,
      filePath,
      languageId,
      isShadowDocument,
      fence,
      settled: false
    }
    this.latest = target
    const options = { leaseGeneration: this.leaseGeneration, getText, nonBlocking: true }
    const settle = (missing: boolean): void => {
      const current = this.latest
      if (
        !current ||
        !isHostIdentityFenceCurrent(fence) ||
        (target !== current && (syncKind !== 'open' || this.everConfirmed || !missing))
      ) {
        return
      }
      target.settled = true
      this.needsReplay ||= missing
      this.recoverLatest()
    }
    void this.client.syncDocument(this.route, params, options).then(
      (result) => settle(!result.syncedSessions.length && !result.sessionReceipts?.length),
      () => settle(true)
    )
  }

  private recoverLatest(): void {
    const current = this.latest
    if (
      current?.settled &&
      this.needsReplay &&
      !current.replayed &&
      !this.recovery &&
      this.replayAttempts < MAX_REPLAYS_PER_GAP
    ) {
      this.recoverWhenLive(current)
    }
  }

  private observeConfirmation(snapshot: LspDocumentSyncSnapshot | null, target: Target): boolean {
    if (
      snapshot?.leaseGeneration !== this.leaseGeneration ||
      snapshot.targetVersion !== target.version ||
      snapshot.hostRecovering ||
      !isHostIdentityFenceCurrent(snapshot.fence) ||
      !snapshot.servers.some(
        (server) =>
          server.synced &&
          server.confirmedVersion === target.version &&
          (server.state === 'ready' || server.state === 'indexing')
      )
    ) {
      return false
    }
    this.everConfirmed = true
    this.needsReplay = false
    this.replayAttempts = 0
    return true
  }

  private recoverWhenLive(target: Target): void {
    const { client, route, leaseGeneration } = this
    const { documentUri, version, filePath, languageId, isShadowDocument, fence } = target
    const controller = new AbortController()
    this.recovery = { target, controller }
    const { signal } = controller
    const deadline = setTimeout(() => controller.abort(), 15_000)
    let unsubscribe: (() => void) | undefined
    const stopWaiting = (): void => {
      unsubscribe?.()
      unsubscribe = undefined
    }
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(deadline)
        stopWaiting()
        if (this.recovery?.controller !== controller) {
          return
        }
        this.recovery = undefined
        if (!target.replayed || !this.latest || !isHostIdentityFenceCurrent(fence)) {
          return
        }
        if (this.latest !== target) {
          this.recoverLatest()
        } else if (
          !this.observeConfirmation(client.getDocumentSyncSnapshot(route, documentUri), target)
        ) {
          this.replayAttempts++
        }
      },
      { once: true }
    )
    const attempt = (): void => {
      const snapshot = client.getDocumentSyncSnapshot(route, documentUri)
      if (
        signal.aborted ||
        this.latest !== target ||
        !isHostIdentityFenceCurrent(fence) ||
        client.supportsPersistentControlLeases?.(route) === false ||
        client.getOpenDocumentGeneration(route, documentUri) !== leaseGeneration ||
        snapshot?.leaseGeneration !== leaseGeneration ||
        snapshot.targetVersion !== version ||
        !isHostIdentityFenceCurrent(snapshot.fence) ||
        snapshot.hostRecovering ||
        this.observeConfirmation(snapshot, target)
      ) {
        controller.abort()
        return
      }
      const live = client
        .getSessionsForScope({
          route,
          filePath,
          languageId,
          skipProjectRootContainment: isShadowDocument
        })
        .some((session) => session.state === 'ready' || session.state === 'indexing')
      if (!live) {
        unsubscribe ??= client.subscribeSessions(attempt)
        return
      }
      stopWaiting()
      target.replayed = true
      void client
        .resyncTrackedDocument(route, documentUri, {
          leaseGeneration,
          expectedVersion: version,
          signal
        })
        .catch(() => undefined)
        .finally(() => controller.abort())
    }
    attempt()
  }
}
