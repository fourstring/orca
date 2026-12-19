import { isTerminalInputKind } from '../../../shared/terminal/input/terminal-input-kind'
import { isTerminalInputEncoding } from '../../../shared/terminal/input/terminal-binary-input'
import {
  OWNERSHIP_HELD_INPUT_SETTLED_CHANNEL,
  type HeldPtyInputSegment,
  type OwnershipReleaseResponse
} from '../../../shared/window-ownership/window-ownership-contracts'
import {
  settleHeldPtyInput,
  type MainHeldPtyInputSegment
} from '../../ipc/pty/delivery/pty-window-holder-bridge'
import type { MainOwnershipReleaseResponse } from '../../runtime/window-ownership/window-ownership-ports'

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function createHeldInputSettler(
  sender: Electron.WebContents,
  ackId: string
): (accepted: boolean) => void {
  let settled = false
  return (accepted) => {
    if (settled) {
      return
    }
    settled = true
    if (!sender.isDestroyed()) {
      try {
        sender.send(OWNERSHIP_HELD_INPUT_SETTLED_CHANNEL, { ackId, accepted })
      } catch {
        // A disposing window cannot receive settlement.
      }
    }
  }
}

function parseSerializableHeldInputSegments(rawEntry: unknown): HeldPtyInputSegment[] {
  if (typeof rawEntry === 'string') {
    return rawEntry.length > 0 ? [{ data: rawEntry, inputKind: 'driving' }] : []
  }
  if (!Array.isArray(rawEntry)) {
    return []
  }
  const segments: HeldPtyInputSegment[] = []
  for (const item of rawEntry) {
    if (!isPlainObject(item)) {
      continue
    }
    const { data, inputKind, encoding, ackId } = item
    if (
      typeof data !== 'string' ||
      data.length === 0 ||
      !isTerminalInputKind(inputKind) ||
      (encoding !== undefined && !isTerminalInputEncoding(encoding))
    ) {
      continue
    }
    const segment: HeldPtyInputSegment = {
      data,
      inputKind,
      ...(encoding === 'latin1' ? { encoding } : {}),
      ...(typeof ackId === 'string' && ackId.length > 0 ? { ackId } : {})
    }
    segments.push(segment)
  }
  return segments
}

export function parseSerializableOwnershipReleaseResponse(
  raw: unknown
): OwnershipReleaseResponse | null {
  if (!isPlainObject(raw)) {
    return null
  }
  const transferId = raw.transferId
  if (typeof transferId !== 'string' || transferId.length === 0) {
    return null
  }
  const heldInput: Record<string, HeldPtyInputSegment[]> = {}
  const rawHeldInput = raw.heldInput
  if (isPlainObject(rawHeldInput)) {
    for (const [ptyId, rawEntry] of Object.entries(rawHeldInput)) {
      const segments = parseSerializableHeldInputSegments(rawEntry)
      if (segments.length > 0) {
        heldInput[ptyId] = segments
      }
    }
  }
  const flushIncomplete = raw.flushIncomplete === true
  return {
    transferId,
    heldInput,
    ...(flushIncomplete ? { flushIncomplete: true } : {})
  }
}

export function parseOwnershipReleaseResponse(
  raw: unknown,
  sender: Electron.WebContents
): MainOwnershipReleaseResponse | null {
  const parsed = parseSerializableOwnershipReleaseResponse(raw)
  if (!parsed) {
    return null
  }
  const heldInput: Record<string, MainHeldPtyInputSegment[]> = {}
  for (const [ptyId, segments] of Object.entries(parsed.heldInput)) {
    heldInput[ptyId] = segments.map((segment) =>
      segment.ackId
        ? { ...segment, onSettled: createHeldInputSettler(sender, segment.ackId) }
        : segment
    )
  }
  return {
    transferId: parsed.transferId,
    heldInput,
    ...(parsed.flushIncomplete ? { flushIncomplete: true } : {})
  }
}

export function settleAllHeldInput(
  heldInput: Readonly<Record<string, readonly MainHeldPtyInputSegment[]>>,
  accepted: boolean
): void {
  for (const segments of Object.values(heldInput)) {
    settleHeldPtyInput(segments, accepted)
  }
}
