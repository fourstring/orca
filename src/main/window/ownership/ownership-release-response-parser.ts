import type { WorkspaceIdentity } from '../../../shared/window-ownership/window-claims'
import { isTerminalInputKind } from '../../../shared/terminal/input/terminal-input-kind'
import { isTerminalInputEncoding } from '../../../shared/terminal/input/terminal-binary-input'
import {
  OWNERSHIP_HELD_INPUT_SETTLED_CHANNEL,
  type HeldPtyInputSegment,
  type OwnershipReleaseResponse
} from '../../../shared/window-ownership/window-ownership-contracts'
import { sanitizeTabViewStateSnapshots } from '../../../shared/window-ownership/tab-view-state-handoff'
import {
  settleHeldPtyInput,
  type MainHeldPtyInputSegment
} from '../../ipc/pty/delivery/pty-window-holder-bridge'
import type { MainOwnershipReleaseResponse } from '../../runtime/window-ownership/window-ownership-ports'
import { windowDocTokenOf } from './window-document-generation'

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
  const views = sanitizeTabViewStateSnapshots(raw.views)
  return {
    transferId,
    heldInput,
    ...(flushIncomplete ? { flushIncomplete: true } : {}),
    ...(views.length > 0 ? { views } : {})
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
    ...(parsed.flushIncomplete ? { flushIncomplete: true } : {}),
    ...(parsed.views && parsed.views.length > 0
      ? { views: parsed.views, sourceDoc: windowDocTokenOf(sender) }
      : {})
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

export function createFollowUpReleaseTracker(ttlMs: number) {
  const entries = new Map<
    string,
    {
      readonly webContentsId: number
      readonly workspaces: ReadonlySet<WorkspaceIdentity>
      readonly timer: ReturnType<typeof setTimeout>
    }
  >()
  return {
    remember(
      transferId: string,
      webContentsId: number,
      workspaces: ReadonlySet<WorkspaceIdentity>
    ): void {
      const existing = entries.get(transferId)
      if (existing) {
        clearTimeout(existing.timer)
      }
      const timer = setTimeout(() => {
        entries.delete(transferId)
      }, ttlMs)
      timer.unref?.()
      entries.set(transferId, { webContentsId, workspaces, timer })
    },
    get: (transferId: string) => entries.get(transferId),
    clear(): void {
      for (const entry of entries.values()) {
        clearTimeout(entry.timer)
      }
      entries.clear()
    }
  }
}
