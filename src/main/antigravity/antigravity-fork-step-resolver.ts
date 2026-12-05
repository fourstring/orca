// 3-tier Antigravity checkpoint step_index resolver: imported step key, live turn checkpoint,
// and strict dual-verified transcript alignment (with reactive-wakeup SYSTEM_MESSAGE boundaries).

import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { extractAntigravityUserRequest } from '../../shared/agent-hook-listener/transcript-lines'
import { parseAgentJournalItemKey } from '../../shared/agent-session/journal/agent-session-journal-item-key'
import { extractString } from '../../shared/text/trimmed-string'
import { parseJsonObject } from '../ai-vault/parsing/session-json-object'
import {
  antigravityTranscriptPath,
  emptyFileTail,
  isMissingFsError,
  isSafeAntigravityConversationId,
  readAppendedLines,
  seedFileTailAtEnd,
  type FileTail
} from './antigravity-brain-paths'
import { resolveAntigravityConversationStorePaths } from './antigravity-conversation-store-paths'

const STEP_RECORD_ID = /^step:(\d+)$/
const UNENCODED_LEGACY_STEP_KEY = /^legacy:antigravity:[^:]+:step:(\d+)$/
const FINGERPRINT_PREFIX_CHARS = 120
const MIN_FUZZY_PREFIX_CHARS = 24
const MAX_CHECKPOINT_TAIL_CHUNKS = 64

export type AntigravityTurnFingerprint = {
  /** 1-based ordinal among root user turns in current context (0 if unprompted before first user turn). */
  rootUserTurnOrdinal: number
  /** 0 for a user-opened turn; 1, 2, ... for post-settlement SYSTEM_MESSAGE reactive wakeups. */
  subTurnOrdinal?: number
  userPrefix: string
  assistantPrefix: string
}

export type AntigravityStepResolution =
  | {
      ok: true
      stepIndex: number
      source: 'imported-item' | 'turn-checkpoint' | 'transcript-alignment'
    }
  | {
      ok: false
      reason: string
    }

export function normalizeAntigravityFingerprintText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, FINGERPRINT_PREFIX_CHARS)
}

function fingerprintPrefixesMatch(expected: string, actual: string): boolean {
  const normExpected = normalizeAntigravityFingerprintText(expected)
  const normActual = normalizeAntigravityFingerprintText(actual)
  if (!normExpected || !normActual) {
    return false
  }
  return (
    normExpected === normActual ||
    (normExpected.length >= MIN_FUZZY_PREFIX_CHARS && normActual.startsWith(normExpected)) ||
    (normActual.length >= MIN_FUZZY_PREFIX_CHARS && normExpected.startsWith(normActual))
  )
}

/** Tier 1: parse exact `step_index` from `agentJournalItemKey` (`step%3A<N>`) or raw `legacy:antigravity:<id>:step:<N>`. */
export function parseAntigravityImportedStepIndex(selectedItemId: string): number | null {
  const parsed = parseAgentJournalItemKey(selectedItemId)
  const match =
    parsed?.provider === 'legacy' && parsed.agent === 'antigravity'
      ? STEP_RECORD_ID.exec(parsed.recordId)
      : UNENCODED_LEGACY_STEP_KEY.exec(selectedItemId)
  if (!match) {
    return null
  }
  const stepIndex = Number(match[1])
  return Number.isSafeInteger(stepIndex) && stepIndex >= 0 ? stepIndex : null
}

function parseStepIndexValue(raw: unknown): number | null {
  const value =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && /^\d+$/.test(raw)
        ? Number(raw)
        : Number.NaN
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

function settledPlannerResponseFromRecord(
  record: Record<string, unknown>
): { stepIndex: number; content: string } | null {
  if (
    extractString(record.source) !== 'MODEL' ||
    extractString(record.type) !== 'PLANNER_RESPONSE' ||
    extractString(record.status) !== 'DONE' ||
    (Array.isArray(record.tool_calls) && record.tool_calls.length > 0)
  ) {
    return null
  }
  const content = typeof record.content === 'string' ? record.content : ''
  const stepIndex = content.trim().length > 0 ? parseStepIndexValue(record.step_index) : null
  return stepIndex === null ? null : { stepIndex, content }
}

function rootUserInputFromRecord(record: Record<string, unknown>): string | null {
  const source = extractString(record.source)
  const type = extractString(record.type)
  if (
    (source !== 'USER_EXPLICIT' && source !== 'USER') ||
    (type !== 'USER_INPUT' && type !== 'REQUEST')
  ) {
    return null
  }
  return (
    extractAntigravityUserRequest(typeof record.content === 'string' ? record.content : '') ?? null
  )
}

function isSystemMessageRecord(record: Record<string, unknown>): boolean {
  return (
    extractString(record.source) === 'SYSTEM' && extractString(record.type) === 'SYSTEM_MESSAGE'
  )
}

export type AntigravityTurnCheckpointTracker = {
  seed: () => Promise<void>
  readSettledStepIndex: () => Promise<number | null>
}

/** Tier 2: incrementally tail `transcript.jsonl` on turn completion to capture settled `step_index`. */
export function createAntigravityTurnCheckpointTracker(
  brainDir: string,
  providerSessionId: string
): AntigravityTurnCheckpointTracker | null {
  if (!isSafeAntigravityConversationId(providerSessionId)) {
    return null
  }
  const transcriptPath = antigravityTranscriptPath(brainDir, providerSessionId)
  const tail: FileTail = emptyFileTail()
  let lastRecordedStepIndex = -1

  return {
    seed: () => seedFileTailAtEnd(transcriptPath, tail),
    readSettledStepIndex: async () => {
      let latest: number | null = null
      for (let chunk = 0; chunk < MAX_CHECKPOINT_TAIL_CHUNKS; chunk += 1) {
        const prevOffset = tail.offset
        const lines = await readAppendedLines(transcriptPath, tail)
        for (const line of lines) {
          const record = parseJsonObject(line)
          const settled = record ? settledPlannerResponseFromRecord(record) : null
          if (settled && settled.stepIndex > lastRecordedStepIndex) {
            latest = settled.stepIndex
          }
        }
        if (tail.offset >= tail.size || tail.offset === prevOffset) {
          break
        }
      }
      if (latest !== null) {
        lastRecordedStepIndex = latest
      }
      return latest
    }
  }
}

async function pickAlignmentTranscriptPath(
  appDataDir: string,
  sourceSessionId: string
): Promise<string | null> {
  const paths = resolveAntigravityConversationStorePaths(appDataDir, sourceSessionId)
  for (const candidate of [paths.transcriptPath, paths.transcriptFullPath]) {
    try {
      const st = await stat(candidate)
      if (st.isFile()) {
        return candidate
      }
    } catch (error) {
      if (!isMissingFsError(error)) {
        throw error
      }
    }
  }
  return null
}

/** Tier 3: dual-verified fallback alignment against root `USER_INPUT` and post-settlement `SYSTEM_MESSAGE` turns. */
export async function alignAntigravityStepFromTranscript(
  appDataDir: string,
  sourceSessionId: string,
  fingerprint: AntigravityTurnFingerprint
): Promise<AntigravityStepResolution> {
  const targetSubTurn = fingerprint.subTurnOrdinal ?? 0
  if (
    !Number.isSafeInteger(fingerprint.rootUserTurnOrdinal) ||
    fingerprint.rootUserTurnOrdinal < 0 ||
    !Number.isSafeInteger(targetSubTurn) ||
    targetSubTurn < 0 ||
    (fingerprint.rootUserTurnOrdinal === 0 && targetSubTurn === 0)
  ) {
    return { ok: false, reason: 'Invalid Antigravity turn ordinal for checkpoint alignment.' }
  }
  const transcriptPath = await pickAlignmentTranscriptPath(appDataDir, sourceSessionId)
  if (!transcriptPath) {
    return {
      ok: false,
      reason: 'Antigravity transcript file is unavailable for checkpoint alignment.'
    }
  }

  let userTurnOrdinal = 0
  let currentSubTurn = 0
  let seenSettledInSegment = false
  let matchedUserText: string | null = null
  let matchedReply: { stepIndex: number; content: string } | null = null
  const onTarget = () =>
    userTurnOrdinal === fingerprint.rootUserTurnOrdinal && currentSubTurn === targetSubTurn

  const input = createReadStream(transcriptPath, { encoding: 'utf8' })
  const rl = createInterface({ input, crlfDelay: Infinity })
  try {
    for await (const line of rl) {
      const record = parseJsonObject(line.trim())
      if (!record) {
        continue
      }
      const userRequest = rootUserInputFromRecord(record)
      if (userRequest !== null) {
        if (userTurnOrdinal >= fingerprint.rootUserTurnOrdinal) {
          break
        }
        userTurnOrdinal += 1
        currentSubTurn = 0
        seenSettledInSegment = false
        if (userTurnOrdinal === fingerprint.rootUserTurnOrdinal) {
          matchedUserText = userRequest
        }
        continue
      }
      if (isSystemMessageRecord(record)) {
        if (seenSettledInSegment || (userTurnOrdinal === 0 && currentSubTurn === 0)) {
          if (onTarget()) {
            break
          }
          currentSubTurn += 1
          seenSettledInSegment = false
        }
        continue
      }
      const settled = settledPlannerResponseFromRecord(record)
      if (settled) {
        seenSettledInSegment = true
        if (onTarget()) {
          matchedReply = settled
        }
      }
    }
  } finally {
    rl.close()
    input.destroy()
  }

  if (matchedReply === null) {
    return {
      ok: false,
      reason: `Could not locate completed Antigravity turn #${fingerprint.rootUserTurnOrdinal}.${targetSubTurn} in transcript.`
    }
  }
  if (
    fingerprint.rootUserTurnOrdinal >= 1 &&
    (matchedUserText === null || !fingerprintPrefixesMatch(fingerprint.userPrefix, matchedUserText))
  ) {
    return {
      ok: false,
      reason: `Antigravity turn #${fingerprint.rootUserTurnOrdinal} user prompt prefix mismatch.`
    }
  }
  if (!fingerprintPrefixesMatch(fingerprint.assistantPrefix, matchedReply.content)) {
    return {
      ok: false,
      reason: `Antigravity turn #${fingerprint.rootUserTurnOrdinal}.${targetSubTurn} assistant reply prefix mismatch.`
    }
  }
  return { ok: true, stepIndex: matchedReply.stepIndex, source: 'transcript-alignment' }
}

export async function resolveAntigravityForkStepIndex(input: {
  appDataDir: string
  sourceSessionId: string
  selectedItemId: string
  turnEndItemId?: string
  antigravityStepIndex?: number
  antigravityTurnFingerprint?: AntigravityTurnFingerprint
}): Promise<AntigravityStepResolution> {
  const imported = parseAntigravityImportedStepIndex(input.turnEndItemId ?? input.selectedItemId)
  if (imported !== null) {
    return { ok: true, stepIndex: imported, source: 'imported-item' }
  }
  if (
    input.antigravityStepIndex !== undefined &&
    Number.isSafeInteger(input.antigravityStepIndex) &&
    input.antigravityStepIndex >= 0
  ) {
    return { ok: true, stepIndex: input.antigravityStepIndex, source: 'turn-checkpoint' }
  }
  if (input.antigravityTurnFingerprint) {
    return alignAntigravityStepFromTranscript(
      input.appDataDir,
      input.sourceSessionId,
      input.antigravityTurnFingerprint
    )
  }
  return {
    ok: false,
    reason: 'No Antigravity step index or turn fingerprint is available for this message.'
  }
}
