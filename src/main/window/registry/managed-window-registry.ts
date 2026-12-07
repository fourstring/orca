import type { BrowserWindow } from 'electron'
import type {
  DetachedSurfaceKind,
  OrcaWindowId,
  WindowRole,
  WindowSlotKey
} from '../../../shared/multi-window/window-descriptor-types'
import {
  bindManagedWindowLifecycleListeners,
  isLiveManagedSenderIdentity,
  readManagedMainFrameToken,
  reconcileManagedRecordFrameToken,
  type InternalManagedWindowRecord
} from './managed-window-frame-lifecycle'
import type {
  FrameTokenRotatedEvent,
  ManagedBrowserWindowLike,
  ManagedSenderIdentity,
  ManagedWindowRecord,
  WindowGoneEvent
} from './managed-window-registry-types'

export type * from './managed-window-registry-types'

function isWorkbenchRole(role: WindowRole): boolean {
  return role === 'primary' || role === 'auxiliary-workbench'
}

export class ManagedWindowRegistry<TWindow extends ManagedBrowserWindowLike = BrowserWindow> {
  private readonly byWindowId = new Map<OrcaWindowId, InternalManagedWindowRecord<TWindow>>()
  private readonly byBrowserWindowId = new Map<number, InternalManagedWindowRecord<TWindow>>()
  private readonly byWebContentsId = new Map<number, InternalManagedWindowRecord<TWindow>>()
  private readonly bySlotKey = new Map<WindowSlotKey, InternalManagedWindowRecord<TWindow>>()
  private readonly windowGoneListeners = new Set<(info: WindowGoneEvent) => void>()
  private readonly frameTokenRotatedListeners = new Set<(info: FrameTokenRotatedEvent) => void>()

  registerWindow(entry: {
    windowId: OrcaWindowId
    role: WindowRole
    slotKey: WindowSlotKey
    surfaceKind: DetachedSurfaceKind | null
    window: TWindow
  }): () => void {
    const { windowId, role, slotKey, surfaceKind, window } = entry
    const webContents: TWindow['webContents'] = window.webContents
    const prev = this.evictConflicts(windowId, role, slotKey, window.id, webContents.id)

    const record: InternalManagedWindowRecord<TWindow> = {
      windowId,
      browserWindowId: window.id,
      webContentsId: webContents.id,
      role,
      slotKey,
      surfaceKind,
      window,
      webContents,
      mainFrameToken: prev?.renderProcessGone ? null : readManagedMainFrameToken(webContents),
      crashedFrameToken: prev?.crashedFrameToken ?? null,
      renderProcessGone: prev?.renderProcessGone ?? false,
      unregistered: false,
      detachListeners: () => {}
    }

    record.detachListeners = bindManagedWindowLifecycleListeners({
      record,
      isCurrentRecord: () =>
        !record.unregistered && this.byWebContentsId.get(webContents.id) === record,
      onRotateFrameToken: (nextToken) => this.rotateFrameToken(record, nextToken),
      onGone: () => this.unregisterRecord(record)
    })

    this.byWindowId.set(record.windowId, record)
    this.byBrowserWindowId.set(record.browserWindowId, record)
    this.byWebContentsId.set(record.webContentsId, record)
    if (record.role !== 'companion') {
      this.bySlotKey.set(record.slotKey, record)
    }
    return () => this.unregisterRecord(record)
  }

  unregisterByWebContentsId(webContentsId: number): void {
    const record = this.byWebContentsId.get(webContentsId)
    if (record) {
      this.unregisterRecord(record)
    }
  }

  reconcileMainFrameToken(sender: ManagedSenderIdentity): string | null {
    if (!isLiveManagedSenderIdentity(sender)) {
      return null
    }
    const record = this.byWebContentsId.get(sender.id)
    if (!record || !this.isAlive(record)) {
      return null
    }
    return reconcileManagedRecordFrameToken(record, (nextToken) =>
      this.rotateFrameToken(record, nextToken)
    )
  }

  getPrimaryWindow(): TWindow | null {
    return this.findPrimaryRecord()?.window ?? null
  }

  getPrimaryWebContents(): TWindow['webContents'] | null {
    const primary = this.findPrimaryRecord()
    return primary && !primary.webContents.isDestroyed() ? primary.webContents : null
  }

  fromSender(sender: ManagedSenderIdentity): ManagedWindowRecord<TWindow> | null {
    return isLiveManagedSenderIdentity(sender) ? this.getRecordByWebContentsId(sender.id) : null
  }

  slotOf(sender: ManagedSenderIdentity): WindowSlotKey | null {
    return this.fromSender(sender)?.slotKey ?? null
  }

  getWindowBySlot(slotKey: WindowSlotKey): TWindow | null {
    const record = this.bySlotKey.get(slotKey)
    return record && !record.window.isDestroyed() ? record.window : null
  }

  getSurfaceOwnerWindow(surfaceKind: DetachedSurfaceKind): TWindow | null {
    for (const record of this.byWebContentsId.values()) {
      if (
        record.role === 'auxiliary-workbench' &&
        record.surfaceKind === surfaceKind &&
        !record.window.isDestroyed()
      ) {
        return record.window
      }
    }
    return null
  }

  listWorkbenchWindows(): TWindow[] {
    return Array.from(this.byWebContentsId.values())
      .filter((record) => isWorkbenchRole(record.role) && !record.window.isDestroyed())
      .map((record) => record.window)
  }

  listWorkbenchWebContents(): TWindow['webContents'][] {
    return Array.from(this.byWebContentsId.values())
      .filter((record) => isWorkbenchRole(record.role) && this.isAlive(record))
      .map((record) => record.webContents)
  }

  broadcastToWorkbenchWindows(
    channel: string,
    payload: unknown,
    options?: { excludeWebContentsId?: number }
  ): void {
    for (const contents of this.listWorkbenchWebContents()) {
      if (contents.id !== options?.excludeWebContentsId) {
        contents.send(channel, payload)
      }
    }
  }

  isAnyManagedWindowFocused(): boolean {
    for (const record of this.byWebContentsId.values()) {
      if (!record.window.isDestroyed() && record.window.isFocused()) {
        return true
      }
    }
    return false
  }

  reloadAllWorkbenchWindows(): void {
    for (const contents of this.listWorkbenchWebContents()) {
      contents.reload()
    }
  }

  getRecordByWindowId(windowId: OrcaWindowId): ManagedWindowRecord<TWindow> | null {
    const record = this.byWindowId.get(windowId)
    return record && this.isAlive(record) ? this.toSnapshot(record) : null
  }

  getRecordByBrowserWindowId(browserWindowId: number): ManagedWindowRecord<TWindow> | null {
    const record = this.byBrowserWindowId.get(browserWindowId)
    return record && this.isAlive(record) ? this.toSnapshot(record) : null
  }

  getRecordByWebContentsId(webContentsId: number): ManagedWindowRecord<TWindow> | null {
    const record = this.byWebContentsId.get(webContentsId)
    return record && this.isAlive(record) ? this.toSnapshot(record) : null
  }

  onWindowGone(listener: (info: WindowGoneEvent) => void): () => void {
    this.windowGoneListeners.add(listener)
    return () => this.windowGoneListeners.delete(listener)
  }

  onFrameTokenRotated(listener: (info: FrameTokenRotatedEvent) => void): () => void {
    this.frameTokenRotatedListeners.add(listener)
    return () => this.frameTokenRotatedListeners.delete(listener)
  }

  private findPrimaryRecord(): InternalManagedWindowRecord<TWindow> | null {
    const bySlot = this.bySlotKey.get('primary')
    if (bySlot?.role === 'primary' && !bySlot.window.isDestroyed()) {
      return bySlot
    }
    for (const record of this.byWebContentsId.values()) {
      if (record.role === 'primary' && !record.window.isDestroyed()) {
        return record
      }
    }
    return null
  }

  private isAlive(record: InternalManagedWindowRecord<TWindow>): boolean {
    return !record.window.isDestroyed() && !record.webContents.isDestroyed()
  }

  private toSnapshot(record: InternalManagedWindowRecord<TWindow>): ManagedWindowRecord<TWindow> {
    const {
      crashedFrameToken: _c,
      renderProcessGone: _r,
      unregistered: _u,
      detachListeners: _d,
      ...snapshot
    } = record
    return snapshot
  }

  private rotateFrameToken(
    record: InternalManagedWindowRecord<TWindow>,
    nextFrameToken: string | null
  ): void {
    const previousFrameToken = record.mainFrameToken
    record.mainFrameToken = nextFrameToken
    if (previousFrameToken === nextFrameToken) {
      return
    }
    const info: FrameTokenRotatedEvent = {
      windowId: record.windowId,
      slotKey: record.slotKey,
      webContentsId: record.webContentsId,
      previousFrameToken,
      nextFrameToken
    }
    for (const listener of Array.from(this.frameTokenRotatedListeners)) {
      listener(info)
    }
  }

  private evictConflicts(
    windowId: OrcaWindowId,
    role: WindowRole,
    slotKey: WindowSlotKey,
    browserWindowId: number,
    webContentsId: number
  ): InternalManagedWindowRecord<TWindow> | null {
    const conflicts = new Set<InternalManagedWindowRecord<TWindow>>()
    for (const candidate of [
      this.byWindowId.get(windowId),
      this.byBrowserWindowId.get(browserWindowId),
      this.byWebContentsId.get(webContentsId),
      role !== 'companion' ? this.bySlotKey.get(slotKey) : undefined,
      ...(role === 'primary'
        ? Array.from(this.byWebContentsId.values()).filter((r) => r.role === 'primary')
        : [])
    ]) {
      if (candidate) {
        conflicts.add(candidate)
      }
    }
    let previousSameWindow: InternalManagedWindowRecord<TWindow> | null = null
    for (const candidate of conflicts) {
      const sameLiveWindow =
        this.isAlive(candidate) &&
        candidate.browserWindowId === browserWindowId &&
        candidate.webContentsId === webContentsId
      if (sameLiveWindow) {
        previousSameWindow = candidate
      }
      this.unregisterRecord(candidate, !sameLiveWindow)
    }
    return previousSameWindow
  }

  private unregisterRecord(record: InternalManagedWindowRecord<TWindow>, emitGone = true): void {
    if (record.unregistered) {
      return
    }
    record.unregistered = true
    record.detachListeners()
    this.deleteIfCurrent(this.byWindowId, record.windowId, record)
    this.deleteIfCurrent(this.byBrowserWindowId, record.browserWindowId, record)
    this.deleteIfCurrent(this.byWebContentsId, record.webContentsId, record)
    this.deleteIfCurrent(this.bySlotKey, record.slotKey, record)
    if (!emitGone) {
      return
    }
    const info: WindowGoneEvent = {
      windowId: record.windowId,
      slotKey: record.slotKey,
      webContentsId: record.webContentsId,
      role: record.role
    }
    for (const listener of Array.from(this.windowGoneListeners)) {
      listener(info)
    }
  }

  private deleteIfCurrent<TKey>(
    map: Map<TKey, InternalManagedWindowRecord<TWindow>>,
    key: TKey,
    record: InternalManagedWindowRecord<TWindow>
  ): void {
    if (map.get(key) === record) {
      map.delete(key)
    }
  }
}

export function createManagedWindowRegistry<
  TWindow extends ManagedBrowserWindowLike = BrowserWindow
>(): ManagedWindowRegistry<TWindow> {
  return new ManagedWindowRegistry<TWindow>()
}

export const windowRegistry = createManagedWindowRegistry()
