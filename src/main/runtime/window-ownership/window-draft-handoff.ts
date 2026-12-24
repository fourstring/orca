// Desktop-side coordinator for lossless cross-window editor draft handoff (pure-client, local, legacyMirror).

import type { WorkspaceIdentity } from '../../../shared/window-ownership/window-claims'
import type { WorkspaceOwnerChange } from '../../../shared/window-ownership/window-owner-resolution'
import type {
  AcceptReleaseDraftsRequest,
  AcceptReleaseDraftsResult,
  ConfirmDraftAdoptionEntry,
  ConfirmDraftAdoptionResult,
  OwnershipReleaseSettledNotice,
  ReleaseHoldQueryResult
} from '../../../shared/window-ownership/window-ownership-contracts'
import type { WindowOwnershipPorts } from './window-ownership-ports'
import type { WindowOwnershipState } from './window-ownership-state'
import {
  validateReleaseDraftEntries,
  type ActiveDraftHandoff,
  type PlannedDraftCommit,
  type PlannedTransferAction,
  type StagedDraftRelease
} from './window-draft-handoff-resolve'
import {
  applyPlannedDraftTransfersToMap,
  planCommitDraftTransfers
} from './window-draft-handoff-plan'
import {
  clearEnvironmentHandoffsAndUncertain,
  hasPendingHandoffInMap,
  hasUncertainDraftForKey,
  populateAcceptedReleasePreCommitFacts,
  readActiveLocalHandoffs,
  readActiveRemoteHandoffs,
  reconcileUncertainRemoteDrafts,
  retainUncertainRelease,
  settleCommittedRelease,
  type AuthoritativeRemoteLayoutSource,
  type UncertainDraftEntry
} from './window-draft-handoff-uncertain'
import { confirmWindowDraftAdoption } from './window-draft-handoff-validate'

export type {
  AuthoritativeRemoteLayoutSource,
  PlannedDraftCommit,
  PlannedTransferAction,
  UncertainDraftEntry
}

const MAX_CONFIRMED_TOKENS = 512
const MAX_SETTLED_RELEASES = 256

function addBounded(set: Set<string>, value: string, max: number): void {
  set.delete(value)
  set.add(value)
  if (set.size > max) {
    const oldest = set.values().next().value
    if (oldest !== undefined) {
      set.delete(oldest)
    }
  }
}

/** Tracks release acceptance, atomic commit handoff, and target adoption confirmation without reverse waits. */
export class WindowDraftHandoffCoordinator {
  private readonly releases = new Map<string, StagedDraftRelease>()
  private readonly handoffs = new Map<string, Map<string, ActiveDraftHandoff>>()
  private readonly uncertain = new Map<string, UncertainDraftEntry>()
  private readonly verificationDrafts = new Map<string, UncertainDraftEntry>()
  private readonly recentlyConfirmedTokens = new Set<string>()
  private readonly settledReleases = new Map<string, ReleaseHoldQueryResult>()
  private readonly invalidatedReleases = new Set<string>()

  beginRelease(
    transferId: string,
    sourceWindowKey: string,
    workspaces: readonly WorkspaceIdentity[],
    tabIds?: readonly string[]
  ): void {
    this.releases.set(transferId, {
      transferId,
      sourceWindowKey,
      workspaces: new Set(workspaces),
      tabIds: tabIds ? new Set(tabIds) : null,
      staged: new Map(),
      movedTabIds: new Set(),
      preCommitTabGroups: new Map(),
      preCommitRemoteByEnv: new Map(),
      settled: false
    })
  }

  abortRelease(
    transferId: string,
    outcome: 'aborted' | 'unconfirmed' = 'aborted'
  ): OwnershipReleaseSettledNotice {
    const release = this.releases.get(transferId)
    if (release) {
      release.settled = true
      this.releases.delete(transferId)
    }
    if (outcome === 'unconfirmed') {
      addBounded(this.invalidatedReleases, transferId, MAX_SETTLED_RELEASES)
    }
    this.recordSettledRelease(transferId, { status: outcome })
    return { transferId, outcome }
  }

  markReleaseUnconfirmed(
    transferId: string,
    state: WindowOwnershipState,
    ports: WindowOwnershipPorts,
    options?: { readonly refreshLiveSnapshot?: boolean }
  ): OwnershipReleaseSettledNotice {
    const release = this.releases.get(transferId)
    const envsToRefresh = new Set<string>()
    if (release && !release.settled) {
      for (const envId of retainUncertainRelease({
        release,
        handoffs: this.handoffs,
        uncertain: this.uncertain,
        state,
        ports
      })) {
        envsToRefresh.add(envId)
      }
      release.settled = true
      this.releases.delete(transferId)
    }
    addBounded(this.invalidatedReleases, transferId, MAX_SETTLED_RELEASES)
    this.recordSettledRelease(transferId, { status: 'unconfirmed' })
    if (options?.refreshLiveSnapshot) {
      for (const entry of this.uncertain.values()) {
        if (!entry.heldForVerification && entry.transferId === transferId && entry.environmentId) {
          envsToRefresh.add(entry.environmentId)
        }
      }
      for (const envId of envsToRefresh) {
        ports.layout.editorDrafts?.refreshRemoteAuthoritativeSnapshot?.(
          envId,
          'reconcile uncertain draft transfer'
        )
      }
    }
    return { transferId, outcome: 'unconfirmed' }
  }

  finishRelease(
    transferId: string,
    movedTabIds?: readonly string[]
  ): OwnershipReleaseSettledNotice {
    const { notice, query } = settleCommittedRelease(this.releases, transferId, movedTabIds)
    this.recordSettledRelease(transferId, query)
    return notice
  }

  queryOrCancelRelease(
    windowKey: string,
    transferId: string,
    cancelIfStuck = false,
    state?: WindowOwnershipState,
    ports?: WindowOwnershipPorts
  ): ReleaseHoldQueryResult {
    const release = this.releases.get(transferId)
    if (release) {
      if (release.sourceWindowKey !== windowKey) {
        return { status: 'aborted' }
      }
      if (cancelIfStuck) {
        if (state && ports) {
          this.markReleaseUnconfirmed(transferId, state, ports)
        } else {
          this.abortRelease(transferId, 'unconfirmed')
        }
        return { status: 'unconfirmed' }
      }
      return { status: 'in-progress' }
    }
    return this.settledReleases.get(transferId) ?? { status: 'aborted' }
  }

  acceptReleaseDrafts(
    windowKey: string,
    request: AcceptReleaseDraftsRequest,
    state: WindowOwnershipState,
    ports: WindowOwnershipPorts
  ): AcceptReleaseDraftsResult {
    const release = this.releases.get(request.transferId)
    if (!release || release.settled || release.sourceWindowKey !== windowKey) {
      return { ok: false, reason: 'release_not_active' }
    }
    const validated = validateReleaseDraftEntries(windowKey, release, request.entries, state, ports)
    if (!validated.ok) {
      return validated
    }
    populateAcceptedReleasePreCommitFacts(release, validated.staged, state, ports)
    return { ok: true }
  }

  planCommitTransfers(params: {
    readonly transferIds?: readonly string[]
    readonly state: WindowOwnershipState
    readonly ports: WindowOwnershipPorts
    readonly applicableChanges: readonly WorkspaceOwnerChange[]
    readonly changedWorkspaces: ReadonlySet<WorkspaceIdentity>
  }): PlannedDraftCommit {
    return planCommitDraftTransfers({
      releases: this.releases,
      handoffs: this.handoffs,
      invalidatedReleases: this.invalidatedReleases,
      ...params
    })
  }

  applyPlannedTransfers = (
    actions: readonly PlannedTransferAction[],
    ports: WindowOwnershipPorts
  ): void => applyPlannedDraftTransfersToMap(this.handoffs, actions, ports)

  confirmDraftAdoption = (
    windowKey: string,
    entries: readonly ConfirmDraftAdoptionEntry[],
    ports: WindowOwnershipPorts
  ): ConfirmDraftAdoptionResult =>
    confirmWindowDraftAdoption({
      handoffs: this.handoffs,
      recentlyConfirmedTokens: this.recentlyConfirmedTokens,
      recordConfirmedToken: (token) =>
        addBounded(this.recentlyConfirmedTokens, token, MAX_CONFIRMED_TOKENS),
      windowKey,
      entries,
      ports
    })

  readActiveRemoteDraftsForWindow = (envId: string, windowKey: string, worktreeId: string) =>
    readActiveRemoteHandoffs(this.handoffs, envId, windowKey, worktreeId)

  readActiveLocalDraftsForWindow = (windowKey: string, worktreeId: string) =>
    readActiveLocalHandoffs(this.handoffs, windowKey, worktreeId)

  hasPendingHandoffForWindow = (
    envId: string,
    windowKey: string,
    worktreeId: string,
    filePath: string,
    mode: 'edit' | 'diff' = 'edit'
  ): boolean =>
    hasPendingHandoffInMap(this.handoffs, envId, windowKey, worktreeId, filePath, mode, false)

  hasHandoffForOtherWindow = (
    envId: string,
    windowKey: string,
    worktreeId: string,
    filePath: string,
    mode: 'edit' | 'diff' = 'edit'
  ): boolean =>
    hasPendingHandoffInMap(this.handoffs, envId, windowKey, worktreeId, filePath, mode, true)

  hasUncertainDraft = (
    envId: string,
    worktreeId: string,
    filePath: string,
    mode: 'edit' | 'diff' = 'edit'
  ): boolean => hasUncertainDraftForKey(this.uncertain, envId, worktreeId, filePath, mode)

  listUncertainDrafts = (): readonly UncertainDraftEntry[] => [
    ...this.uncertain.values(),
    ...this.verificationDrafts.values()
  ]

  listVerificationDrafts = (): readonly UncertainDraftEntry[] => [
    ...this.verificationDrafts.values()
  ]

  dismissVerificationDraft = (transferId: string, resourceKey: string): boolean =>
    this.verificationDrafts.delete(`${transferId}\0${resourceKey}`)

  reconcileUncertainRemoteDrafts(params: {
    readonly envId: string
    readonly statusIdentity: string | null
    readonly touchedWorkspaces: ReadonlySet<string> | 'all'
    readonly authoritativeForUnmoved: boolean
    readonly cache: AuthoritativeRemoteLayoutSource
    readonly state: WindowOwnershipState
    readonly ports: WindowOwnershipPorts
  }): WorkspaceIdentity[] {
    return reconcileUncertainRemoteDrafts({
      ...params,
      uncertain: this.uncertain,
      verificationDrafts: this.verificationDrafts,
      handoffs: this.handoffs
    })
  }

  clearWindow(windowKey: string): void {
    for (const [transferId, release] of this.releases) {
      if (release.sourceWindowKey === windowKey) {
        release.settled = true
        this.releases.delete(transferId)
        this.recordSettledRelease(transferId, { status: 'aborted' })
      }
    }
    for (const [resourceKey, byTarget] of this.handoffs) {
      if (byTarget.delete(windowKey) && byTarget.size === 0) {
        this.handoffs.delete(resourceKey)
      }
    }
  }

  clearEnvironment = (envId: string, options?: { readonly dropUncertain?: boolean }): void =>
    clearEnvironmentHandoffsAndUncertain(
      this.handoffs,
      this.uncertain,
      this.verificationDrafts,
      envId,
      options?.dropUncertain === true
    )

  private recordSettledRelease(transferId: string, result: ReleaseHoldQueryResult): void {
    this.settledReleases.delete(transferId)
    this.settledReleases.set(transferId, result)
    if (this.settledReleases.size > MAX_SETTLED_RELEASES) {
      const oldest = this.settledReleases.keys().next().value
      if (oldest !== undefined) {
        this.settledReleases.delete(oldest)
      }
    }
  }
}
