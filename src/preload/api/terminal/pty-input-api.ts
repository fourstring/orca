import type { TerminalInputEncoding } from '../../../shared/terminal/input/terminal-binary-input'
import type { TerminalInputKind } from '../../../shared/terminal/input/terminal-input-kind'

export type PtyInputApi = {
  write: (
    id: string,
    data: string,
    inputKind: TerminalInputKind,
    encoding?: TerminalInputEncoding
  ) => void
  /** Genuine xterm input admitted by a local or remote transport; carries no terminal bytes. */
  noteUserInput?: () => void
  /** `requireWriteSettlement` waits for the provider's acknowledgment on any provider. */
  writeAccepted: (
    id: string,
    data: string,
    inputKind: TerminalInputKind,
    options?: {
      requireWriteSettlement?: true
      requireStartupDialog?: string
      encoding?: TerminalInputEncoding
    }
  ) => Promise<boolean>
  evaluateDraftHook?: (
    id: string,
    data: string,
    inputKind: TerminalInputKind,
    enter: boolean
  ) => Promise<{ allowed: true; text: string; enter: boolean } | { allowed: false }>
  onWriteUnavailable?: (callback: (payload: { id: string }) => void) => () => void
}
