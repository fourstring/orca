import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

export const ACP_STUB_VERSION = '2.1.0'
export const ACP_STUB_DEFAULT_MODEL_ID = 'stub/inline-chat-default'
export const ACP_STUB_ALT_MODEL_ID = 'stub/inline-chat-alt'

export const ACP_STUB_MODELS = [
  { id: ACP_STUB_DEFAULT_MODEL_ID, name: 'Stub Default' },
  { id: ACP_STUB_ALT_MODEL_ID, name: 'Stub Alt' }
] as const

export const ACP_STUB_TRIGGERS = {
  /** Emits a `tool_call` + sends `session/request_permission` (`once`/`always`/`reject`) and reflects the outcome. */
  APPROVAL: '[STUB_APPROVAL]',
  /** Streams an initial chunk, writes `ORCA_ACP_STUB_BLOCK_READY_FILE`, and holds the turn open until cancel/kill/timeout. */
  BLOCK: '[STUB_BLOCK]',
  /** Builds a bounded blocking trigger (`[STUB_BLOCK:<ms>]`). */
  blockForMs: (durationMs: number): string => `[STUB_BLOCK:${Math.max(1, Math.floor(durationMs))}]`
} as const

export const ACP_STUB_ENV = {
  LOG_FILE: 'ORCA_ACP_STUB_LOG_FILE',
  STATE_FILE: 'ORCA_ACP_STUB_STATE_FILE',
  BLOCK_READY_FILE: 'ORCA_ACP_STUB_BLOCK_READY_FILE',
  OPENCODE_DB: 'OPENCODE_DB',
  OPENCODE_DB_OVERRIDE: 'ORCA_ACP_STUB_OPENCODE_DB',
  SYNC_OPENCODE_DB: 'ORCA_ACP_STUB_SYNC_OPENCODE_DB',
  VERSION: 'ORCA_ACP_STUB_VERSION',
  DEFAULT_BLOCK_MS: 'ORCA_ACP_STUB_DEFAULT_BLOCK_MS'
} as const

export type AcpStubLedgerEntry = {
  ts: number
  pid: number
  event: string
  [key: string]: unknown
}

export type AcpStubPromptLedgerEntry = AcpStubLedgerEntry & {
  event: 'prompt_received'
  sessionId: string
  parentSessionId: string | null
  forkedFromSessionId: string | null
  turn: number
  trigger: 'default' | 'approval' | 'block'
  text: string
  hasInlineChatContext: boolean
  hasInlineChatSelection: boolean
  hasReferencedPriorConversation: boolean
  inlineChatFile: string | null
  inlineChatRange: string | null
  selectionPreview: string | null
  userPreview: string | null
}

export type AcpStubForkLedgerEntry = AcpStubLedgerEntry & {
  event: 'session_fork'
  sourceSessionId: string
  forkedSessionId: string
  copiedTurns: number
  cwd: string
}

export type AcpStubPermissionResolvedLedgerEntry = AcpStubLedgerEntry & {
  event: 'permission_resolved'
  sessionId: string
  turn: number
  toolCallId: string
  decision: 'allowed' | 'denied' | 'cancelled'
  optionId: string | null
}

export function resolveAcpStubBinPath(repoRoot: string = process.cwd()): string {
  return path.join(repoRoot, 'tests', 'e2e', 'fixtures', 'structured-acp-stub', 'acp-stub-bin.mjs')
}

function quoteCommandToken(token: string, isWindowsStyle: boolean): string {
  if (isWindowsStyle) {
    if (token.includes('"')) {
      throw new Error(`Windows command override token cannot contain double quotes: ${token}`)
    }
    return `"${token}"`
  }
  return `"${token.replace(/["\\]/g, '\\$&')}"`
}

export function formatAcpStubCommandOverride(
  options: {
    nodePath?: string
    binPath?: string
    platform?: NodeJS.Platform
  } = {}
): string {
  const platform = options.platform ?? process.platform
  const nodePath = options.nodePath ?? process.execPath
  const binPath = options.binPath ?? resolveAcpStubBinPath()
  if (!nodePath.trim()) {
    throw new Error('nodePath must be a non-empty executable path')
  }
  if (!binPath.trim()) {
    throw new Error('binPath must be a non-empty script path')
  }
  // Match `structuredAgentCommandPlan`: whole-command backslash mode is determined once from platform or leading Windows path.
  const isWindowsStyle = platform === 'win32' || /^(?:[A-Za-z]:[\\/]|\\\\)/.test(nodePath)
  return `${quoteCommandToken(nodePath, isWindowsStyle)} ${quoteCommandToken(binPath, isWindowsStyle)}`
}

/**
 * Build isolated `opencode2` settings for E2E profiles.
 * Set `opencodeDbPath` when testing native `session/fork` (required by `readOpenCode2ForkCoverage`),
 * and set `stateFile` for cross-process `session/fork` / `session/load` state & replay persistence.
 */
export function buildOpenCode2StubSettings(
  options: {
    logFile?: string
    stateFile?: string
    blockReadyFile?: string
    opencodeDbPath?: string
    version?: string
    defaultBlockMs?: number
    nodePath?: string
    binPath?: string
    platform?: NodeJS.Platform
    extraEnv?: Readonly<Record<string, string>>
  } = {}
): {
  agentCmdOverrides: { opencode2: string }
  agentDefaultEnv: { opencode2: Record<string, string> }
} {
  const env: Record<string, string> = { ...options.extraEnv }
  if (options.logFile) {
    env[ACP_STUB_ENV.LOG_FILE] = options.logFile
  }
  if (options.stateFile) {
    env[ACP_STUB_ENV.STATE_FILE] = options.stateFile
  }
  if (options.blockReadyFile) {
    env[ACP_STUB_ENV.BLOCK_READY_FILE] = options.blockReadyFile
  }
  if (options.opencodeDbPath) {
    env[ACP_STUB_ENV.OPENCODE_DB] = options.opencodeDbPath
  }
  if (options.version) {
    env[ACP_STUB_ENV.VERSION] = options.version
  }
  if (options.defaultBlockMs !== undefined) {
    env[ACP_STUB_ENV.DEFAULT_BLOCK_MS] = String(options.defaultBlockMs)
  }
  return {
    agentCmdOverrides: {
      opencode2: formatAcpStubCommandOverride({
        nodePath: options.nodePath,
        binPath: options.binPath,
        platform: options.platform
      })
    },
    agentDefaultEnv: {
      opencode2: env
    }
  }
}

function isLedgerEntry(value: unknown): value is AcpStubLedgerEntry {
  return (
    typeof value === 'object' &&
    value !== null &&
    'event' in value &&
    typeof value.event === 'string' &&
    'ts' in value &&
    typeof value.ts === 'number' &&
    'pid' in value &&
    typeof value.pid === 'number'
  )
}

export function readAcpStubLedger(logFile: string): AcpStubLedgerEntry[] {
  if (!existsSync(logFile)) {
    return []
  }
  const entries: AcpStubLedgerEntry[] = []
  const raw = readFileSync(logFile, 'utf8')
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) {
      continue
    }
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (isLedgerEntry(parsed)) {
        entries.push(parsed)
      }
    } catch {
      // Ignore a trailing partially flushed line while the stub is still writing.
    }
  }
  return entries
}
