// Durable delivery-stage classification distinguishing pre-delivery start_unknown from delivered-but-unconfirmed starts.

import { parseOrcaSessionAddress } from '../../../../../shared/agent-session/identity/orca-session-address'
import { isStructuredWorkerHandle } from '../../../../../shared/orchestration/workers/structured-worker-handle'
import type { OrchestrationDb } from '../../db/orchestration-db'
import type { DispatchContextRow, WorkerDispatchRow } from '../../db/orchestration-records'
import { WORKER_AGENT_STARTING_STAGE } from '../../db/worker-dispatch/worker-awaiting-agent-stage'
import { OrchestrationError } from '../../orchestration-error'
import { resolveStructuredWorkerIdentityForSession } from '../../terminal-authority/structured-sessions/structured-worker-authority'
import { SUBMIT_WITHHELD_STAGE } from './unconfirmed-start-evidence'

/** Durable stage persisted when a structured worker's tab publication stays unconfirmed before brief delivery. */
export const WORKER_TAB_PUBLISH_UNKNOWN_STAGE = 'terminal_create' as const

/** Stages from which the worker may hold the brief: delivery began, or its turn went unseen. */
export const BRIEF_HANDED_OVER_STAGES: ReadonlySet<string> = new Set([
  'dispatch_input',
  'turn_observation',
  'turn_start_unobserved',
  SUBMIT_WITHHELD_STAGE,
  // Reported only from the restart pass: a live slow start sends no alert.
  WORKER_AGENT_STARTING_STAGE
])

type DeliveryWorkerFacts = Pick<WorkerDispatchRow, 'stage' | 'effects'> &
  Partial<Pick<WorkerDispatchRow, 'agent_terminal_handle'>>

type DeliveryDispatchFacts = Pick<DispatchContextRow, 'brief_fetched_at'> &
  Partial<Pick<DispatchContextRow, 'assignee_handle' | 'assignee_orca_session_id'>>

type UnknownStartWorkerFacts = DeliveryWorkerFacts & Pick<WorkerDispatchRow, 'state'>
type UnknownStartDispatchFacts = DeliveryDispatchFacts & Pick<DispatchContextRow, 'status'>

function hasDispatchInputEffect(effectsJson: string | null | undefined): boolean {
  if (!effectsJson) {
    return false
  }
  try {
    const parsed: unknown = JSON.parse(effectsJson)
    return (
      Array.isArray(parsed) &&
      parsed.some(
        (entry) =>
          typeof entry === 'object' &&
          entry !== null &&
          'kind' in entry &&
          entry.kind === 'dispatch_input'
      )
    )
  } catch {
    return false
  }
}

export function isStructuredWorkerDispatch(
  worker: Partial<Pick<WorkerDispatchRow, 'agent_terminal_handle'>> | undefined,
  dispatch:
    | Partial<Pick<DispatchContextRow, 'assignee_handle' | 'assignee_orca_session_id'>>
    | undefined
): boolean {
  return Boolean(
    dispatch?.assignee_orca_session_id ||
    (dispatch?.assignee_handle && isStructuredWorkerHandle(dispatch.assignee_handle)) ||
    (worker?.agent_terminal_handle && isStructuredWorkerHandle(worker.agent_terminal_handle))
  )
}

/** Whether durable Dispatch/worker records show this start entered brief delivery (or came from a legacy authority_attached writer). */
export function workerStartEnteredDelivery(
  worker: DeliveryWorkerFacts | undefined,
  dispatch: DeliveryDispatchFacts | undefined
): boolean {
  if (!worker) {
    return false
  }
  if (
    BRIEF_HANDED_OVER_STAGES.has(worker.stage) ||
    worker.stage === 'input_accepted' ||
    // Legacy binaries could deliver a brief while still at authority_attached; tab-publish-unknown explicitly stamps terminal_create.
    worker.stage === 'authority_attached' ||
    hasDispatchInputEffect(worker.effects)
  ) {
    return true
  }
  // Structured workers never receive briefs via `orchestration.brief`, and pre-delivery terminal_create
  // starts never entered input delivery: brief_fetched_at alone is not delivery proof.
  if (
    worker.stage === WORKER_TAB_PUBLISH_UNKNOWN_STAGE ||
    worker.stage === 'terminal_creating' ||
    isStructuredWorkerDispatch(worker, dispatch)
  ) {
    return false
  }
  return Boolean(dispatch?.brief_fetched_at)
}

/** True only when a start settled as start_unknown BEFORE brief delivery (e.g. tab publication unknown at terminal_create). */
export function isUndeliveredUnknownWorkerStart(
  worker: UnknownStartWorkerFacts | undefined,
  dispatch: UnknownStartDispatchFacts | undefined
): boolean {
  return Boolean(
    worker &&
    dispatch &&
    worker.state === 'start_unknown' &&
    dispatch.status === 'pending' &&
    !workerStartEnteredDelivery(worker, dispatch)
  )
}

/** True only for a structured worker whose start settled as start_unknown before brief delivery. */
export function isUndeliveredUnknownStructuredWorkerStart(
  worker: UnknownStartWorkerFacts | undefined,
  dispatch: UnknownStartDispatchFacts | undefined
): boolean {
  return (
    isStructuredWorkerDispatch(worker, dispatch) &&
    isUndeliveredUnknownWorkerStart(worker, dispatch)
  )
}

export function isUndeliveredUnknownStructuredDispatch(
  db: OrchestrationDb,
  dispatchId: string
): boolean {
  const dispatch = db.getDispatchContextById(dispatchId)
  if (!dispatch || dispatch.status !== 'pending') {
    return false
  }
  return isUndeliveredUnknownStructuredWorkerStart(db.getWorkerDispatch(dispatchId), dispatch)
}

/** True only when a start_unknown worker may be promoted to ready by a later working/rest edge. */
export function canConfirmUnknownWorkerStart(
  worker: UnknownStartWorkerFacts | undefined,
  dispatch: UnknownStartDispatchFacts | undefined
): boolean {
  return Boolean(
    worker &&
    dispatch &&
    worker.state === 'start_unknown' &&
    dispatch.status === 'pending' &&
    workerStartEnteredDelivery(worker, dispatch)
  )
}

/** Durable check for a structured worker session whose start ended unknown (or crash-cut) before brief delivery. */
export function isUndeliveredUnknownStructuredWorkerSession(
  sessionId: string,
  db: OrchestrationDb | null | undefined,
  currentRuntimeId?: string
): boolean {
  if (!db) {
    return false
  }
  const identity = resolveStructuredWorkerIdentityForSession(sessionId, db)
  if (!identity) {
    return false
  }
  const dispatch = db.getActiveDispatchForTerminal(identity.handle, identity.paneKey)
  if (!dispatch || dispatch.status !== 'pending') {
    return false
  }
  const worker = db.getWorkerDispatch(dispatch.id)
  if (!worker || workerStartEnteredDelivery(worker, dispatch)) {
    return false
  }
  return (
    worker.state === 'start_unknown' ||
    (currentRuntimeId !== undefined &&
      worker.state === 'starting' &&
      worker.runtime_epoch !== currentRuntimeId)
  )
}

/** Resolve an undelivered start_unknown structured worker Dispatch ID if `mailboxHandle` targets one. */
export function undeliveredUnknownMailboxDispatchId(
  db: OrchestrationDb,
  mailboxHandle: string
): string | null {
  if (mailboxHandle.startsWith('dispatch:')) {
    const dispatchId = mailboxHandle.slice('dispatch:'.length)
    return isUndeliveredUnknownStructuredDispatch(db, dispatchId) ? dispatchId : null
  }
  if (mailboxHandle.startsWith('orca_session_id:')) {
    const sessionId = parseOrcaSessionAddress(mailboxHandle)
    if (!sessionId) {
      return null
    }
    const identity = resolveStructuredWorkerIdentityForSession(sessionId, db)
    if (!identity) {
      return null
    }
    const dispatch = db.getActiveDispatchForTerminal(identity.handle, identity.paneKey)
    return dispatch && isUndeliveredUnknownStructuredDispatch(db, dispatch.id) ? dispatch.id : null
  }
  if (isStructuredWorkerHandle(mailboxHandle)) {
    const dispatch = db.findActiveDispatchForAssignee(mailboxHandle)
    return dispatch && isUndeliveredUnknownStructuredDispatch(db, dispatch.id) ? dispatch.id : null
  }
  return null
}

export function undeliveredUnknownDispatchMessage(
  dispatchId: string,
  action: 'send' | 'check' | 'settle'
): string {
  if (action === 'check') {
    return `Dispatch ${dispatchId} was never delivered because worker tab publication is unconfirmed; pending mail cannot be read or consumed by this worker.`
  }
  if (action === 'settle') {
    return `Dispatch ${dispatchId} was never delivered because worker tab publication is unconfirmed; inspect or dispose the worker instead of settling the task.`
  }
  return `Dispatch ${dispatchId} was never delivered because worker tab publication is unconfirmed; no delivery path is available until the worker is inspected or disposed.`
}

export function undeliveredUnknownDispatchError(
  dispatchId: string,
  action: 'send' | 'check'
): OrchestrationError {
  return new OrchestrationError(
    'dispatch_inactive',
    undeliveredUnknownDispatchMessage(dispatchId, action),
    { effectsApplied: false }
  )
}

export function assertMailboxTargetDeliverable(db: OrchestrationDb, to: string): void {
  const blocked = undeliveredUnknownMailboxDispatchId(db, to)
  if (blocked) {
    throw undeliveredUnknownDispatchError(blocked, 'send')
  }
}

export function assertDispatchNotUndeliveredUnknown(db: OrchestrationDb, dispatchId: string): void {
  if (isUndeliveredUnknownStructuredDispatch(db, dispatchId)) {
    throw undeliveredUnknownDispatchError(dispatchId, 'send')
  }
}

export function undeliveredUnknownBareRefusal(
  db: OrchestrationDb,
  dispatchId: string,
  recipient: string
):
  | {
      ok: false
      code: 'dispatch_inactive'
      message: string
      warning: { code: 'recipient_unreachable'; recipient: string; message: string }
    }
  | undefined {
  if (!isUndeliveredUnknownStructuredDispatch(db, dispatchId)) {
    return undefined
  }
  const message = undeliveredUnknownDispatchMessage(dispatchId, 'send')
  return {
    ok: false,
    code: 'dispatch_inactive',
    message,
    warning: { code: 'recipient_unreachable', recipient, message }
  }
}

export function undeliveredUnknownSessionRefusal(
  db: OrchestrationDb,
  sessionId: string,
  recipient: string
): { code: 'dispatch_inactive'; message: string } | undefined {
  return isUndeliveredUnknownStructuredWorkerSession(sessionId, db)
    ? {
        code: 'dispatch_inactive',
        message: `${recipient} belongs to an undelivered worker whose tab publication is unconfirmed; no delivery path is available.`
      }
    : undefined
}
