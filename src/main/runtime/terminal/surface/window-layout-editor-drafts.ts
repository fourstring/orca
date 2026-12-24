// Per-file editor-draft diffing and write-sender tracking for desktop window layout subscriptions (H6).

import type { WorkspaceSessionPartitionId } from '../../../../shared/workspace-session/teammate-homes-session-partition'
import {
  getExecutionHostIdFromWorktreeHostIdentity,
  getWorktreeIdFromHostIdentity
} from '../../../../shared/worktree/host-qualified-identity'
import type { WorkspaceIdentity } from '../../../../shared/window-ownership/window-claims'
import { recordLayoutFallback } from '../../../../shared/workspace-layout/layout-fallback-counters'
import type { EditorDraft } from '../../../../shared/workspace-layout/persistence/workspace-layout-beside'
import type { PublishedWorkspaceLayout } from '../../../../shared/workspace-layout/published-layout/workspace-layout-published'
import type {
  LayoutRecordChanges,
  PublishedEditorDraftRecord,
  WorkspaceLayoutRecordChange
} from '../../../../shared/workspace-layout/published-layout/workspace-layout-records'
import type { WorkspaceLayoutStreamEvent } from '../../../../shared/workspace-layout/published-layout/workspace-layout-stream-frames'
import { takeClosedAdoptedDraftKeys } from './window-layout-share-frames'
import type { WorkspaceBrowserHydration } from './workspace-layout-stream-hydration'

let activeDraftWriteWindowKey: string | null = null

/** Run a synchronous store session write tagged with the originating desktop window so self-echo drafts can be suppressed. */
export function runWithDraftWriteWindow<T>(windowKey: string | null, fn: () => T): T {
  const previous = activeDraftWriteWindowKey
  activeDraftWriteWindowKey = windowKey
  try {
    return fn()
  } finally {
    activeDraftWriteWindowKey = previous
  }
}

export function currentDraftWriteWindowKey(): string | null {
  return activeDraftWriteWindowKey
}

/** Attach desktop-window-only editor drafts and browser hydration onto a full layout without mutating the shared base layout. */
export function attachEditorDrafts(
  layout: PublishedWorkspaceLayout,
  drafts: Record<string, EditorDraft> | undefined,
  browserHydration?: WorkspaceBrowserHydration
): PublishedWorkspaceLayout {
  const hasDrafts = Boolean(drafts && Object.keys(drafts).length > 0)
  const hasBrowser = Boolean(
    browserHydration?.browserTabStates || browserHydration?.browserPagesByWorkspace
  )
  if (!hasDrafts && !hasBrowser) {
    return layout
  }
  return {
    ...layout,
    ...(hasDrafts ? { editorDrafts: drafts } : {}),
    ...(browserHydration?.browserTabStates
      ? { browserTabStates: browserHydration.browserTabStates }
      : {}),
    ...(browserHydration?.browserPagesByWorkspace
      ? { browserPagesByWorkspace: browserHydration.browserPagesByWorkspace }
      : {})
  }
}

function sameDraft(a: EditorDraft | undefined, b: EditorDraft | undefined): boolean {
  if (a === b) {
    return true
  }
  if (!a || !b) {
    return false
  }
  return (
    a.dirtyDraftContent === b.dirtyDraftContent &&
    a.lastKnownDiskSignature === b.lastKnownDiskSignature &&
    a.handoffToken === b.handoffToken &&
    a.handoffHostId === b.handoffHostId
  )
}

/** Diff two per-file draft maps; returns only the files whose draft changed or cleared. */
export function diffEditorDraftMaps(
  before: Readonly<Record<string, EditorDraft>> | undefined,
  after: Readonly<Record<string, EditorDraft>> | undefined
): LayoutRecordChanges<PublishedEditorDraftRecord> | undefined {
  const prev = before ?? {}
  const next = after ?? {}
  const set: PublishedEditorDraftRecord[] = []
  for (const [key, draft] of Object.entries(next)) {
    if (!sameDraft(prev[key], draft)) {
      set.push({ key, ...draft })
    }
  }
  const removed: string[] = []
  for (const key of Object.keys(prev)) {
    if (!(key in next)) {
      removed.push(key)
    }
  }
  if (set.length === 0 && removed.length === 0) {
    return undefined
  }
  return {
    ...(set.length > 0 ? { set } : {}),
    ...(removed.length > 0 ? { removed } : {})
  }
}

/** Track which workspaces had session writes since the last flush and whether a single desktop window wrote them. */
export class DraftWriteWindowTracker {
  private dirtyKeys: Set<string> | 'all' | null = null
  private writerByKey = new Map<string, string | null>()
  private writerForAll: string | null | undefined = undefined

  noteWrite(workspaces: ReadonlySet<string> | undefined, writerWindowKey: string | null): void {
    if (!workspaces) {
      this.dirtyKeys = 'all'
      this.writerForAll =
        this.writerForAll === undefined || this.writerForAll === writerWindowKey
          ? writerWindowKey
          : null
      for (const [key, existing] of this.writerByKey) {
        if (existing !== writerWindowKey) {
          this.writerByKey.set(key, null)
        }
      }
      return
    }
    if (this.dirtyKeys !== 'all') {
      this.dirtyKeys ??= new Set()
      for (const key of workspaces) {
        this.dirtyKeys.add(key)
      }
    }
    for (const key of workspaces) {
      const existing = this.writerByKey.has(key) ? this.writerByKey.get(key) : this.writerForAll
      this.writerByKey.set(
        key,
        existing === undefined || existing === writerWindowKey ? writerWindowKey : null
      )
    }
  }

  take(): {
    readonly keys: ReadonlySet<string> | 'all' | null
    readonly writerOf: (key: string) => string | null
  } {
    const keys = this.dirtyKeys
    const writerByKey = this.writerByKey
    const writerForAll = this.writerForAll
    this.dirtyKeys = null
    this.writerByKey = new Map()
    this.writerForAll = undefined
    return {
      keys,
      writerOf: (key) =>
        writerByKey.has(key) ? (writerByKey.get(key) ?? null) : (writerForAll ?? null)
    }
  }

  clear(): void {
    this.dirtyKeys = null
    this.writerByKey.clear()
    this.writerForAll = undefined
  }
}

export type WorkspaceLayoutOwnerChangeEntry = {
  readonly key: string
  readonly layout: PublishedWorkspaceLayout | null
}

/** Resolve workspace identities for owner-change delivery, skipping copies whose home partition does not match. */
export function resolveOwnerChangeEntries(
  workspaces: readonly WorkspaceIdentity[],
  deps: {
    readonly homeHostId: (key: string) => WorkspaceSessionPartitionId | null
    readonly getShownLayout: (key: string) => PublishedWorkspaceLayout | undefined
  }
): WorkspaceLayoutOwnerChangeEntry[] {
  const entries: WorkspaceLayoutOwnerChangeEntry[] = []
  const seenKeys = new Set<string>()
  for (const identity of workspaces) {
    const hasSeparator = identity.includes('|')
    const key = hasSeparator ? getWorktreeIdFromHostIdentity(identity) : identity
    const hostId = hasSeparator ? getExecutionHostIdFromWorktreeHostIdentity(identity) : undefined
    if (seenKeys.has(key)) {
      continue
    }
    if (hostId !== undefined) {
      let home: WorkspaceSessionPartitionId | null = null
      try {
        home = deps.homeHostId(key)
      } catch {
        home = null
      }
      if (home !== null && home !== hostId) {
        continue
      }
    }
    seenKeys.add(key)
    entries.push({ key, layout: deps.getShownLayout(key) ?? null })
  }
  return entries
}

/** Per-desktop-window draft state: attaches drafts on full layouts and emits per-file diffs on non-self writes (H6). */
export function createWindowDraftSync(params: {
  readonly windowKey: string
  readonly epoch: string
  readonly drawn: ReadonlySet<string>
  readonly wanted: (key: string) => boolean
  readonly shows: (key: string) => boolean
  readonly getWorkspaceEditorDrafts?: (
    key: string,
    windowKey?: string
  ) => Record<string, EditorDraft> | undefined
  readonly getWorkspaceBrowserHydration?: (key: string) => WorkspaceBrowserHydration | undefined
  /** Narrows a workspace's drafts and browser state to the part this window draws. */
  readonly visible: {
    readonly drafts: (
      key: string,
      drafts: Record<string, EditorDraft> | undefined
    ) => Record<string, EditorDraft> | undefined
    readonly browserHydration: (
      key: string,
      hydration: WorkspaceBrowserHydration | undefined
    ) => WorkspaceBrowserHydration | undefined
  }
  readonly nextSeq: () => number
  readonly onEvent: (event: WorkspaceLayoutStreamEvent) => void
}) {
  const lastSentByKey = new Map<string, Record<string, EditorDraft> | undefined>()
  /** Adopted handoff draft keys still resident in the window cache until their last visible tab closes. */
  const adoptedInCacheByKey = new Map<string, Set<string>>()
  const draftsOf = (key: string) =>
    params.visible.drafts(key, params.getWorkspaceEditorDrafts?.(key, params.windowKey))
  return {
    attach(key: string, layout: PublishedWorkspaceLayout): PublishedWorkspaceLayout {
      const drafts = draftsOf(key)
      lastSentByKey.set(key, drafts)
      adoptedInCacheByKey.delete(key)
      return attachEditorDrafts(
        layout,
        drafts,
        params.visible.browserHydration(key, params.getWorkspaceBrowserHydration?.(key))
      )
    },
    forget(key: string): void {
      lastSentByKey.delete(key)
      adoptedInCacheByKey.delete(key)
    },
    /** Move adopted non-persistent handoff keys off the baseline while tracking them until their last tab closes. */
    forgetAdoptedKeys(key: string, draftKeys: readonly string[]): void {
      const prev = lastSentByKey.get(key)
      if (!prev || draftKeys.length === 0) {
        return
      }
      const current = draftsOf(key)
      let next: Record<string, EditorDraft> | null = null
      for (const draftKey of draftKeys) {
        if (draftKey in prev && (!current || !(draftKey in current))) {
          next ??= { ...prev }
          delete next[draftKey]
          const adopted = adoptedInCacheByKey.get(key) ?? new Set<string>()
          adopted.add(draftKey)
          adoptedInCacheByKey.set(key, adopted)
        }
      }
      if (next) {
        lastSentByKey.set(key, Object.keys(next).length > 0 ? next : undefined)
      }
    },
    /** The window's part changed: the drafts it gains or loses. */
    refilter(key: string): LayoutRecordChanges<PublishedEditorDraftRecord> | undefined {
      const next = draftsOf(key)
      const diff = diffEditorDraftMaps(lastSentByKey.get(key), next)
      lastSentByKey.set(key, next)
      const adopted = adoptedInCacheByKey.get(key)
      const extraRemoved = takeClosedAdoptedDraftKeys(adopted, next, (probe) =>
        params.visible.drafts(key, probe)
      )
      if (adopted && adopted.size === 0) {
        adoptedInCacheByKey.delete(key)
      }
      if (extraRemoved.length === 0) {
        return diff
      }
      return {
        ...(diff?.set ? { set: diff.set } : {}),
        removed: [...new Set([...(diff?.removed ?? []), ...extraRemoved])]
      }
    },
    sync(keys: ReadonlySet<string> | 'all', writerOf: (key: string) => string | null): void {
      if (keys === 'all' && params.drawn.size > 0) {
        recordLayoutFallback('window_drafts.full_drawn_scan')
      }
      const candidates = keys === 'all' ? params.drawn : keys
      const changes: WorkspaceLayoutRecordChange[] = []
      for (const key of candidates) {
        if (!params.drawn.has(key) || !params.wanted(key) || !params.shows(key)) {
          continue
        }
        const nextDrafts = draftsOf(key)
        const diff = diffEditorDraftMaps(lastSentByKey.get(key), nextDrafts)
        if (!diff) {
          continue
        }
        lastSentByKey.set(key, nextDrafts)
        // Suppress self-echo when this desktop window itself wrote the draft (H5/H6).
        if (writerOf(key) === params.windowKey) {
          continue
        }
        changes.push({ key, change: 'records', editorDrafts: diff })
      }
      if (changes.length > 0) {
        params.onEvent({
          type: 'records',
          epoch: params.epoch,
          seq: params.nextSeq(),
          workspaces: changes
        })
      }
    }
  }
}
