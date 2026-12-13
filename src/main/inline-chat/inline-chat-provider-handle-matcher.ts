import { AGENT_SESSION_RECORD_SCHEMA_VERSION } from '../../shared/agent-session/lifecycle/agent-session-record'
import { decodePersistedAgentSessionProviderHandleChain } from '../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle'
import { isStructuredAgentId } from '../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle-encoding'
import { splitOrcaJournalSessionPath } from '../../shared/ai-vault/session-display/orca-journal-session-path'
import { parseRoutableExecutionHostId } from '../../shared/execution-host/execution-host'
import { parseWslUncPath } from '../../shared/file-access/wsl-paths'
import { asRecord } from '../ai-vault/parsing/session-record-fields'
import {
  historyRowOwners,
  providerHandleChainRowSessionIds,
  providerHistoryOwnershipKey
} from '../ai-vault/structured-sessions/history-row-ownership-lookup'
import type { DomainProviderHandleRow } from './db-worker/inline-chat-db-worker-protocol'
import { extractInlineChatTranscriptCandidateIds } from './inline-chat-transcript-candidate-ids'

export type InlineChatProviderHandleEntry = {
  readonly sessionId: string
  readonly provider: string
  readonly providerSessionId: string
  readonly wslDistro: string | null
}

export type InlineChatProviderHandleIndex = {
  /** False when ownership evidence is missing, corrupt, or unreadable; callers must fail closed. */
  readonly readable: boolean
  readonly orcaSessionIds: ReadonlySet<string>
  readonly providerHandleKeys: ReadonlySet<string>
  readonly entries: readonly InlineChatProviderHandleEntry[]
  matchesHistoryRow(row: { agent: string; sessionId: string; filePath?: string }): boolean
  matchesTranscriptPath(target: { agent: string; filePath: string }): boolean
}

const EMPTY_SET: ReadonlySet<string> = new Set()
const EMPTY_ENTRIES: readonly InlineChatProviderHandleEntry[] = []

const emptyIndex = (readable: boolean): InlineChatProviderHandleIndex => ({
  readable,
  orcaSessionIds: EMPTY_SET,
  providerHandleKeys: EMPTY_SET,
  entries: EMPTY_ENTRIES,
  matchesHistoryRow: () => false,
  matchesTranscriptPath: () => false
})

export const EMPTY_READABLE_INDEX = emptyIndex(true)
export const UNREADABLE_INDEX = emptyIndex(false)

const transcriptLookupKey = (provider: string, distroLower: string, idLower: string): string =>
  `${provider}\0${distroLower}\0${idLower}`

const ownerProviders = (agent: string): readonly string[] => {
  const owners = historyRowOwners(agent)
  return owners.length > 0 ? owners : [agent]
}

function parseInlineChatRecord(rawJson: string): Record<string, unknown> | null {
  try {
    const parsed = asRecord(JSON.parse(rawJson))
    return parsed?.purpose === 'inline-chat' ? parsed : null
  } catch {
    return null
  }
}

function readInlineChatEntries(rows: readonly DomainProviderHandleRow[]):
  | { readonly readable: false }
  | {
      readonly readable: true
      readonly orcaSessionIds: Set<string>
      readonly orcaSessionProviders: Map<string, string>
      readonly providerHandleKeys: Set<string>
      readonly transcriptLookupKeys: Set<string>
      readonly heldProviders: Set<string>
      readonly entries: InlineChatProviderHandleEntry[]
    } {
  const orcaSessionIds = new Set<string>()
  const orcaSessionProviders = new Map<string, string>()
  const providerHandleKeys = new Set<string>()
  const transcriptLookupKeys = new Set<string>()
  const heldProviders = new Set<string>()
  const entries: InlineChatProviderHandleEntry[] = []
  for (const row of rows) {
    const parsed = parseInlineChatRecord(row.recordJson)
    if (
      !parsed ||
      !row.sessionId ||
      (parsed.sessionId !== undefined && parsed.sessionId !== row.sessionId) ||
      !isStructuredAgentId(parsed.provider)
    ) {
      return { readable: false }
    }
    if (
      parsed.schemaVersion !== undefined &&
      parsed.schemaVersion !== AGENT_SESSION_RECORD_SCHEMA_VERSION
    ) {
      return { readable: false }
    }
    const provider = parsed.provider
    if (parsed.location !== undefined && parsed.location !== null && !asRecord(parsed.location)) {
      return { readable: false }
    }
    const location = asRecord(parsed.location)
    if (
      location?.executionHostId !== undefined &&
      location.executionHostId !== null &&
      typeof location.executionHostId !== 'string'
    ) {
      return { readable: false }
    }
    const rawHostId =
      typeof location?.executionHostId === 'string' ? location.executionHostId : null
    if (rawHostId !== null) {
      if (rawHostId !== rawHostId.trim()) {
        return { readable: false }
      }
      const parsedHost = parseRoutableExecutionHostId(rawHostId)
      if (parsedHost === null) {
        // Noncanonical or unparseable executionHostId (e.g. 'not-a-host') must fail closed, never skip as remote.
        return { readable: false }
      }
      if (parsedHost.kind !== 'local') {
        const remoteChain = decodePersistedAgentSessionProviderHandleChain(
          parsed.providerHandleChain
        )
        if (remoteChain !== null && remoteChain.some((link) => link.handle.agent !== provider)) {
          return { readable: false }
        }
        continue
      }
    }
    if (
      location?.wslDistro !== undefined &&
      location.wslDistro !== null &&
      (typeof location.wslDistro !== 'string' ||
        location.wslDistro.trim().length === 0 ||
        location.wslDistro !== location.wslDistro.trim())
    ) {
      heldProviders.add(provider)
      orcaSessionIds.add(row.sessionId)
      orcaSessionProviders.set(row.sessionId, provider)
      continue
    }
    const wslDistro = typeof location?.wslDistro === 'string' ? location.wslDistro : null
    const distroLower = wslDistro?.toLowerCase() ?? ''
    orcaSessionIds.add(row.sessionId)
    orcaSessionProviders.set(row.sessionId, provider)
    const chain = decodePersistedAgentSessionProviderHandleChain(parsed.providerHandleChain)
    if (chain === null) {
      // Conservative per-provider hold: an undecodable handle chain must never drop ownership protection.
      heldProviders.add(provider)
      continue
    }
    if (chain.some((link) => link.handle.agent !== provider)) {
      // Provider slug and decoded handle-chain namespace disagree; fail closed rather than trusting corrupt ownership.
      return { readable: false }
    }
    const rowSessionIds = providerHandleChainRowSessionIds(provider, chain)
    if (
      chain.length > 0 &&
      (rowSessionIds.length !== chain.length || rowSessionIds.some((id) => !id))
    ) {
      return { readable: false }
    }
    for (const providerSessionId of rowSessionIds) {
      providerHandleKeys.add(providerHistoryOwnershipKey({ provider, providerSessionId }))
      transcriptLookupKeys.add(
        transcriptLookupKey(provider, distroLower, providerSessionId.toLowerCase())
      )
      entries.push({ sessionId: row.sessionId, provider, providerSessionId, wslDistro })
    }
  }
  return {
    readable: true,
    orcaSessionIds,
    orcaSessionProviders,
    providerHandleKeys,
    transcriptLookupKeys,
    heldProviders,
    entries
  }
}

export function buildInlineChatIndexFromRows(
  rows: readonly DomainProviderHandleRow[]
): InlineChatProviderHandleIndex {
  if (rows.length === 0) {
    return EMPTY_READABLE_INDEX
  }
  const parsedEntries = readInlineChatEntries(rows)
  if (!parsedEntries.readable) {
    return UNREADABLE_INDEX
  }
  const {
    orcaSessionIds,
    orcaSessionProviders,
    providerHandleKeys,
    transcriptLookupKeys,
    heldProviders,
    entries
  } = parsedEntries
  if (orcaSessionIds.size === 0 && providerHandleKeys.size === 0 && heldProviders.size === 0) {
    return EMPTY_READABLE_INDEX
  }
  const isProviderHeld = (agent: string): boolean =>
    heldProviders.size > 0 && ownerProviders(agent).some((provider) => heldProviders.has(provider))
  return {
    readable: true,
    orcaSessionIds,
    providerHandleKeys,
    entries,
    matchesHistoryRow(row) {
      const journal = row.filePath ? splitOrcaJournalSessionPath(row.filePath) : null
      if (journal) {
        return orcaSessionIds.has(journal.orcaSessionId)
      }
      if (isProviderHeld(row.agent)) {
        return true
      }
      const providers = ownerProviders(row.agent)
      if (
        providers.some((provider) =>
          providerHandleKeys.has(
            providerHistoryOwnershipKey({ provider, providerSessionId: row.sessionId })
          )
        )
      ) {
        return true
      }
      if (!row.filePath) {
        const provider = orcaSessionProviders.get(row.sessionId)
        return provider !== undefined && providers.includes(provider)
      }
      return false
    },
    matchesTranscriptPath(target) {
      const journal = splitOrcaJournalSessionPath(target.filePath)
      if (journal) {
        return orcaSessionIds.has(journal.orcaSessionId)
      }
      if (isProviderHeld(target.agent)) {
        return true
      }
      if (transcriptLookupKeys.size === 0) {
        return false
      }
      const distroLower = parseWslUncPath(target.filePath)?.distro.toLowerCase() ?? ''
      const candidateIds = extractInlineChatTranscriptCandidateIds(target.agent, target.filePath)
      return ownerProviders(target.agent).some((provider) =>
        candidateIds.some((id) =>
          transcriptLookupKeys.has(transcriptLookupKey(provider, distroLower, id))
        )
      )
    }
  }
}
