import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import type { IPtyProvider } from '../../../providers/pty/provider-contract'
import { ptyOwnership } from '../provider/ownership-state'
import { getProviderForPty } from '../provider/registry'
import type { PtyRuntimeControllerDeps } from './controller-deps'
import {
  writeRefused,
  writeUnverifiable,
  isSettledWrite,
  type WriteSettlement
} from '../../../../shared/terminal/pty/lifecycle/pty-write-settlement'
import {
  isDrivingInputKind,
  type TerminalInputKind
} from '../../../../shared/terminal/input/terminal-input-kind'
import {
  optionalLatin1Arg,
  type TerminalInputEncoding
} from '../../../../shared/terminal/input/terminal-binary-input'

type RuntimeWriteDeps = Pick<PtyRuntimeControllerDeps, 'runtime' | 'pendingHeldInputWriteByPty'>

function chainBehindHeldInput<T>(
  pendingHeldInputWriteByPty: Map<string, Promise<void>>,
  ptyId: string,
  heldTail: Promise<void>,
  run: () => T | Promise<T>
): Promise<T> {
  const next = heldTail.then(run, run)
  const settled = next.then(
    () => {},
    () => {}
  )
  pendingHeldInputWriteByPty.set(ptyId, settled)
  void settled.finally(() => {
    if (pendingHeldInputWriteByPty.get(ptyId) === settled) {
      pendingHeldInputWriteByPty.delete(ptyId)
    }
  })
  return next
}

export function writePtyFromRuntimeController(
  deps: RuntimeWriteDeps,
  ptyId: string,
  data: string,
  inputKind: TerminalInputKind,
  options?: { encoding?: TerminalInputEncoding }
): boolean
export function writePtyFromRuntimeController(
  deps: RuntimeWriteDeps,
  ptyId: string,
  data: string,
  inputKind: TerminalInputKind,
  options: {
    waitForSettlement: true
    encoding?: TerminalInputEncoding
    beforeQueuedWrite?: () => void | Promise<void>
  }
): WriteSettlement | Promise<WriteSettlement>
export function writePtyFromRuntimeController(
  deps: RuntimeWriteDeps,
  ptyId: string,
  data: string,
  inputKind: TerminalInputKind,
  options?: {
    waitForSettlement?: true
    encoding?: TerminalInputEncoding
    beforeQueuedWrite?: () => void | Promise<void>
  }
): boolean | WriteSettlement | Promise<WriteSettlement> {
  const encodingArg = optionalLatin1Arg(options?.encoding)
  const observeAcceptedInput = (): void => {
    if (isDrivingInputKind(inputKind) && ptyOwnership.get(ptyId) === LOCAL_EXECUTION_HOST_ID) {
      deps.runtime?.observeClaudeTerminalEvidence?.(ptyId, { kind: 'input', data })
      deps.runtime?.noteRuntimeTerminalInput?.(ptyId)
    }
  }
  const executeSettled = (): WriteSettlement | Promise<WriteSettlement> => {
    let provider: IPtyProvider
    try {
      provider = getProviderForPty(ptyId)
    } catch {
      return writeRefused('provider_unavailable')
    }
    // Refuse unsupported settlement before effects; fire-and-forget acceptance cannot clear durable mailbox reservations.
    if (!provider.writeWithSettlement) {
      return writeRefused('provider_cannot_settle')
    }
    deps.runtime?.terminalRunFacts?.recordInput(ptyId, inputKind, data)
    try {
      const result = provider.writeWithSettlement(ptyId, data, ...encodingArg)
      const observe = (settlement: WriteSettlement): WriteSettlement => {
        if (settlement.outcome === 'accepted') {
          observeAcceptedInput()
        }
        return settlement
      }
      return isSettledWrite(result)
        ? observe(result)
        : result.then(observe, () => writeUnverifiable('provider_threw_after_handoff', true))
    } catch {
      // A synchronous throw cannot prove the transport took nothing.
      return writeUnverifiable('provider_threw_after_handoff', true)
    }
  }
  const executeFireAndForget = (): boolean => {
    let provider: IPtyProvider
    try {
      provider = getProviderForPty(ptyId)
    } catch {
      return false
    }
    deps.runtime?.terminalRunFacts?.recordInput(ptyId, inputKind, data)
    try {
      const accepted = provider.write(ptyId, data, ...encodingArg) !== false
      if (accepted) {
        observeAcceptedInput()
      }
      return accepted
    } catch {
      return false
    }
  }

  // Keep phone, CLI and agent writes ordered behind held-input writes during a window move (REVIEW-55731).
  const heldMap = deps.pendingHeldInputWriteByPty
  const heldTail = heldMap?.get(ptyId)
  if (options?.waitForSettlement) {
    if (!heldMap || !heldTail) {
      return executeSettled()
    }
    const { beforeQueuedWrite } = options
    return chainBehindHeldInput(
      heldMap,
      ptyId,
      heldTail,
      beforeQueuedWrite
        ? async () => {
            try {
              await beforeQueuedWrite()
            } catch {
              return writeRefused('provider_refused_write')
            }
            return executeSettled()
          }
        : executeSettled
    )
  }
  if (heldMap && heldTail) {
    try {
      getProviderForPty(ptyId)
    } catch {
      return false
    }
    void chainBehindHeldInput(heldMap, ptyId, heldTail, executeFireAndForget)
    return true
  }
  return executeFireAndForget()
}
