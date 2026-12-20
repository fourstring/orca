import type { HostRoute } from '@/runtime/rpc/targets/runtime-client-target'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import type { OpenFilePathRekey } from '@/store/slices/editor/types/open-file-path-rekey'
import { areSameFilePaths } from './same-file-paths'

export type EditorNavigationLocation = {
  worktreeId: string
  filePath: string
  relativePath: string
  runtimeEnvironmentId: string | null
  /** 1-based line number. */
  line: number
  /** 1-based column number. */
  column: number
  mode?: 'edit' | 'diff'
  diffSide?: 'original' | 'modified'
  /** Preserves read-only external library origin across Back/Close/Forward history. */
  externalSource?: 'lsp-definition'
  /** Client route execution host (`route.at`) for external definitions so SSH/remote routes never collide. */
  executionHostId?: HostRoute['at']
  /** Pairing generation captured when an external remote LSP location was recorded. */
  runtimePairingRevision?: number
}

const MAX_HISTORY_ENTRIES = 60
const MAX_TRACKED_WORKTREES = 32
const COALESCE_LINE_DISTANCE = 8

type WorktreeHistoryState = {
  back: EditorNavigationLocation[]
  forward: EditorNavigationLocation[]
  current: EditorNavigationLocation | null
}

function isSameLocationTarget(a: EditorNavigationLocation, b: EditorNavigationLocation): boolean {
  return (
    areSameFilePaths(a.filePath, b.filePath) &&
    (a.mode ?? 'edit') === (b.mode ?? 'edit') &&
    (a.diffSide ?? 'modified') === (b.diffSide ?? 'modified') &&
    (a.externalSource ?? null) === (b.externalSource ?? null) &&
    (a.runtimeEnvironmentId ?? null) === (b.runtimeEnvironmentId ?? null) &&
    (a.executionHostId ?? null) === (b.executionHostId ?? null) &&
    (a.runtimePairingRevision ?? null) === (b.runtimePairingRevision ?? null)
  )
}

/** Per-worktree bounded cursor navigation history (Back / Forward) with line coalescing. */
export class EditorNavigationHistory {
  private readonly byWorktree = new Map<string, WorktreeHistoryState>()
  private navigatingDepth = 0

  private getState(worktreeId: string): WorktreeHistoryState {
    const existing = this.byWorktree.get(worktreeId)
    if (existing) {
      this.byWorktree.delete(worktreeId)
      this.byWorktree.set(worktreeId, existing)
      return existing
    }
    if (this.byWorktree.size >= MAX_TRACKED_WORKTREES) {
      const oldest = this.byWorktree.keys().next().value
      if (oldest !== undefined) {
        this.byWorktree.delete(oldest)
      }
    }
    const created: WorktreeHistoryState = { back: [], forward: [], current: null }
    this.byWorktree.set(worktreeId, created)
    return created
  }

  isRestoring(): boolean {
    return this.navigatingDepth > 0
  }

  /** Runs a programmatic history jump without re-recording it or clearing the forward stack. */
  runRestoring<T>(fn: () => T): T {
    this.navigatingDepth += 1
    try {
      return fn()
    } finally {
      this.navigatingDepth -= 1
    }
  }

  /** Records a cursor visit; nearby moves in the same file coalesce into the current slot. */
  record(location: EditorNavigationLocation, options: { forceNewEntry?: boolean } = {}): void {
    if (this.navigatingDepth > 0 || !location.worktreeId || !location.filePath) {
      return
    }
    const state = this.getState(location.worktreeId)
    const prev = state.current
    if (!prev) {
      state.current = { ...location }
      return
    }

    const sameTarget = isSameLocationTarget(prev, location)
    if (sameTarget && prev.line === location.line && prev.column === location.column) {
      return
    }

    if (
      !options.forceNewEntry &&
      sameTarget &&
      Math.abs(prev.line - location.line) <= COALESCE_LINE_DISTANCE
    ) {
      state.current = { ...location }
      return
    }

    state.back.push(prev)
    if (state.back.length > MAX_HISTORY_ENTRIES) {
      state.back.shift()
    }
    state.current = { ...location }
    state.forward = []
  }

  /** Steps backward in the worktree's history, returning the target location to reveal. */
  back(
    worktreeId: string,
    liveCurrent?: EditorNavigationLocation | null,
    canVisit?: (location: EditorNavigationLocation) => boolean
  ): EditorNavigationLocation | null {
    const state = this.byWorktree.get(worktreeId)
    if (!state) {
      return null
    }
    // If the user switched tabs manually without clicking inside the new editor, go back to `state.current` first.
    if (liveCurrent && state.current && !isSameLocationTarget(liveCurrent, state.current)) {
      if (!canVisit || canVisit(state.current)) {
        const target = state.current
        state.forward.push({ ...liveCurrent })
        if (state.forward.length > MAX_HISTORY_ENTRIES) {
          state.forward.shift()
        }
        state.current = { ...target }
        return { ...target }
      }
      state.current = { ...liveCurrent }
    }
    const from = liveCurrent ?? state.current
    while (state.back.length > 0) {
      const target = state.back.pop()!
      if (canVisit && !canVisit(target)) {
        continue
      }
      if (from) {
        state.forward.push({ ...from })
        if (state.forward.length > MAX_HISTORY_ENTRIES) {
          state.forward.shift()
        }
      }
      state.current = { ...target }
      return { ...target }
    }
    return null
  }

  /** Steps forward in the worktree's history, returning the target location to reveal. */
  forward(
    worktreeId: string,
    liveCurrent?: EditorNavigationLocation | null,
    canVisit?: (location: EditorNavigationLocation) => boolean
  ): EditorNavigationLocation | null {
    const state = this.byWorktree.get(worktreeId)
    if (!state || state.forward.length === 0) {
      return null
    }
    const from = liveCurrent ?? state.current
    while (state.forward.length > 0) {
      const target = state.forward.pop()!
      if (canVisit && !canVisit(target)) {
        continue
      }
      if (from) {
        state.back.push({ ...from })
        if (state.back.length > MAX_HISTORY_ENTRIES) {
          state.back.shift()
        }
      }
      state.current = { ...target }
      return { ...target }
    }
    return null
  }

  rekeyOpenFiles(byId: ReadonlyMap<string, OpenFile>, rekeys: readonly OpenFilePathRekey[]): void {
    for (const rekey of rekeys) {
      const file = byId.get(rekey.oldFileId)
      if (file?.mode !== 'edit') {
        continue
      }
      const history = this.byWorktree.get(file.worktreeId)
      if (!history) {
        continue
      }
      for (const entry of [history.current, ...history.back, ...history.forward]) {
        if (entry && entry.mode !== 'diff' && areSameFilePaths(entry.filePath, rekey.oldFilePath)) {
          entry.filePath = rekey.newFilePath
          entry.relativePath = rekey.newRelativePath
        }
      }
    }
  }

  canGoBack(worktreeId: string): boolean {
    return (this.byWorktree.get(worktreeId)?.back.length ?? 0) > 0
  }

  canGoForward(worktreeId: string): boolean {
    return (this.byWorktree.get(worktreeId)?.forward.length ?? 0) > 0
  }

  clear(worktreeId?: string): void {
    if (worktreeId) {
      this.byWorktree.delete(worktreeId)
    } else {
      this.byWorktree.clear()
    }
  }
}

export const editorNavigationHistory = new EditorNavigationHistory()
