import type { RightSidebarExplorerView } from '../../../../../shared/ui-chrome/ui-chrome-types'
import { defaultFileSearchState } from '../editor/search/file-search-state'
import type { FileSearchWorktreeState } from '../editor/types/file-search-worktree-state'

// Why: never reset or reused, so a scan admitted before any seed can always tell it is stale,
// even after the seed is consumed or the workspace's search state is purged and recreated.
let lastFileSearchRevision = 0

type SearchStateSlice = {
  readonly activeWorktreeId: string | null
  readonly rightSidebarRouteRequestId: number
  readonly rightSidebarExplorerViewByWorktree: Record<string, RightSidebarExplorerView>
  readonly fileSearchStateByWorktree: Record<string, FileSearchWorktreeState>
}

export function buildShowRightSidebarFilesPatch(s: SearchStateSlice) {
  const id = s.activeWorktreeId
  const search = id ? s.fileSearchStateByWorktree[id] : undefined
  const revision = ++lastFileSearchRevision
  return {
    rightSidebarOpen: true,
    rightSidebarTab: 'explorer' as const,
    rightSidebarExplorerView: 'files' as const,
    rightSidebarRouteRequestId: s.rightSidebarRouteRequestId + 1,
    ...(id && {
      rightSidebarExplorerViewByWorktree: {
        ...s.rightSidebarExplorerViewByWorktree,
        [id]: 'files' as const
      }
    }),
    ...(id &&
      search && {
        fileSearchStateByWorktree: {
          ...s.fileSearchStateByWorktree,
          [id]: {
            ...search,
            active: false,
            query: '',
            results: null,
            resultOwner: null,
            error: null,
            loading: false,
            collapsedFiles: new Set<string>(),
            seedRequestId: undefined,
            seedKind: undefined,
            focusRequestId: undefined,
            searchRevision: revision,
            clearDraftRequestId: revision
          }
        }
      })
  }
}

export function buildShowRightSidebarSearchPatch(
  s: SearchStateSlice,
  payload?: {
    query?: string | null
    includePattern?: string | null
  }
) {
  const next = {
    rightSidebarOpen: true,
    rightSidebarTab: 'explorer' as const,
    rightSidebarExplorerView: 'files' as const,
    rightSidebarRouteRequestId: s.rightSidebarRouteRequestId + 1,
    ...(s.activeWorktreeId
      ? {
          rightSidebarExplorerViewByWorktree: {
            ...s.rightSidebarExplorerViewByWorktree,
            [s.activeWorktreeId]: 'files' as const
          }
        }
      : {})
  }
  if (!s.activeWorktreeId) {
    return next
  }

  const query = payload?.query?.trim() ? payload.query : null
  const includePattern = payload?.includePattern?.trim() ? payload.includePattern : null
  const current = s.fileSearchStateByWorktree[s.activeWorktreeId] || defaultFileSearchState()
  // Why: any folder glob seeds; the live draft, not the committed store query, decides the rerun.
  const shouldSeed = Boolean(query || includePattern)
  const shouldFocus = !shouldSeed
  const nextSearchState: FileSearchWorktreeState = {
    ...current,
    ...(query ? { query } : {}),
    ...(includePattern ? { includePattern } : {}),
    ...(shouldSeed
      ? {
          results: null,
          resultOwner: null,
          error: null,
          loading: false,
          searchRevision: ++lastFileSearchRevision,
          collapsedFiles: new Set<string>(),
          seedRequestId: (current.seedRequestId ?? 0) + 1,
          // A filters-only seed must not demote a still-pending query seed.
          seedKind:
            query || (current.seedRequestId !== undefined && current.seedKind === 'query')
              ? 'query'
              : 'filters',
          // Why: a query covers the tree from this commit, so the hidden tree never loads first;
          // a filters seed leaves `active` to the field, which owns whether a query is shown.
          ...(query ? { active: true } : {})
        }
      : {}),
    ...(shouldFocus ? { focusRequestId: (current.focusRequestId ?? 0) + 1 } : {})
  }

  return {
    ...next,
    fileSearchStateByWorktree: {
      ...s.fileSearchStateByWorktree,
      [s.activeWorktreeId]: nextSearchState
    }
  }
}
