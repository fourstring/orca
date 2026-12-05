// 3-tier Antigravity checkpoint step_index resolver: imported step key, live turn checkpoint,
// and strict dual-verified transcript alignment for unrecorded legacy live sessions.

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

export type AntigravityTurnFingerprint = {
  /** 1-based ordinal among root user turns in the current context. */
  rootUserTurnOrdinal: number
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
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) {
    return raw
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw)) {
    const parsed = Number(raw)
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
  }
  return null
}

function parseSettledPlannerResponseLine(
  line: string
): { stepIndex: number; content: string } | null {
  const record = parseJsonObject(line)
  if (!record) {
    return null
  }
  if (
    extractString(record.source) !== 'MODEL' ||
    extractString(record.type) !== 'PLANNER_RESPONSE' ||
    extractString(record.status) !== 'DONE'
  ) {
    return null
  }
  if (Array.isArray(record.tool_calls) && record.tool_calls.length > 0) {
    return null
  }
  const content = typeof record.content === 'string' ? record.content : ''
  if (content.trim().length === 0) {
    return null
  }
  const stepIndex = parseStepIndexValue(record.step_index)
  return stepIndex === null ? null : { stepIndex, content }
}

function parseRootUserInputLine(line: string): string | null {
  const record = parseJsonObject(line)
  if (!record) {
    return null
  }
  const source = extractString(record.source)
  const type = extractString(record.type)
  if (
    (source !== 'USER_EXPLICIT' && source !== 'USER') ||
    (type !== 'USER_INPUT' && type !== 'REQUEST')
  ) {
    return null
  }
  const content = typeof record.content === 'string' ? record.content : ''
  return extractAntigravityUserRequest(content) ?? null
}

export type AntigravityTurnCheckpointTracker = {
  seed: () => Promise<void>
  readSettledStepIndex: () => Promise<number | null>
}

/** Tier 2: incrementally tail `transcript.jsonl` on ACP turn completion to capture settled `step_index`. */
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
      const lines = await readAppendedLines(transcriptPath, tail)
      let latest: number | null = null
      for (const line of lines) {
        const settled = parseSettledPlannerResponseLine(line)
        if (settled && settled.stepIndex > lastRecordedStepIndex) {
          latest = settled.stepIndex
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
  for (const candidate of [paths.transcriptFullPath, paths.transcriptPath]) {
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

/** Tier 3: dual-verified fallback alignment against root `USER_INPUT` turns in `transcript*.jsonl`. */
export async function alignAntigravityStepFromTranscript(
  appDataDir: string,
  sourceSessionId: string,
  fingerprint: AntigravityTurnFingerprint
): Promise<AntigravityStepResolution> {
  if (
    !Number.isSafeInteger(fingerprint.rootUserTurnOrdinal) ||
    fingerprint.rootUserTurnOrdinal < 1
  ) {
    return {
      ok: false,
      reason: 'Invalid Antigravity root user turn ordinal for checkpoint alignment.'
    }
  }
  const transcriptPath = await pickAlignmentTranscriptPath(appDataDir, sourceSessionId)
  if (!transcriptPath) {
    return {
      ok: false,
      reason: 'Antigravity transcript file is unavailable for checkpoint alignment.'
    }
  }

  let turnOrdinal = 0
  let matchedUserText: string | null = null
  let lastSettledReply: { stepIndex: number; content: string } | null = null

  const input = createReadStream(transcriptPath, { encoding: 'utf8' })
  const rl = createInterface({ input, crlfDelay: Infinity })
  try {
    for await (const line of rl) {
      const trimmed = line.trim()
      if (trimmed.length === 0) {
        continue
      }
      const userRequest = parseRootUserInputLine(trimmed)
      if (userRequest !== null) {
        turnOrdinal += 1
        if (turnOrdinal === fingerprint.rootUserTurnOrdinal) {
          matchedUserText = userRequest
          lastSettledReply = null
        } else if (turnOrdinal > fingerprint.rootUserTurnOrdinal) {
          rl.close()
          input.destroy()
          break
        }
        continue
      }
      if (turnOrdinal === fingerprint.rootUserTurnOrdinal) {
        const settled = parseSettledPlannerResponseLine(trimmed)
        if (settled) {
          lastSettledReply = settled
        }
      }
    }
  } finally {
    rl.close()
    input.destroy()
  }

  if (matchedUserText === null || lastSettledReply === null) {
    return {
      ok: false,
      reason: `Could not locate a completed Antigravity turn #${fingerprint.rootUserTurnOrdinal} in transcript.`
    }
  }
  if (!fingerprintPrefixesMatch(fingerprint.userPrefix, matchedUserText)) {
    return {
      ok: false,
      reason: `Antigravity turn #${fingerprint.rootUserTurnOrdinal} user prompt prefix mismatch.`
    }
  }
  if (!fingerprintPrefixesMatch(fingerprint.assistantPrefix, lastSettledReply.content)) {
    return {
      ok: false,
      reason: `Antigravity turn #${fingerprint.rootUserTurnOrdinal} assistant reply prefix mismatch.`
    }
  }
  return { ok: true, stepIndex: lastSettledReply.stepIndex, source: 'transcript-alignment' }
}

export async function resolveAntigravityForkStepIndex(input: {
  appDataDir: string
  sourceSessionId: string
  selectedItemId: string
  antigravityStepIndex?: number
  antigravityTurnFingerprint?: AntigravityTurnFingerprint
}): Promise<AntigravityStepResolution> {
  const imported = parseAntigravityImportedStepIndex(input.selectedItemId)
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
