import { AGENT_SESSION_MCP_RUNTIME_CAPABILITY } from '../../../../shared/agent-session/capabilities/agent-session-runtime-capabilities'
import type { RuntimeClientTarget } from '../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import { useHostStructuredAgent } from '@/runtime/native-chat/agent-catalogs/use-host-structured-agent'
import { useStructuredAgentSessionHostCapabilityState } from '@/runtime/native-chat/host-capabilities/structured-agent-session-host-capability'

export function useInlineChatCommandSupport(target: RuntimeClientTarget, agent: string) {
  const registered = useHostStructuredAgent(target, agent)
  const remoteMcp = useStructuredAgentSessionHostCapabilityState(
    target.kind === 'local' ? null : target,
    AGENT_SESSION_MCP_RUNTIME_CAPABILITY
  )
  const opensMcp =
    registered?.capabilities.mcpServers === true &&
    (target.kind === 'local' || remoteMcp === 'supported')
  return { registered, opensMcp }
}
