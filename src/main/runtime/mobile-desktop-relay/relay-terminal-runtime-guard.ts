import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { TERMINAL_SEND_INCARNATION_GUARD_RUNTIME_CAPABILITY } from '../../../shared/terminal/runtime-policy/terminal-runtime-capabilities'
import type { RemoteRuntimePassthroughSocket } from '../../../shared/remote-runtime/remote-runtime-passthrough-socket'
import type { RelayedPhoneReplies } from './relayed-phone-frames'

export type RelayedTerminalRuntimeErrorCode =
  | 'runtime_environment_changed'
  | 'runtime_compat_block'
  | 'remote_runtime_unavailable'
  | 'invalid_argument'

export class RelayedTerminalRuntimeError extends Error {
  constructor(
    readonly code: RelayedTerminalRuntimeErrorCode,
    message: string,
    readonly observedRuntimeId?: string | null
  ) {
    super(message)
    this.name = 'RelayedTerminalRuntimeError'
  }
}

const relayedTerminalStatus = lazyZodSchema(() =>
  z.looseObject({
    ok: z.literal(true),
    result: z.looseObject({
      runtimeId: z.string().optional(),
      capabilities: z.array(z.string()).optional()
    }),
    _meta: z
      .looseObject({
        runtimeId: z.union([z.string(), z.null()]).optional()
      })
      .optional()
  })
)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasExpectedIncarnationIdInFrame(frame: string): boolean {
  let parsed: unknown
  try {
    parsed = JSON.parse(frame)
  } catch {
    return false
  }
  return (
    isRecord(parsed) && isRecord(parsed.params) && parsed.params.expectedIncarnationId !== undefined
  )
}

const GUARDED_RELAYED_TERMINAL_METHODS: ReadonlySet<string> = new Set([
  'terminal.list',
  'terminal.agentStatus',
  'terminal.send'
])

/** Verify expected downstream runtimeId (and incarnation-guard capability for guarded terminal calls)
 *  on the exact live downstream socket before forwarding the request frame. */
export function verifyRelayedTerminalRuntime(args: {
  method: string
  frame: string
  expectedRuntimeId: unknown
  delegatedScope?: 'runtime'
  socket: RemoteRuntimePassthroughSocket
  replies: RelayedPhoneReplies
  isCurrent: () => boolean
  timeoutMs: number
  signal?: AbortSignal
}): Promise<void> | undefined {
  if (!GUARDED_RELAYED_TERMINAL_METHODS.has(args.method)) {
    return undefined
  }
  const isTerminalMethod = args.method === 'terminal.send' || args.method === 'terminal.agentStatus'
  const hasIncarnation = isTerminalMethod && hasExpectedIncarnationIdInFrame(args.frame)
  if (args.expectedRuntimeId === undefined) {
    if (args.delegatedScope === 'runtime' && hasIncarnation) {
      return Promise.reject(
        new RelayedTerminalRuntimeError(
          'runtime_environment_changed',
          'Runtime environment identity is required for guarded terminal calls.'
        )
      )
    }
    return undefined
  }
  if (typeof args.expectedRuntimeId !== 'string' || !args.expectedRuntimeId.trim()) {
    return Promise.reject(
      new RelayedTerminalRuntimeError('invalid_argument', 'Invalid expectedRelayedRuntimeId.')
    )
  }
  const pinnedRuntimeId = args.expectedRuntimeId.trim()
  const requireIncarnationGuard =
    args.method === 'terminal.send' || (args.method === 'terminal.agentStatus' && hasIncarnation)
  const id = `relay-terminal-runtime:${randomUUID()}`
  return args.replies
    .request(
      id,
      () => args.socket.send(JSON.stringify({ id, method: 'status.get' })),
      args.timeoutMs,
      args.signal
    )
    .then(
      (reply) => {
        if (!args.isCurrent()) {
          return
        }
        const status = relayedTerminalStatus.safeParse(reply)
        if (!status.success) {
          throw new RelayedTerminalRuntimeError(
            'remote_runtime_unavailable',
            'Unable to confirm the executing Orca server. Try again.'
          )
        }
        const liveRuntimeId = status.data.result.runtimeId?.trim() ?? ''
        const metaRuntimeId = status.data._meta?.runtimeId
        if (
          !liveRuntimeId ||
          liveRuntimeId !== pinnedRuntimeId ||
          (typeof metaRuntimeId === 'string' && metaRuntimeId !== pinnedRuntimeId)
        ) {
          throw new RelayedTerminalRuntimeError(
            'runtime_environment_changed',
            'Runtime environment identity changed; refresh and try again',
            liveRuntimeId || null
          )
        }
        if (
          requireIncarnationGuard &&
          !status.data.result.capabilities?.includes(
            TERMINAL_SEND_INCARNATION_GUARD_RUNTIME_CAPABILITY
          )
        ) {
          throw new RelayedTerminalRuntimeError(
            'runtime_compat_block',
            'Update Orca on this host to send to this terminal.',
            liveRuntimeId
          )
        }
      },
      (error: unknown) => {
        if (error instanceof RelayedTerminalRuntimeError) {
          throw error
        }
        throw new RelayedTerminalRuntimeError(
          'remote_runtime_unavailable',
          error instanceof Error ? error.message : 'Unable to confirm the executing Orca server.'
        )
      }
    )
}
