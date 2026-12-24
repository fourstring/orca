// Stamped per connection on status.get alongside runtime.client-relay.v1: this desktop verifies
// relayed terminal runtime identity and terminal.send-incarnation-guard.v1 on the live downstream
// socket before forwarding a pinned guarded terminal request.
export const RELAY_TERMINAL_GUARD_CAPABILITY = 'runtime.client-relay-terminal-guard.v1' as const

export function hasRelayTerminalGuardCapability(
  capabilities: readonly string[] | undefined
): boolean {
  return capabilities?.includes(RELAY_TERMINAL_GUARD_CAPABILITY) === true
}
