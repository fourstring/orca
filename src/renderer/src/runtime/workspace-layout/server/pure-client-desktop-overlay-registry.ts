import type { AppState } from '@/store/types'
import type { AdoptedOverlayDraftSeed } from './pure-client-desktop-overlay-diff'

export type ActivePureClientOverlayHandle = {
  readonly flushAsync: (
    state: AppState,
    readLatestState?: () => AppState | undefined
  ) => Promise<boolean>
  readonly forgetDraftKeys: (tabKeys: readonly string[]) => void
  readonly seedAdoptedDrafts: (seeds: readonly AdoptedOverlayDraftSeed[]) => void
  readonly flushNow: (state: AppState) => void
  readonly getLatestState?: () => AppState
}

const activePureClientOverlays = new Map<string, ActivePureClientOverlayHandle>()

export function registerActivePureClientOverlay(
  environmentId: string,
  handle: ActivePureClientOverlayHandle | null
): void {
  if (handle) {
    activePureClientOverlays.set(environmentId, handle)
  } else {
    activePureClientOverlays.delete(environmentId)
  }
}

export async function flushPureClientDesktopOverlays(
  environmentIds: Iterable<string>,
  state: AppState
): Promise<boolean> {
  const handles: ActivePureClientOverlayHandle[] = []
  const seen = new Set<string>()
  for (const envId of environmentIds) {
    if (seen.has(envId)) {
      continue
    }
    seen.add(envId)
    const handle = activePureClientOverlays.get(envId)
    if (handle) {
      handles.push(handle)
    }
  }
  if (handles.length === 0) {
    return true
  }
  const results = await Promise.all(handles.map((handle) => handle.flushAsync(state)))
  return results.every(Boolean)
}

export function forgetPureClientDepartedDrafts(
  environmentId: string,
  tabKeys: readonly string[]
): void {
  if (tabKeys.length > 0) {
    activePureClientOverlays.get(environmentId)?.forgetDraftKeys(tabKeys)
  }
}

export function seedPureClientAdoptedDrafts(
  environmentId: string,
  seeds: readonly AdoptedOverlayDraftSeed[]
): void {
  if (seeds.length > 0) {
    activePureClientOverlays.get(environmentId)?.seedAdoptedDrafts(seeds)
  }
}

export function flushPureClientAdoptedDraftRemoval(environmentId: string, state: AppState): void {
  activePureClientOverlays.get(environmentId)?.flushNow(state)
}

export function flushPureClientAfterAdoption(
  environmentId: string,
  state: AppState,
  readLatestState?: () => AppState | undefined
): Promise<boolean> {
  const handle = activePureClientOverlays.get(environmentId)
  if (!handle) {
    return Promise.resolve(true)
  }
  return handle.flushAsync(state, readLatestState ?? handle.getLatestState)
}

export function readRegisteredPureClientOverlayState(environmentId: string): AppState | undefined {
  return activePureClientOverlays.get(environmentId)?.getLatestState?.()
}
