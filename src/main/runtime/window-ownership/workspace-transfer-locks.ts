// Per-workspace transfer locks: a transfer holds its workspaces from quiesce to commit.

import type { WorkspaceIdentity } from '../../../shared/window-ownership/window-claims'

export class WorkspaceTransferLocks {
  private readonly releases = new Map<WorkspaceIdentity, number>()
  private readonly writes = new Map<WorkspaceIdentity, number>()
  private readonly waiters = new Map<WorkspaceIdentity, (() => void)[]>()
  private readonly writers = new Map<WorkspaceIdentity, ((available: boolean) => void)[]>()

  isLocked(ws: WorkspaceIdentity): boolean {
    return this.releases.has(ws) || this.writes.has(ws)
  }

  lock(workspaces: Iterable<WorkspaceIdentity>): void {
    for (const ws of workspaces) {
      this.releases.set(ws, (this.releases.get(ws) ?? 0) + 1)
      this.wakeWriters(ws, false)
    }
  }

  lockLayoutWrite(ws: WorkspaceIdentity, releasesSource: boolean): () => void {
    if (releasesSource) {
      this.lock([ws])
    } else {
      this.writes.set(ws, (this.writes.get(ws) ?? 0) + 1)
    }
    return () => this.drop(ws, releasesSource ? this.releases : this.writes)
  }

  waitForLayoutWrite(ws: WorkspaceIdentity): Promise<boolean> {
    if (this.releases.has(ws) || !this.writes.has(ws)) {
      return Promise.resolve(!this.releases.has(ws))
    }
    return new Promise((resolve) => {
      this.writers.set(ws, [...(this.writers.get(ws) ?? []), resolve])
    })
  }

  private wakeWriters(ws: WorkspaceIdentity, available: boolean): void {
    const writers = this.writers.get(ws)
    this.writers.delete(ws)
    writers?.forEach((resolve) => resolve(available))
  }

  whenUnlocked(ws: WorkspaceIdentity): Promise<void> {
    if (!this.isLocked(ws)) {
      return Promise.resolve()
    }
    return new Promise((resolve) => {
      this.waiters.set(ws, [...(this.waiters.get(ws) ?? []), resolve])
    })
  }

  unlock(workspaces: Iterable<WorkspaceIdentity>): void {
    for (const ws of workspaces) {
      this.drop(ws, this.releases)
    }
  }

  private drop(ws: WorkspaceIdentity, counts: Map<WorkspaceIdentity, number>): void {
    const next = (counts.get(ws) ?? 0) - 1
    if (next > 0) {
      counts.set(ws, next)
      return
    }
    counts.delete(ws)
    if (this.isLocked(ws)) {
      return
    }
    this.wakeWriters(ws, true)
    const waiting = this.waiters.get(ws)
    this.waiters.delete(ws)
    waiting?.forEach((resolve) => resolve())
  }
}
