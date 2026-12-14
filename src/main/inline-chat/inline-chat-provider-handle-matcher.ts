import { AGENT_SESSION_RECORD_SCHEMA_VERSION } from '../../shared/agent-session/lifecycle/agent-session-record'
import {
  decodePersistedAgentSessionProviderHandleChain,
  type AgentSessionProviderHandleLink
} from '../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle'
import {
  decodePersistedAgentSessionProviderHandle,
  isStructuredAgentId
} from '../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle-encoding'
import { splitOrcaJournalSessionPath } from '../../shared/ai-vault/session-display/orca-journal-session-path'
import { parseWslUncPath } from '../../shared/file-access/wsl-paths'
import {
  isCleanPersistedLocationToken,
  isValidPersistedWslDistroName,
  parseTrustedPersistedExecutionHostId
} from '../runtime/agent-session/records/agent-session-workspace-attention'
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

type InspectedProviderHandleChain =
  | { readonly kind: 'valid'; readonly chain: AgentSessionProviderHandleLink[] }
  | { readonly kind: 'hold-provider' }
  | { readonly kind: 'unreadable' }

function rawHandleContradictsProvider(
  rawHandle: Record<string, unknown>,
  provider: string
): boolean {
  const decoded = decodePersistedAgentSessionProviderHandle(rawHandle)
  if (decoded) {
    return decoded.agent !== provider
  }
  return (
    (typeof rawHandle.provider === 'string' &&
      rawHandle.provider.length > 0 &&
      rawHandle.provider !== provider) ||
    (typeof rawHandle.agent === 'string' &&
      rawHandle.agent.length > 0 &&
      rawHandle.agent !== provider)
  )
}

function inspectProviderHandleChain(
  rawChain: unknown,
  provider: string
): InspectedProviderHandleChain {
  const chain = decodePersistedAgentSessionProviderHandleChain(rawChain)
  if (chain !== null) {
    return chain.some(
      (link) =>
        link.handle.agent !== provider || !isCleanPersistedLocationToken(link.handle.nativeId)
    )
      ? { kind: 'unreadable' }
      : { kind: 'valid', chain }
  }
  if (Array.isArray(rawChain)) {
    for (const entry of rawChain) {
      const rawHandle = asRecord(asRecord(entry)?.handle)
      if (rawHandle && rawHandleContradictsProvider(rawHandle, provider)) {
        return { kind: 'unreadable' }
      }
    }
    // A partially decodable or corrupt array cannot prove all elements belong solely to `provider`.
    if (rawChain.length > 0) {
      return { kind: 'unreadable' }
    }
  } else {
    const rawObj = asRecord(rawChain)
    const nestedHandle = asRecord(rawObj?.handle)
    if (
      (rawObj && rawHandleContradictsProvider(rawObj, provider)) ||
      (nestedHandle && rawHandleContradictsProvider(nestedHandle, provider))
    ) {
      return { kind: 'unreadable' }
    }
  }
  return { kind: 'hold-provider' }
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
      !isCleanPersistedLocationToken(row.sessionId) ||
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
    let isRemoteHost = false
    if (rawHostId !== null) {
      const parsedHost = parseTrustedPersistedExecutionHostId(rawHostId)
      if (parsedHost === null) {
        // Noncanonical, encoded-unresolved, blank, or control-char executionHostId must fail closed, never skip as remote.
        return { readable: false }
      }
      isRemoteHost = parsedHost.kind !== 'local'
    }
    // Verify provider/chain consistency BEFORE remote exclusion or invalid-distro provider-only holds.
    const inspectedChain = inspectProviderHandleChain(parsed.providerHandleChain, provider)
    if (inspectedChain.kind === 'unreadable') {
      return { readable: false }
    }
    if (isRemoteHost) {
      continue
    }
    const rowSessionIds =
      inspectedChain.kind === 'valid'
        ? providerHandleChainRowSessionIds(provider, inspectedChain.chain)
        : null
    if (
      inspectedChain.kind === 'valid' &&
      inspectedChain.chain.length > 0 &&
      (rowSessionIds!.length !== inspectedChain.chain.length ||
        rowSessionIds!.some((id) => !isCleanPersistedLocationToken(id)))
    ) {
      return { readable: false }
    }
    const hasInvalidWslDistro =
      location?.wslDistro !== undefined &&
      location.wslDistro !== null &&
      (typeof location.wslDistro !== 'string' || !isValidPersistedWslDistroName(location.wslDistro))
    orcaSessionIds.add(row.sessionId)
    orcaSessionProviders.set(row.sessionId, provider)
    if (hasInvalidWslDistro || inspectedChain.kind === 'hold-provider') {
      heldProviders.add(provider)
      continue
    }
    const wslDistro = typeof location?.wslDistro === 'string' ? location.wslDistro : null
    const distroLower = wslDistro?.toLowerCase() ?? ''
    for (const providerSessionId of rowSessionIds!) {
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
