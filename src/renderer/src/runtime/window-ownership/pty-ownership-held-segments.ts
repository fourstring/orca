import type { TerminalInputKind } from '../../../../shared/terminal/input/terminal-input-kind'
import {
  isAsciiOnlyTerminalInput,
  type TerminalInputEncoding
} from '../../../../shared/terminal/input/terminal-binary-input'
import type { HeldPtyInputSegment } from '../../../../shared/window-ownership/window-ownership-contracts'

export type BufferedHeldSegment = {
  data: string
  inputKind: TerminalInputKind
  encoding?: TerminalInputEncoding
  ackId?: string
}

export const toHeldSegment = (segment: BufferedHeldSegment): HeldPtyInputSegment => ({
  data: segment.data,
  inputKind: segment.inputKind,
  ...(segment.encoding === 'latin1' ? { encoding: segment.encoding } : {}),
  ...(segment.ackId !== undefined ? { ackId: segment.ackId } : {})
})

export const snapshotHeldSegments = (
  segments: readonly BufferedHeldSegment[]
): HeldPtyInputSegment[] => segments.map(toHeldSegment)

export function appendBufferedHeldSegment(
  segments: BufferedHeldSegment[],
  data: string,
  inputKind: TerminalInputKind,
  encoding?: TerminalInputEncoding
): void {
  if (data.length === 0) {
    return
  }
  const last = segments.at(-1)
  if (
    last &&
    last.ackId === undefined &&
    last.inputKind === inputKind &&
    (last.encoding ?? 'utf8') === (encoding ?? 'utf8') &&
    (encoding !== 'latin1' ||
      isAsciiOnlyTerminalInput(last.data) === isAsciiOnlyTerminalInput(data))
  ) {
    last.data += data
  } else {
    segments.push({
      data,
      inputKind,
      ...(encoding === 'latin1' ? { encoding } : {})
    })
  }
}
