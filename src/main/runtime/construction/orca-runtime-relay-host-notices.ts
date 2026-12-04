// The runtime layer that tells phones what a desktop relays changed, so they re-read instead of polling.
import { OrcaRuntimeWithAgentQuestions } from './orca-runtime-agent-questions'
import { installRuntimeCustomLspSync } from '../lsp/descriptor-registry/runtime-custom-lsp-sync'

export abstract class OrcaRuntimeWithRelayHostNotices extends OrcaRuntimeWithAgentQuestions {
  protected readonly stopCustomLspSync = installRuntimeCustomLspSync(this, this.store, {
    getCachedWorktrees: () => this.resolvedWorktrees.peek()?.worktrees ?? []
  })

  /** What mobileRelay.hosts.list answers changed. */
  notifyRelayHostsChanged(): void {
    this.emitClientEvent({ type: 'relayHostsChanged' })
  }

  /** A relayed server's agent rows changed. */
  notifyRelayHostRowsChanged(hostId: `runtime:${string}`): void {
    this.emitClientEvent({ type: 'relayHostRowsChanged', hostId })
  }
}
