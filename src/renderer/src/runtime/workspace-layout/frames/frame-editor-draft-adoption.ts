import type {
  ConfirmDraftAdoptionEntry,
  DraftAdoptionDisposition
} from '../../../../../shared/window-ownership/window-ownership-contracts'
import { warnEditorIntentUnconfirmed } from '@/store/slices/editor/tabs/editor-preview-protection'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import type { AppState } from '@/store/types'
import {
  effectiveFrameEditorHost,
  tabHostForEntity
} from '@/store/workspace-layout/frames/frame-editor-record-identity'
import type { WorkspaceLayoutCache } from '@/store/workspace-layout/workspace-layout-cache'
import {
  flushPureClientAdoptedDraftRemoval,
  flushPureClientAfterAdoption,
  readRegisteredPureClientOverlayState,
  seedPureClientAdoptedDrafts
} from '../server/pure-client-desktop-overlay-registry'
import {
  collectAdoptedFrameDrafts,
  isHydratableDraftFile,
  stateWithFileClearedForOverlay
} from './frame-editor-draft-adoption-collect'

const RETRY_BACKOFFS_MS = [150, 400, 900] as const
const MAX_CONFIRMED_TOKENS = 512

export type FrameEditorDraftAdopter = {
  readonly confirm: (
    state: AppState,
    cache: WorkspaceLayoutCache,
    builtKeys: readonly string[]
  ) => void
  readonly confirmMutation: (
    state: AppState,
    file: OpenFile,
    disposition: Exclude<DraftAdoptionDisposition, 'adopted'>
  ) => void
  readonly onSnapshot: () => void
  readonly cancelToken: (token: string) => void
  readonly reset: () => void
  readonly clear: () => void
}

const activeAdopters = new Set<FrameEditorDraftAdopter>()

export function activeFrameEditorDraftAdopterCount(): number {
  return activeAdopters.size
}

function isSupersededByNewerToken(state: AppState, entry: ConfirmDraftAdoptionEntry): boolean {
  const file = state.openFiles?.find(
    (candidate) =>
      candidate.worktreeId === entry.worktreeId &&
      candidate.filePath === entry.filePath &&
      (candidate.runtimeEnvironmentId ?? null) === entry.environmentId &&
      (candidate.mode === 'diff' ? 'diff' : 'edit') === entry.mode
  )
  const baseline = file ? state.frameEditorDraftsByFileId?.[file.id] : undefined
  const activeToken = baseline?.adoptedToken ?? baseline?.draft?.handoffToken
  return Boolean(activeToken && activeToken !== entry.token)
}

/** Content-free tokenized draft adoption confirmer with explicit receipt dedupe and bounded retries. */
export function createFrameEditorDraftAdopter(getState?: () => AppState): FrameEditorDraftAdopter {
  const confirmedTokens = new Set<string>()
  const inFlightTokens = new Set<string>()
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  let generation = 0

  const recordConfirmed = (token: string): void => {
    confirmedTokens.add(token)
    if (confirmedTokens.size > MAX_CONFIRMED_TOKENS) {
      const oldest = confirmedTokens.values().next().value
      if (oldest !== undefined) {
        confirmedTokens.delete(oldest)
      }
    }
  }

  const cancelToken = (token: string): void => {
    const timer = retryTimers.get(token)
    if (timer !== undefined) {
      clearTimeout(timer)
      retryTimers.delete(token)
    }
    inFlightTokens.delete(token)
  }

  const scheduleRetry = (entries: readonly ConfirmDraftAdoptionEntry[], attempt: number): void => {
    if (attempt >= RETRY_BACKOFFS_MS.length) {
      warnEditorIntentUnconfirmed()
      return
    }
    const delay = RETRY_BACKOFFS_MS[attempt]!
    for (const entry of entries) {
      if (confirmedTokens.has(entry.token) || retryTimers.has(entry.token)) {
        continue
      }
      inFlightTokens.add(entry.token)
      const timer = setTimeout(() => {
        retryTimers.delete(entry.token)
        inFlightTokens.delete(entry.token)
        dispatchBatch([entry], attempt + 1)
      }, delay)
      retryTimers.set(entry.token, timer)
    }
  }

  const dispatchBatch = (entries: readonly ConfirmDraftAdoptionEntry[], attempt = 0): void => {
    const confirmApi =
      typeof window !== 'undefined' ? window.api?.ownership?.confirmDraftAdoption : undefined
    if (!confirmApi) {
      return
    }
    const batch = entries.filter(
      (entry) => !confirmedTokens.has(entry.token) && !inFlightTokens.has(entry.token)
    )
    if (batch.length === 0) {
      return
    }
    for (const entry of batch) {
      inFlightTokens.add(entry.token)
    }
    const dispatchGeneration = generation
    const clearInFlight = (): void => {
      for (const entry of batch) {
        inFlightTokens.delete(entry.token)
      }
    }
    void Promise.resolve(confirmApi(batch)).then(
      (res) => {
        clearInFlight()
        if (dispatchGeneration !== generation) {
          return
        }
        if (res?.ok === true) {
          const confirmedSet = new Set(res.confirmedTokens)
          confirmedSet.forEach(recordConfirmed)
          const envsToFlush = new Set<string>()
          for (const entry of batch) {
            if (!entry.environmentId || !confirmedSet.has(entry.token)) {
              continue
            }
            const latest = getState?.() ?? readRegisteredPureClientOverlayState(entry.environmentId)
            if (latest && !isSupersededByNewerToken(latest, entry)) {
              envsToFlush.add(entry.environmentId)
            }
          }
          for (const envId of envsToFlush) {
            const readLatest = () => getState?.() ?? readRegisteredPureClientOverlayState(envId)
            const latest = readLatest()
            if (latest) {
              void flushPureClientAfterAdoption(envId, latest, readLatest)
            }
          }
        } else {
          scheduleRetry(batch, attempt)
        }
      },
      () => {
        clearInFlight()
        if (dispatchGeneration !== generation) {
          return
        }
        scheduleRetry(batch, attempt)
      }
    )
  }

  const adopter: FrameEditorDraftAdopter = {
    confirm: (state, cache, builtKeys) => {
      if (builtKeys.length === 0) {
        return
      }
      const { toConfirm, seedsByEnv } = collectAdoptedFrameDrafts(state, cache, builtKeys)
      for (const [envId, seeds] of seedsByEnv) {
        seedPureClientAdoptedDrafts(envId, seeds)
      }
      if (toConfirm.length > 0) {
        dispatchBatch(toConfirm)
      }
    },
    confirmMutation: (state, file, disposition) => {
      if (!isHydratableDraftFile(file)) {
        return
      }
      const mode: 'edit' | 'diff' = file.mode === 'diff' ? 'diff' : 'edit'
      if (file.runtimeEnvironmentId && disposition !== 'superseded-edit') {
        flushPureClientAdoptedDraftRemoval(
          file.runtimeEnvironmentId,
          stateWithFileClearedForOverlay(state, file.id)
        )
      }
      const baseline = state.frameEditorDraftsByFileId?.[file.id]
      const token = baseline?.adoptedToken ?? baseline?.draft?.handoffToken
      if (!token) {
        return
      }
      for (const peer of activeAdopters) {
        peer.cancelToken(token)
      }
      const tabHost = tabHostForEntity(state.unifiedTabsByWorktree ?? {}, file.worktreeId, file.id)
      dispatchBatch([
        {
          token,
          worktreeId: file.worktreeId,
          filePath: file.filePath,
          environmentId: file.runtimeEnvironmentId ?? null,
          executionHostId: effectiveFrameEditorHost(file, tabHost),
          mode,
          disposition
        }
      ])
    },
    onSnapshot: () => {
      confirmedTokens.clear()
    },
    cancelToken,
    reset: () => {
      generation += 1
      retryTimers.forEach(clearTimeout)
      retryTimers.clear()
      inFlightTokens.clear()
      confirmedTokens.clear()
    },
    clear: () => {
      generation += 1
      retryTimers.forEach(clearTimeout)
      retryTimers.clear()
      inFlightTokens.clear()
      confirmedTokens.clear()
      activeAdopters.delete(adopter)
    }
  }
  activeAdopters.add(adopter)
  return adopter
}

const defaultAdopter = createFrameEditorDraftAdopter()

export function confirmAdoptedFrameDrafts(
  state: AppState,
  cache: WorkspaceLayoutCache,
  builtKeys: readonly string[],
  adopter: FrameEditorDraftAdopter = defaultAdopter
): void {
  adopter.confirm(state, cache, builtKeys)
}

export function confirmAdoptedDraftMutation(
  state: AppState,
  file: OpenFile,
  disposition: Exclude<DraftAdoptionDisposition, 'adopted'>
): void {
  defaultAdopter.confirmMutation(state, file, disposition)
}

export function resetDefaultFrameEditorDraftAdopter(): void {
  defaultAdopter.clear()
  activeAdopters.add(defaultAdopter)
}
