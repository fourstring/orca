import { agentRowDisplayDotState } from '../../../../../shared/agent-row-dot-state'
import type { AgentStatusEntry } from '../../../../../shared/agent-status/contracts/agent-status-types'
import { resolveAgentRowState } from '../../../../../shared/agent-status/presentation/agent-row-decay-state'
import type { RuntimeTerminalSummaryWithoutPreview } from '../../../../../shared/terminal/runtime/runtime-terminal-contracts'
import { measureUtf8ByteLength } from '../../../../../shared/text/utf8-byte-limits'
import type {
  NoteCandidate,
  WindowReply
} from '../../../../../shared/window-ownership/window-request'
import { isTerminalLeafId } from '../../../../../shared/workspace-layout/stable-pane-id'
import type {
  TerminalLayoutSnapshot,
  TerminalTab
} from '../../../../../shared/workspace-layout/terminal-tab-types'

export const MAX_NOTE_CANDIDATES = 64
const WINDOW_REPLY_MAX_BYTES = 256 * 1024

export function isCleanBoundedId(value: unknown, max = 512): value is string {
  return (
    typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0')
  )
}

export function sanitizeCandidateText(
  value: string | null | undefined,
  max: number
): string | null {
  if (typeof value !== 'string') {
    return null
  }
  const cleaned = value.replaceAll('\0', '').trim()
  return cleaned.length > 0 ? cleaned.slice(0, max) : null
}

export function deriveCandidateDotState(
  entry: AgentStatusEntry | null | undefined,
  hasLivePty: boolean,
  now = Date.now()
): NoteCandidate['state'] | undefined {
  if (!entry) {
    return undefined
  }
  const rowState = resolveAgentRowState(entry, now, hasLivePty)
  return agentRowDisplayDotState({ state: rowState, entry })
}

export function canonicalNoteTargetKey(target: NoteCandidate['target']): string {
  return target.kind === 'agent-session'
    ? JSON.stringify(['agent-session', target.entityId])
    : JSON.stringify(['terminal', target.leafId, target.ptyId, target.handle, target.incarnationId])
}

function sanitizeNoteCandidate(raw: NoteCandidate): NoteCandidate | null {
  if (!isCleanBoundedId(raw.tabId, 512)) {
    return null
  }
  const name = sanitizeCandidateText(raw.name, 256)
  if (!name) {
    return null
  }
  let target: NoteCandidate['target']
  if (raw.target.kind === 'agent-session') {
    if (!isCleanBoundedId(raw.target.entityId, 512)) {
      return null
    }
    target = { kind: 'agent-session', entityId: raw.target.entityId }
  } else {
    if (
      !isCleanBoundedId(raw.target.leafId, 512) ||
      !isTerminalLeafId(raw.target.leafId) ||
      !isCleanBoundedId(raw.target.ptyId, 512) ||
      !isCleanBoundedId(raw.target.handle, 512) ||
      !isCleanBoundedId(raw.target.incarnationId, 512)
    ) {
      return null
    }
    target = {
      kind: 'terminal',
      leafId: raw.target.leafId,
      ptyId: raw.target.ptyId,
      handle: raw.target.handle,
      incarnationId: raw.target.incarnationId
    }
  }
  const disabledReason = sanitizeCandidateText(raw.disabledReason, 256)
  const agentType = sanitizeCandidateText(raw.agentType, 64)
  const subtitle = sanitizeCandidateText(raw.subtitle, 256)
  const lastActivityAt =
    typeof raw.lastActivityAt === 'number' &&
    Number.isFinite(raw.lastActivityAt) &&
    raw.lastActivityAt >= 0
      ? raw.lastActivityAt
      : undefined
  return {
    tabId: raw.tabId,
    target,
    name,
    ...(disabledReason ? { disabledReason } : {}),
    ...(agentType ? { agentType } : {}),
    ...(raw.state ? { state: raw.state } : {}),
    ...(subtitle ? { subtitle } : {}),
    ...(lastActivityAt !== undefined ? { lastActivityAt } : {})
  }
}

export function buildBoundedNoteCandidatesReply(
  attempt: string,
  candidates: readonly NoteCandidate[]
): Extract<WindowReply['result'], { status: 'targets' }> {
  const seen = new Set<string>()
  const items: NoteCandidate[] = []
  for (const raw of candidates) {
    if (items.length >= MAX_NOTE_CANDIDATES) {
      break
    }
    const item = sanitizeNoteCandidate(raw)
    if (!item) {
      continue
    }
    const key = canonicalNoteTargetKey(item.target)
    if (seen.has(key)) {
      continue
    }
    const probe = {
      v: 1,
      attempt,
      op: 'listNoteTargets',
      result: { status: 'targets', items: [...items, item] }
    }
    if (
      measureUtf8ByteLength(JSON.stringify(probe), { stopAfterBytes: WINDOW_REPLY_MAX_BYTES })
        .exceededLimit
    ) {
      break
    }
    seen.add(key)
    items.push(item)
  }
  return { status: 'targets', items }
}

export type TerminalCandidateDraft = {
  candidate: NoteCandidate
  readonly paneIndex: number
  readonly leafVisibleName: string | null
}

function isPathLikeDisplayTitle(title: string): boolean {
  return (
    /^(?:~|[\\/]|[A-Za-z]:[\\/]|file:\/\/)/i.test(title) ||
    /:[\\/]|[\\/]$/.test(title) ||
    /(?:^|\s)(?:~[\\/]|[\\/]\S|[A-Za-z]:[\\/]|\.{1,2}[\\/])/.test(title) ||
    /[^\s\\/][\\/][^\s\\/]/.test(title)
  )
}

/** Accept only single-line, non-path user-facing labels for cross-window target lists. */
export function sanitizeSafeDisplayLabel(value: string | null | undefined): string | null {
  const cleaned = sanitizeCandidateText(value, 256)
  if (!cleaned || /[\r\n]/.test(cleaned) || isPathLikeDisplayTitle(cleaned)) {
    return null
  }
  return cleaned
}

export function resolveSafeTerminalLeafName(
  live: RuntimeTerminalSummaryWithoutPreview,
  layout: TerminalLayoutSnapshot | undefined,
  leafId: string,
  terminalTab: Pick<TerminalTab, 'title' | 'generatedTitle' | 'defaultTitle'>
): string | null {
  const raw = live.paneTitle?.trim() || layout?.titlesByLeafId?.[leafId]?.trim()
  const safe = sanitizeSafeDisplayLabel(raw)
  if (!safe) {
    return null
  }
  if (
    /^Terminal \d+$/i.test(safe) ||
    safe === terminalTab.title?.trim() ||
    safe === terminalTab.generatedTitle?.trim() ||
    safe === terminalTab.defaultTitle?.trim()
  ) {
    return null
  }
  return safe
}

const tabDisplayKey = (candidate: NoteCandidate): string =>
  `${candidate.tabId}\0${candidate.name}\0${candidate.subtitle ?? ''}`

/** Disambiguate same-tab terminal leaves using visible pane titles or stable 1-based pane indices. */
export function disambiguateSameTabTerminalCandidates(
  drafts: TerminalCandidateDraft[]
): NoteCandidate[] {
  const count = (): Map<string, number> => {
    const counts = new Map<string, number>()
    for (const { candidate } of drafts) {
      const key = tabDisplayKey(candidate)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return counts
  }
  const qualify = (label: string, current: string | undefined): string =>
    current ? `${label} · ${current}` : label
  const firstPass = count()
  for (const draft of drafts) {
    const { candidate, leafVisibleName } = draft
    if (
      (firstPass.get(tabDisplayKey(candidate)) ?? 0) >= 2 &&
      leafVisibleName &&
      leafVisibleName !== candidate.name &&
      leafVisibleName !== candidate.subtitle
    ) {
      draft.candidate = { ...candidate, subtitle: qualify(leafVisibleName, candidate.subtitle) }
    }
  }
  const secondPass = count()
  for (const draft of drafts) {
    if ((secondPass.get(tabDisplayKey(draft.candidate)) ?? 0) >= 2) {
      draft.candidate = {
        ...draft.candidate,
        subtitle: qualify(`Pane ${draft.paneIndex}`, draft.candidate.subtitle)
      }
    }
  }
  return drafts.map((draft) => draft.candidate)
}
