// Zero-I/O contract shared across main, journal, and foreign-SQLite worker boundaries.

const FINGERPRINT_PREFIX_CHARS = 120

export class AntigravityUnsafeStorePathError extends Error {
  override readonly name = 'AntigravityUnsafeStorePathError'
}

export class AntigravitySchemaUnsupportedError extends Error {
  override readonly name = 'AntigravitySchemaUnsupportedError'
}

export class AntigravityForkBoundaryError extends Error {
  override readonly name = 'AntigravityForkBoundaryError'
}

export class AntigravityForkBusyError extends Error {
  override readonly name = 'AntigravityForkBusyError'
}

export function normalizeAntigravityFingerprintText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, FINGERPRINT_PREFIX_CHARS)
}

export type AntigravityCheckpointForkRequest = {
  appDataDir: string
  sourceSessionId: string
  newSessionId: string
  cutStepIdx: number
}

export type AntigravityCheckpointForkErrorCode =
  | 'schema_unsupported'
  | 'boundary_invalid'
  | 'target_exists'
  | 'sqlite_busy'
  | 'source_missing'
  | 'unsafe_path'
  | 'io_error'
  | 'worker_unavailable'

export type AntigravityCheckpointForkSuccess = {
  ok: true
  newSessionId: string
  cutStepIdx: number
  stepCount: number
  copiedGenMetadata: number
  copiedExecutorMetadata: number
}

export type AntigravityCheckpointForkFailure = {
  ok: false
  code: AntigravityCheckpointForkErrorCode
  message: string
}

export type AntigravityCheckpointForkResult =
  | AntigravityCheckpointForkSuccess
  | AntigravityCheckpointForkFailure

const ERROR_CODES: ReadonlySet<string> = new Set<AntigravityCheckpointForkErrorCode>([
  'schema_unsupported',
  'boundary_invalid',
  'target_exists',
  'sqlite_busy',
  'source_missing',
  'unsafe_path',
  'io_error',
  'worker_unavailable'
])

function isErrorCode(value: unknown): value is AntigravityCheckpointForkErrorCode {
  return typeof value === 'string' && ERROR_CODES.has(value)
}

export function parseAntigravityCheckpointForkResult(
  value: unknown
): AntigravityCheckpointForkResult | null {
  if (typeof value !== 'object' || value === null || !('ok' in value)) {
    return null
  }
  if (value.ok === true) {
    if (
      'newSessionId' in value &&
      typeof value.newSessionId === 'string' &&
      'cutStepIdx' in value &&
      typeof value.cutStepIdx === 'number' &&
      'stepCount' in value &&
      typeof value.stepCount === 'number' &&
      'copiedGenMetadata' in value &&
      typeof value.copiedGenMetadata === 'number' &&
      'copiedExecutorMetadata' in value &&
      typeof value.copiedExecutorMetadata === 'number'
    ) {
      return {
        ok: true,
        newSessionId: value.newSessionId,
        cutStepIdx: value.cutStepIdx,
        stepCount: value.stepCount,
        copiedGenMetadata: value.copiedGenMetadata,
        copiedExecutorMetadata: value.copiedExecutorMetadata
      }
    }
    return null
  }
  if (
    value.ok === false &&
    'code' in value &&
    isErrorCode(value.code) &&
    'message' in value &&
    typeof value.message === 'string'
  ) {
    return { ok: false, code: value.code, message: value.message }
  }
  return null
}

export function antigravityCheckpointForkWorkerUnavailable(): AntigravityCheckpointForkFailure {
  return {
    ok: false,
    code: 'worker_unavailable',
    message: 'Antigravity SQLite fork worker is unavailable.'
  }
}

export function toAntigravityCheckpointForkError(failure: AntigravityCheckpointForkFailure): Error {
  switch (failure.code) {
    case 'schema_unsupported':
      return new AntigravitySchemaUnsupportedError(failure.message)
    case 'boundary_invalid':
    case 'target_exists':
      return new AntigravityForkBoundaryError(failure.message)
    case 'sqlite_busy':
      return new AntigravityForkBusyError(failure.message)
    case 'unsafe_path':
      return new AntigravityUnsafeStorePathError(failure.message)
    case 'source_missing':
    case 'io_error':
    case 'worker_unavailable':
      return new Error(failure.message)
  }
}
