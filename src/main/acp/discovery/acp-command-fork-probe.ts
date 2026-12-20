import type { AgentSessionObservedForkSupport } from '../../../shared/agent-session/agent-session-wire'
import type { AgentSessionModelOption } from '../../../shared/agent-session/options/model-catalog/agent-session-model-option'
import { withoutLeadingTerminalEscapes } from '../../../shared/json-stream/terminal-escape-prefix'
import {
  assertStructuredAgentResolutionCurrent,
  type StructuredAgentResolutionOperation
} from '../../native-chat/agent-launch/structured-agent-command-resolution'
import {
  runAgentModelCatalogListing,
  runAgentModelCatalogSession
} from '../../native-chat/agent-model-catalog/agent-model-catalog-probe-runner'
import {
  acpForkRequiresRuntimeDiscovery,
  observeAcpForkSupport,
  readAcpForkSupport
} from '../capabilities/acp-fork-support'
import type { AcpLaunchSpec } from '../launch/acp-launch-contract'
import { acpStructuredAgentDefinition } from '../session/acp-structured-agent-definitions'
import {
  applyLazyCommandConfigModelEfforts,
  type AcpModelCatalogConnection,
  type AcpModelConfigInput,
  type AcpModelDiscovery
} from './acp-model-discovery-policy'

/** Runs a command-based model listing and probes ACP initialize once when the agent needs runtime fork discovery. */
export async function probeCommandAcpModels(input: {
  spec: AcpLaunchSpec
  listing: Extract<AcpModelDiscovery, { kind: 'command' }>
  command: string
  prefixArgs: readonly string[]
  cwd: string
  env: Record<string, string>
  envToDelete?: readonly string[]
  configEffortsInput: AcpModelConfigInput
  runListing?: typeof runAgentModelCatalogListing
  connect: () => AcpModelCatalogConnection
  onSessionStarted: () => void
  run: { label: string; signal?: AbortSignal; timeoutMs: number | null }
  operation?: StructuredAgentResolutionOperation
}): Promise<{
  models: AgentSessionModelOption[]
  forkSupport?: AgentSessionObservedForkSupport
}> {
  const stdout = await (input.runListing ?? runAgentModelCatalogListing)(
    {
      command: input.command,
      args: [...input.prefixArgs, ...input.listing.args],
      cwd: input.cwd,
      env: input.env,
      envToDelete: input.envToDelete
    },
    { site: `${input.spec.agent}-model-catalog-probe`, signal: input.run.signal, timeoutMs: null }
  )
  assertStructuredAgentResolutionCurrent(input.operation)
  const models = await applyLazyCommandConfigModelEfforts(
    input.listing.parse(withoutLeadingTerminalEscapes(stdout)),
    input.spec.modelConfigEfforts,
    input.configEffortsInput
  )
  const forkSupport = await probeCommandAcpForkSupport(input)
  return { models, forkSupport }
}

/** Runs an initialize-only ACP handshake for command-listed agents whose fork support needs runtime discovery. */
export async function probeCommandAcpForkSupport(input: {
  spec: AcpLaunchSpec
  connect: () => AcpModelCatalogConnection
  onSessionStarted: () => void
  run: { label: string; signal?: AbortSignal; timeoutMs: number | null }
  operation?: StructuredAgentResolutionOperation
}): Promise<AgentSessionObservedForkSupport | undefined> {
  const { fork, portableFork } = acpStructuredAgentDefinition(input.spec).capabilities
  if (!acpForkRequiresRuntimeDiscovery(fork, true, portableFork)) {
    return undefined
  }
  const observed = readAcpForkSupport(input.spec.agent)
  if (observed !== 'unknown') {
    return observed
  }
  const support = await runAgentModelCatalogSession(
    input.connect,
    async (connection) => {
      const initialized = await connection.initialize()
      assertStructuredAgentResolutionCurrent(input.operation)
      input.onSessionStarted()
      return observeAcpForkSupport(input.spec.agent, initialized)
    },
    input.run
  ).catch(() => undefined)
  assertStructuredAgentResolutionCurrent(input.operation)
  input.run.signal?.throwIfAborted()
  return support
}

/** Runs an initialize-based ACP model probe and captures observed fork support. */
export async function probeInitializeAcpModels(input: {
  agent: string
  listing: Extract<AcpModelDiscovery, { kind: 'initialize' }>
  connect: () => AcpModelCatalogConnection
  onSessionStarted: () => void
  run: { label: string; signal?: AbortSignal; timeoutMs: number | null }
  operation?: StructuredAgentResolutionOperation
}): Promise<{
  models: AgentSessionModelOption[]
  configured?: { model?: string; effort?: string }
  forkSupport?: AgentSessionObservedForkSupport
}> {
  let forkSupport: AgentSessionObservedForkSupport | undefined
  const models = await runAgentModelCatalogSession(
    input.connect,
    async (connection) => {
      const initialized = await connection.initialize()
      assertStructuredAgentResolutionCurrent(input.operation)
      forkSupport = observeAcpForkSupport(input.agent, initialized)
      input.onSessionStarted()
      return input.listing.read(initialized, connection)
    },
    input.run
  )
  let configured: { model?: string; effort?: string } | undefined
  if (input.listing.listingNamesConfiguredModel) {
    const named = models.find((model) => model.isDefault)?.id
    configured = named ? { model: named } : {}
  }
  return { models, configured, forkSupport }
}
