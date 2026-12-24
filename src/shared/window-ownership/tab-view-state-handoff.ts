import type { WorkspaceIdentity } from './window-claim-types'
import { parseExactHostId } from './window-claim-codec'
import { getExecutionHostIdFromWorktreeHostIdentity } from '../worktree/host-qualified-identity'
import {
  TAB_VIEW_STATE_LIMITS,
  boundedInt,
  boundedString,
  isPlainRecord,
  sanitizeTabViewStateAnchor
} from './tab-view-state-anchor-sanitizer'
import type {
  PendingViewStateQueryRequest,
  PendingViewStateQueryTab,
  TabViewStateDiffStyle,
  TabViewStateHandoffEntryV1,
  TabViewStateHandoffV1,
  TabViewStateKind,
  TabViewStateMode,
  TabViewStateRef,
  TabViewStateSettlement,
  TabViewStateSnapshotV1
} from './tab-view-state-handoff-types'

export * from './tab-view-state-handoff-types'
export { TAB_VIEW_STATE_LIMITS } from './tab-view-state-anchor-sanitizer'

const VALID_KINDS: ReadonlySet<string> = new Set<TabViewStateKind>([
  'code',
  'diff',
  'changes',
  'combined-diff',
  'markdown-preview',
  'markdown-rich'
])

const VALID_MODES: ReadonlySet<string> = new Set<TabViewStateMode>([
  'edit',
  'changes',
  'diff',
  'combined-diff',
  'markdown-preview',
  'markdown-rich',
  'markdown-source'
])

function parseWorkspaceIdentity(value: unknown): WorkspaceIdentity | undefined {
  const raw = boundedString(value, TAB_VIEW_STATE_LIMITS.maxIdLength)
  if (!raw || !raw.includes('|')) {
    return undefined
  }
  const hostId = getExecutionHostIdFromWorktreeHostIdentity(raw)
  if (!hostId || parseExactHostId(hostId) === null) {
    return undefined
  }
  const sep = raw.indexOf('|')
  if (sep <= 0 || sep >= raw.length - 1) {
    return undefined
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: validated hostId|workspaceKey identity.
  return raw as WorkspaceIdentity
}

function utf8ByteLength(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code < 0x80) {
      bytes += 1
    } else if (code < 0x800) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      bytes += 4
      i += 1
    } else {
      bytes += 3
    }
  }
  return bytes
}

function sanitizeDiffStyle(value: unknown): TabViewStateDiffStyle | undefined {
  return value === 'inline' || value === 'side-by-side' ? value : undefined
}

function sanitizeRef(raw: unknown): TabViewStateRef | undefined {
  if (!isPlainRecord(raw)) {
    return undefined
  }
  const display = parseWorkspaceIdentity(raw.display)
  const tabId = boundedString(raw.tabId, TAB_VIEW_STATE_LIMITS.maxIdLength)
  const entityId = boundedString(raw.entityId, TAB_VIEW_STATE_LIMITS.maxIdLength)
  const kind = typeof raw.kind === 'string' && VALID_KINDS.has(raw.kind) ? raw.kind : undefined
  const contentKey = boundedString(raw.contentKey, TAB_VIEW_STATE_LIMITS.maxContentKeyLength)
  if (!display || !tabId || !entityId || !kind || !contentKey) {
    return undefined
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: validated against VALID_KINDS.
  return { display, tabId, entityId, kind: kind as TabViewStateKind, contentKey }
}

/** Whitelist-copy and size-bound a single snapshot; returns null if malformed or oversized. */
export function sanitizeTabViewStateSnapshot(raw: unknown): TabViewStateSnapshotV1 | null {
  if (!isPlainRecord(raw)) {
    return null
  }
  const ref = sanitizeRef(raw.ref)
  const mode = typeof raw.mode === 'string' && VALID_MODES.has(raw.mode) ? raw.mode : undefined
  if (!ref || !mode) {
    return null
  }
  const contentVersion = boundedString(
    raw.contentVersion,
    TAB_VIEW_STATE_LIMITS.maxContentVersionLength
  )
  const diffStyle = sanitizeDiffStyle(raw.diffStyle)
  const anchor = sanitizeTabViewStateAnchor(raw.anchor)
  if (
    anchor === undefined &&
    diffStyle === undefined &&
    mode !== 'edit' &&
    mode !== 'changes' &&
    mode !== 'markdown-preview' &&
    mode !== 'markdown-rich' &&
    mode !== 'markdown-source'
  ) {
    return null
  }
  const snapshot: TabViewStateSnapshotV1 = {
    ref,
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: validated against VALID_MODES.
    mode: mode as TabViewStateMode,
    ...(contentVersion !== undefined ? { contentVersion } : {}),
    ...(diffStyle !== undefined ? { diffStyle } : {}),
    ...(anchor !== undefined ? { anchor } : {})
  }
  if (utf8ByteLength(JSON.stringify(snapshot)) > TAB_VIEW_STATE_LIMITS.maxEntryBytes) {
    return null
  }
  return snapshot
}

/** Sanitize and bound release view snapshots, skipping invalid or over-budget entries without failing release. */
export function sanitizeTabViewStateSnapshots(raw: unknown): TabViewStateSnapshotV1[] {
  if (!Array.isArray(raw)) {
    return []
  }
  const out: TabViewStateSnapshotV1[] = []
  const seen = new Set<string>()
  let totalBytes = 2
  for (const item of raw) {
    if (out.length >= TAB_VIEW_STATE_LIMITS.maxEntriesPerRelease) {
      break
    }
    const clean = sanitizeTabViewStateSnapshot(item)
    if (!clean) {
      continue
    }
    const dedupeKey = `${clean.ref.display}\0${clean.ref.tabId}`
    if (seen.has(dedupeKey)) {
      continue
    }
    const bytes = utf8ByteLength(JSON.stringify(clean)) + (out.length > 0 ? 1 : 0)
    if (totalBytes + bytes > TAB_VIEW_STATE_LIMITS.maxTotalBytes) {
      continue
    }
    seen.add(dedupeKey)
    totalBytes += bytes
    out.push(clean)
  }
  return out
}

export function isTabViewStateSnapshot(value: unknown): value is TabViewStateSnapshotV1 {
  return sanitizeTabViewStateSnapshot(value) !== null
}

export function parseTabViewStateHandoff(raw: unknown): TabViewStateHandoffV1 | null {
  if (!isPlainRecord(raw) || raw.v !== 1) {
    return null
  }
  const transferId = boundedString(raw.transferId, TAB_VIEW_STATE_LIMITS.maxIdLength)
  const seq = boundedInt(raw.seq, 1, Number.MAX_SAFE_INTEGER)
  const fromDoc = boundedString(raw.fromDoc, TAB_VIEW_STATE_LIMITS.maxIdLength)
  const toDoc = boundedString(raw.toDoc, TAB_VIEW_STATE_LIMITS.maxIdLength)
  if (!transferId || seq === undefined || !fromDoc || !toDoc || !Array.isArray(raw.workspaces)) {
    return null
  }
  const workspaces: WorkspaceIdentity[] = []
  for (const item of raw.workspaces) {
    const ws = parseWorkspaceIdentity(item)
    if (!ws) {
      return null
    }
    if (!workspaces.includes(ws)) {
      workspaces.push(ws)
    }
  }
  if (!Array.isArray(raw.entries)) {
    return null
  }
  const entries: TabViewStateHandoffEntryV1[] = []
  let totalBytes = 0
  for (const item of raw.entries) {
    if (entries.length >= TAB_VIEW_STATE_LIMITS.maxEntriesPerRelease || !isPlainRecord(item)) {
      continue
    }
    const handoffSeq = boundedInt(item.handoffSeq, 1, Number.MAX_SAFE_INTEGER)
    const clean = sanitizeTabViewStateSnapshot(item)
    if (handoffSeq === undefined || !clean) {
      continue
    }
    const entry: TabViewStateHandoffEntryV1 = { ...clean, handoffSeq }
    const bytes = utf8ByteLength(JSON.stringify(entry))
    if (totalBytes + bytes > TAB_VIEW_STATE_LIMITS.maxTotalBytes) {
      continue
    }
    totalBytes += bytes
    entries.push(entry)
  }
  if (entries.length === 0) {
    return null
  }
  return { v: 1, transferId, seq, fromDoc, toDoc, workspaces, entries }
}

export function isTabViewStateHandoff(value: unknown): value is TabViewStateHandoffV1 {
  return parseTabViewStateHandoff(value) !== null
}

export function parseTabViewStateSettlement(raw: unknown): TabViewStateSettlement | null {
  if (!isPlainRecord(raw)) {
    return null
  }
  const transferId = boundedString(raw.transferId, TAB_VIEW_STATE_LIMITS.maxIdLength)
  const seq = boundedInt(raw.seq, 1, Number.MAX_SAFE_INTEGER)
  const display = parseWorkspaceIdentity(raw.display)
  const tabId = boundedString(raw.tabId, TAB_VIEW_STATE_LIMITS.maxIdLength)
  const outcome =
    raw.outcome === 'consumed' || raw.outcome === 'discarded' ? raw.outcome : undefined
  if (!transferId || seq === undefined || !display || !tabId || !outcome) {
    return null
  }
  return { transferId, seq, display, tabId, outcome }
}

export function isTabViewStateSettlement(value: unknown): value is TabViewStateSettlement {
  return parseTabViewStateSettlement(value) !== null
}

export function parsePendingViewStateQueryRequest(
  raw: unknown
): PendingViewStateQueryRequest | null {
  if (!isPlainRecord(raw) || !Array.isArray(raw.tabs)) {
    return null
  }
  const tabs: PendingViewStateQueryTab[] = []
  const seen = new Set<string>()
  for (const item of raw.tabs) {
    if (tabs.length >= TAB_VIEW_STATE_LIMITS.maxQueryTabs) {
      break
    }
    if (!isPlainRecord(item)) {
      continue
    }
    const display = parseWorkspaceIdentity(item.display)
    const tabId = boundedString(item.tabId, TAB_VIEW_STATE_LIMITS.maxIdLength)
    if (!display || !tabId) {
      continue
    }
    const key = `${display}\0${tabId}`
    if (!seen.has(key)) {
      seen.add(key)
      tabs.push({ display, tabId })
    }
  }
  return { tabs }
}
