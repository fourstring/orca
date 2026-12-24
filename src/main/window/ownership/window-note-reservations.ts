import { randomUUID } from 'node:crypto'
import type { DiffCommentDeliverySnapshot } from '../../../shared/file-review/diff-comment-mutation'
import {
  hasUniqueNoteSnapshotIds,
  resolveVerifiedNoteOwnerKey,
  type NoteReservationDisplay,
  type NoteReservationMutationResult,
  type NoteReservationQueryResult,
  type NoteReservationStage,
  type NoteReservationState
} from '../../../shared/window-ownership/window-note-reservation'
import type { WindowReceipt, WindowRefusal } from '../../../shared/window-ownership/window-request'
import {
  buildNoteReservationQueryResult,
  cloneNoteSnapshot,
  inspectNoteBatch,
  resolvePendingCleanupMatches,
  resolveUnconfirmedReleaseMatches,
  type BatchInspection,
  type BatchNoteArgs,
  type ReleaseUnconfirmedNotesArgs
} from './window-note-reservation-snapshot'

const DEFAULT_MAX_RESERVED_NOTES = 1024
const DEFAULT_MAX_RESERVATION_BATCHES = 128
const DEFAULT_MAX_CLEANED_DIGESTS = 4096

export type WindowNoteReservationTableOptions = {
  readonly maxReservedNotes?: number
  readonly maxBatches?: number
  readonly maxCleanedDigests?: number
}

export type NoteReservationChangeEvent = {
  readonly display: NoteReservationDisplay
  readonly revision: number
}

type ReservedNoteEntry = {
  readonly batchId: string
  readonly ownerKey: string
  readonly snapshot: DiffCommentDeliverySnapshot
  readonly digest: string
  state: NoteReservationState
  stage: NoteReservationStage
  releaseId?: string
}

type ReservedBatch = {
  readonly batchId: string
  readonly ownerKey: string
  display: NoteReservationDisplay
  settled: boolean
  readonly entries: ReservedNoteEntry[]
}

export type ReserveNotesOutcome =
  | { readonly ok: true; readonly batchId: string; readonly revision: number }
  | { readonly ok: false; readonly refusal: WindowRefusal }

export class WindowNoteReservationTable {
  private readonly maxReservedNotes: number
  private readonly maxBatches: number
  private readonly maxCleanedDigests: number
  private readonly byOwner = new Map<string, Map<string, ReservedNoteEntry[]>>()
  private readonly batches = new Map<string, ReservedBatch>()
  private readonly cleanedDigests = new Set<string>()
  private readonly listeners = new Set<(event: NoteReservationChangeEvent) => void>()
  private activeNoteCount = 0
  private revision = 0

  constructor(options: WindowNoteReservationTableOptions = {}) {
    this.maxReservedNotes = options.maxReservedNotes ?? DEFAULT_MAX_RESERVED_NOTES
    this.maxBatches = options.maxBatches ?? DEFAULT_MAX_RESERVATION_BATCHES
    this.maxCleanedDigests = options.maxCleanedDigests ?? DEFAULT_MAX_CLEANED_DIGESTS
  }

  getRevision(): number {
    return this.revision
  }

  onChanged(listener: (event: NoteReservationChangeEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  clear(): void {
    this.byOwner.clear()
    this.batches.clear()
    this.cleanedDigests.clear()
    this.listeners.clear()
    this.activeNoteCount = 0
  }

  peekConflict(args: BatchNoteArgs): WindowRefusal | null {
    const checked = this.inspectBatch(args)
    return checked.ok ? null : checked.refusal
  }

  reserve(args: BatchNoteArgs): ReserveNotesOutcome {
    const checked = this.inspectBatch(args)
    if (!checked.ok) {
      return checked
    }
    const { canonicalOwnerKey, digests } = checked
    const batchId = randomUUID()
    let buckets = this.byOwner.get(canonicalOwnerKey)
    if (!buckets) {
      buckets = new Map()
      this.byOwner.set(canonicalOwnerKey, buckets)
    }
    const entries: ReservedNoteEntry[] = args.notes.map((note, index) => {
      const entry: ReservedNoteEntry = {
        batchId,
        ownerKey: canonicalOwnerKey,
        snapshot: cloneNoteSnapshot(note),
        digest: digests[index]!,
        state: 'in_flight',
        stage: 'dispatched'
      }
      const bucket = buckets.get(note.id)
      if (bucket) {
        bucket.push(entry)
      } else {
        buckets.set(note.id, [entry])
      }
      return entry
    })
    this.activeNoteCount += entries.length
    this.batches.set(batchId, {
      batchId,
      ownerKey: canonicalOwnerKey,
      display: args.display,
      settled: false,
      entries
    })
    return { ok: true, batchId, revision: this.bump(args.display) }
  }

  settle(batchId: string, receipt: WindowReceipt): number {
    const batch = this.batches.get(batchId)
    if (!batch || batch.settled) {
      return this.revision
    }
    batch.settled = true
    if (receipt.status === 'notExecuted') {
      for (const entry of batch.entries.slice()) {
        this.removeEntry(entry)
      }
      this.batches.delete(batchId)
      return this.bump(batch.display)
    }
    if (
      receipt.status === 'completed' &&
      (receipt.stage === 'recorded' || receipt.stage === 'submitted')
    ) {
      for (const entry of batch.entries) {
        entry.state = 'pending_cleanup'
        entry.stage = receipt.stage
      }
      return this.bump(batch.display)
    }
    const unknownStage: NoteReservationStage =
      receipt.status === 'unknown' && receipt.stage !== 'expired' ? receipt.stage : 'dispatched'
    for (const entry of batch.entries) {
      entry.state = 'unconfirmed'
      entry.stage = unknownStage
      entry.releaseId = randomUUID()
    }
    return this.bump(batch.display)
  }

  query(args: {
    readonly ownerKey: string
    readonly display: NoteReservationDisplay
    readonly notes?: readonly DiffCommentDeliverySnapshot[]
    readonly includePendingCleanupSnapshots?: boolean
  }): NoteReservationQueryResult {
    const canonicalOwnerKey = resolveVerifiedNoteOwnerKey(args.ownerKey, args.display)
    if (!canonicalOwnerKey) {
      return { ok: false, reason: 'owner_mismatch' }
    }
    if (args.notes && !hasUniqueNoteSnapshotIds(args.notes)) {
      return { ok: false, reason: 'invalid_request' }
    }
    return buildNoteReservationQueryResult({
      revision: this.revision,
      buckets: this.byOwner.get(canonicalOwnerKey),
      callerNotes: args.notes,
      includePendingCleanupSnapshots: args.includePendingCleanupSnapshots
    })
  }

  releaseUnconfirmed(args: ReleaseUnconfirmedNotesArgs): NoteReservationMutationResult {
    const checked = resolveUnconfirmedReleaseMatches(args, this.byOwner)
    if (!checked.ok) {
      return { ok: false, reason: checked.reason }
    }
    for (const entry of checked.matched) {
      this.removeEntry(entry)
    }
    return { ok: true, revision: this.bump(args.display) }
  }

  confirmCleaned(args: BatchNoteArgs): NoteReservationMutationResult {
    const checked = resolvePendingCleanupMatches(args, this.byOwner)
    if (!checked.ok) {
      return { ok: false, reason: checked.reason }
    }
    for (const entry of checked.matched) {
      this.removeEntry(entry)
      this.rememberCleanedDigest(entry.digest)
    }
    return { ok: true, revision: this.bump(args.display) }
  }

  private inspectBatch(args: BatchNoteArgs): BatchInspection {
    return inspectNoteBatch({
      batch: args,
      byOwner: this.byOwner,
      cleanedDigests: this.cleanedDigests,
      activeNoteCount: this.activeNoteCount,
      batchCount: this.batches.size,
      maxReservedNotes: this.maxReservedNotes,
      maxBatches: this.maxBatches
    })
  }

  private rememberCleanedDigest(digest: string): void {
    if (this.maxCleanedDigests <= 0) {
      return
    }
    if (this.cleanedDigests.has(digest)) {
      this.cleanedDigests.delete(digest)
    } else if (this.cleanedDigests.size >= this.maxCleanedDigests) {
      const oldest = this.cleanedDigests.values().next().value
      if (oldest !== undefined) {
        this.cleanedDigests.delete(oldest)
      }
    }
    this.cleanedDigests.add(digest)
  }

  private removeEntry(entry: ReservedNoteEntry): void {
    const buckets = this.byOwner.get(entry.ownerKey)
    const bucket = buckets?.get(entry.snapshot.id)
    if (bucket) {
      const index = bucket.indexOf(entry)
      if (index !== -1) {
        bucket.splice(index, 1)
        this.activeNoteCount = Math.max(0, this.activeNoteCount - 1)
      }
      if (bucket.length === 0) {
        buckets?.delete(entry.snapshot.id)
      }
    }
    if (buckets && buckets.size === 0) {
      this.byOwner.delete(entry.ownerKey)
    }
    const batch = this.batches.get(entry.batchId)
    if (batch) {
      const batchIdx = batch.entries.indexOf(entry)
      if (batchIdx !== -1) {
        batch.entries.splice(batchIdx, 1)
      }
      if (batch.entries.length === 0) {
        this.batches.delete(entry.batchId)
      }
    }
  }

  private bump(display: NoteReservationDisplay): number {
    this.revision += 1
    const event: NoteReservationChangeEvent = { display, revision: this.revision }
    for (const listener of this.listeners) {
      listener(event)
    }
    return this.revision
  }
}
