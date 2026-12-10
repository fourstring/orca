import { shortcutPlatform } from '@/app-shell/chrome/app-window-chrome'
import { isLocalWindowsDesktopClient } from '@/app-shell/chrome/desktop-window-chrome'
import { getRuntimeTargetForFileOwner } from '@/lib/files/access/file-owner-runtime-target'
import { getOpenFileExecutionHostId } from '@/lib/workspace/ownership/unified-tab-host-ownership'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import type { AppState } from '@/store/types'
import { parseWslUncPath } from '../../../shared/file-access/wsl-paths'
import { buildComparableEditorFileKey } from '../../../shared/multi-window/comparable-editor-file-key'
import {
  isWindowSlotKey,
  type WindowSlotKey
} from '../../../shared/multi-window/window-descriptor-types'
import { subscribeWindowEvent } from './window-bus-client'

const PRIMARY_AUXILIARY_REDOCK_STATE_TOPIC = 'auxiliaryClose.primarySlotRedockState'

const activePhysicalLockKeys = new Map<string, number>()
const activeTransferFileIds = new Set<string>()
const transferLockListeners = new Set<() => void>()

const primaryRedockSlotsFromMain = new Set<WindowSlotKey>()
const primaryAdoptionSlotsInFlight = new Set<WindowSlotKey>()
const primaryRedockEpochBySlot = new Map<WindowSlotKey, number>()
const primaryRedockListeners = new Set<() => void>()

function bumpPrimaryRedockEpoch(slotKey: WindowSlotKey): void {
  primaryRedockEpochBySlot.set(slotKey, (primaryRedockEpochBySlot.get(slotKey) ?? 0) + 1)
}

function notifyTransferLockListeners(): void {
  transferLockListeners.forEach((listener) => listener())
}

function notifyPrimaryRedockListeners(): void {
  primaryRedockListeners.forEach((listener) => listener())
}

/** Canonical physical-file key so opposite-direction moves for the same backing file collide safely across workspaces. */
export function buildEditorTabTransferLockKey(args: {
  state: AppState
  file: Pick<OpenFile, 'worktreeId' | 'filePath' | 'runtimeEnvironmentId' | 'externalSshTargetId'> &
    Partial<Pick<OpenFile, 'operationProvenance'>>
  hostIdOverride?: string
}): string {
  const { state, file, hostIdOverride } = args
  const target = getRuntimeTargetForFileOwner(state, file.worktreeId, file.runtimeEnvironmentId)
  const environmentId = target?.kind === 'environment' ? target.environmentId : null
  const hostId = hostIdOverride ?? getOpenFileExecutionHostId(file)
  // Unify \\wsl$\ and \\wsl.localhost\ spellings (and //wsl.../ on local Windows) so opposite-direction moves share one lock key.
  const isWslCandidate =
    file.filePath.startsWith('\\\\') ||
    (environmentId === null &&
      hostId === 'local' &&
      isLocalWindowsDesktopClient() &&
      file.filePath.startsWith('//'))
  const wsl = isWslCandidate ? parseWslUncPath(file.filePath) : null
  if (wsl) {
    return `${environmentId || hostId || 'local'}::wsl://${wsl.distro.toLowerCase()}${wsl.linuxPath}`
  }
  return buildComparableEditorFileKey({
    environmentId,
    hostId,
    filePath: file.filePath,
    platform: shortcutPlatform
  })
}

export function isEditorTabTransferKeyLocked(lockKey: string): boolean {
  return (activePhysicalLockKeys.get(lockKey) ?? 0) > 0
}

export function isEditorTabFileTransferInFlight(fileId: string): boolean {
  return activeTransferFileIds.has(fileId)
}

export function acquireEditorTabTransferLock(
  lockKey: string,
  fileId?: string
): (() => void) | null {
  if (isEditorTabTransferKeyLocked(lockKey)) {
    return null
  }
  if (fileId && activeTransferFileIds.has(fileId)) {
    return null
  }
  activePhysicalLockKeys.set(lockKey, (activePhysicalLockKeys.get(lockKey) ?? 0) + 1)
  if (fileId) {
    activeTransferFileIds.add(fileId)
  }
  notifyTransferLockListeners()

  let released = false
  return () => {
    if (released) {
      return
    }
    released = true
    const remaining = (activePhysicalLockKeys.get(lockKey) ?? 1) - 1
    if (remaining <= 0) {
      activePhysicalLockKeys.delete(lockKey)
    } else {
      activePhysicalLockKeys.set(lockKey, remaining)
    }
    if (fileId) {
      activeTransferFileIds.delete(fileId)
    }
    notifyTransferLockListeners()
  }
}

export function subscribeEditorTabTransferLocks(listener: () => void): () => void {
  transferLockListeners.add(listener)
  return () => transferLockListeners.delete(listener)
}

export function markPrimaryRedockAdoptionInFlight(slotKey: WindowSlotKey, active: boolean): void {
  const changed = active
    ? !primaryAdoptionSlotsInFlight.has(slotKey)
    : primaryAdoptionSlotsInFlight.has(slotKey)
  if (!changed) {
    return
  }
  if (active) {
    primaryAdoptionSlotsInFlight.add(slotKey)
    bumpPrimaryRedockEpoch(slotKey)
  } else {
    primaryAdoptionSlotsInFlight.delete(slotKey)
  }
  notifyPrimaryRedockListeners()
}

export function getPrimaryRedockEpoch(slotKey: WindowSlotKey): number {
  return primaryRedockEpochBySlot.get(slotKey) ?? 0
}

export function isPrimaryAuxiliarySlotRedocking(slotKey: WindowSlotKey): boolean {
  return primaryRedockSlotsFromMain.has(slotKey) || primaryAdoptionSlotsInFlight.has(slotKey)
}

export function isAnyPrimaryRedockAdoptionInFlight(): boolean {
  return primaryAdoptionSlotsInFlight.size > 0
}

export function subscribePrimaryAuxiliarySlotRedocking(listener: () => void): () => void {
  primaryRedockListeners.add(listener)
  return () => primaryRedockListeners.delete(listener)
}

export function startPrimaryAuxiliaryRedockStateSync(): () => void {
  const stop = subscribeWindowEvent(PRIMARY_AUXILIARY_REDOCK_STATE_TOPIC, (raw) => {
    if (
      typeof raw !== 'object' ||
      raw === null ||
      Array.isArray(raw) ||
      !('slotKey' in raw) ||
      !isWindowSlotKey(raw.slotKey) ||
      !('redocking' in raw) ||
      typeof raw.redocking !== 'boolean'
    ) {
      return
    }
    const had = primaryRedockSlotsFromMain.has(raw.slotKey)
    if (raw.redocking) {
      primaryRedockSlotsFromMain.add(raw.slotKey)
      bumpPrimaryRedockEpoch(raw.slotKey)
    } else {
      primaryRedockSlotsFromMain.delete(raw.slotKey)
    }
    if (had !== raw.redocking) {
      notifyPrimaryRedockListeners()
    }
  })
  return () => {
    stop()
    if (primaryRedockSlotsFromMain.size > 0) {
      primaryRedockSlotsFromMain.clear()
      notifyPrimaryRedockListeners()
    }
  }
}
