export type AgentSessionPurpose = 'inline-chat'

export const isAgentSessionPurpose = (value: unknown): value is AgentSessionPurpose =>
  value === 'inline-chat'
