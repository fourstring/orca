import type { AgentSessionObservedForkSupport } from '../../../shared/agent-session/agent-session-wire'
import type { AgentSessionOptionsResult } from '../../../shared/agent-session/options/protocol/agent-session-options-result'
import { createAgentModelEffortDiscovery } from './agent-model-catalog-effort-discovery'
import {
  agentModelCatalogEntry,
  type AgentModelCatalogConfiguredChoice,
  type AgentModelCatalogEntry,
  type AgentModelCatalogLiveListing
} from './agent-model-catalog-entry'
import {
  agentModelCatalogLaunchAgents,
  invalidateAgentModelCatalogVerification
} from './agent-model-catalog-entry-lifetime'
import type { AgentModelCatalogFailures } from './agent-model-catalog-failures'
import { AgentModelCatalogInputs } from './agent-model-catalog-inputs'
import type { AgentModelCatalogListingWaiters } from './agent-model-catalog-listing-waiters'
import {
  refreshAgentModelCatalogListing,
  type AgentModelCatalogListModels,
  type AgentModelCatalogListingBudget,
  type InFlightListing
} from './agent-model-catalog-lister'
import type { AgentModelCatalogPersistence } from './agent-model-catalog-persistence'
import { withSeenRows } from './agent-model-catalog-seen-rows'

export function createCatalogStoreSubsystems(state: {
  entries: Map<string, AgentModelCatalogEntry>
  refreshes: Map<string, InFlightListing>
  dueEntries: Set<string>
  failures: AgentModelCatalogFailures
  partialAttempts: Map<string, { agent: string; at: number }>
  forkSupportAttempted: Set<string>
  listingWaiters: AgentModelCatalogListingWaiters
  retirementRevisions: Map<string, number>
  expireFailures: (agent: string) => void
  hasActiveFailure: (key: string) => boolean
  lifetimeState: () => {
    entries: Map<string, AgentModelCatalogEntry>
    persistence: AgentModelCatalogPersistence | null
  }
  now: () => number
  cap: number
}) {
  return {
    inputs: new AgentModelCatalogInputs({
      entries: state.entries,
      refreshes: state.refreshes,
      dueEntries: state.dueEntries,
      failures: state.failures,
      partialAttempts: state.partialAttempts,
      forkSupportAttempted: state.forkSupportAttempted,
      listingWaiters: state.listingWaiters,
      agents: () => agentModelCatalogLaunchAgents(state.retirementRevisions, state.entries),
      retireAgent: state.expireFailures,
      invalidateVerification: (fingerprint) =>
        invalidateAgentModelCatalogVerification(state.lifetimeState(), fingerprint),
      cap: state.cap
    }),
    efforts: createAgentModelEffortDiscovery({
      entries: state.entries,
      refreshes: state.refreshes,
      attempts: state.partialAttempts,
      failed: state.hasActiveFailure,
      now: state.now,
      cap: state.cap
    })
  }
}

export function replaceRequiredForkSupportAgents(
  target: Set<string>,
  agents: Iterable<string> | undefined
): void {
  target.clear()
  if (agents) {
    for (const agent of agents) {
      target.add(agent)
    }
  }
}

export function refreshCatalogStoreEntry(
  store: {
    entries: Map<string, AgentModelCatalogEntry>
    dueEntries: Set<string>
    partialAttempts: Map<string, { agent: string; at: number }>
    refreshes: Map<string, InFlightListing>
    listingWaiters: AgentModelCatalogListingWaiters
    efforts: ReturnType<typeof createAgentModelEffortDiscovery>
    probeFailed: (fingerprint: string, agent: string, error: unknown) => void
    writeSuccess: Parameters<typeof refreshAgentModelCatalogListing>[0]['writeSuccess']
    maxTargets: number
  },
  fingerprint: string,
  agent: string,
  listModels: AgentModelCatalogListModels,
  budget?: AgentModelCatalogListingBudget,
  selectedModel?: string
): Promise<AgentModelCatalogEntry | null> {
  return refreshAgentModelCatalogListing({
    fingerprint,
    agent,
    listModels,
    selectedModel,
    maxTargets: store.maxTargets,
    targetDue: (model) => store.efforts.due(fingerprint, model),
    targetAttempted: (model) => store.efforts.attempted(fingerprint, agent, model),
    budget,
    refreshes: store.refreshes,
    listingWaiters: store.listingWaiters,
    failed: (error) => {
      if (store.entries.has(fingerprint)) {
        store.dueEntries.add(fingerprint)
      }
      store.partialAttempts.delete(fingerprint)
      store.probeFailed(fingerprint, agent, error)
    },
    writeSuccess: store.writeSuccess
  })
}

export function observedForkSupport(
  support: AgentSessionOptionsResult['forkSupport']
): AgentSessionObservedForkSupport | undefined {
  return support === 'supported' || support === 'unsupported' ? support : undefined
}

export function withLiveCatalogListing<
  T extends Pick<AgentModelCatalogLiveListing, 'models' | 'fastModeSupport'> & {
    forkSupport?: AgentSessionOptionsResult['forkSupport']
  }
>(
  options: T,
  configuredDefault?: AgentModelCatalogConfiguredChoice | null
): T & { catalogListing: AgentModelCatalogLiveListing } {
  const forkSupport = observedForkSupport(options.forkSupport)
  return {
    ...options,
    catalogListing: {
      models: options.models,
      ...(options.fastModeSupport ? { fastModeSupport: options.fastModeSupport } : {}),
      ...(forkSupport ? { forkSupport } : {}),
      ...(configuredDefault !== undefined ? { configuredDefault } : {})
    }
  }
}

export function entryRequiresForkSupportRefresh(
  entry: Pick<AgentModelCatalogEntry, 'agent' | 'fingerprint' | 'forkSupport'>,
  required: ReadonlySet<string>,
  attempted: ReadonlySet<string>
): boolean {
  return (
    required.has(entry.agent) &&
    entry.forkSupport === undefined &&
    !attempted.has(entry.fingerprint)
  )
}

/** Backfill observed ACP fork support onto cached entries of `agent` that still lack it. */
export function recordAgentModelCatalogForkSupport(
  state: {
    entries: Map<string, AgentModelCatalogEntry>
    forkSupportAttempted: Set<string>
    persistence: AgentModelCatalogPersistence | null
    notify: (fingerprint: string) => void
  },
  agent: string,
  forkSupport: AgentSessionObservedForkSupport
): void {
  const updated: AgentModelCatalogEntry[] = []
  for (const [fingerprint, previous] of state.entries) {
    if (previous.agent !== agent || previous.forkSupport !== undefined) {
      continue
    }
    const discovered = previous.discovered ? { ...previous.discovered, forkSupport } : null
    const live = !discovered && previous.live ? { ...previous.live, forkSupport } : previous.live
    const rebuilt = agentModelCatalogEntry(
      previous.agent,
      previous.fingerprint,
      discovered,
      live,
      previous.configured,
      previous.inputStamp,
      previous.unavailable,
      previous.verifiedAt
    )
    const entry = withSeenRows(rebuilt, previous.seen)
    if (!entry) {
      continue
    }
    state.entries.set(fingerprint, entry)
    state.forkSupportAttempted.delete(fingerprint)
    updated.push(entry)
  }
  if (updated.length === 0) {
    return
  }
  state.persistence?.save(() => [...state.entries.values()], updated)
  for (const entry of updated) {
    state.notify(entry.fingerprint)
  }
}
