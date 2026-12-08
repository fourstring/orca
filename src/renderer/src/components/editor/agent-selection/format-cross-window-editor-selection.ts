import { fencedCode } from '../contextual-copy/selection-copy'
import type { FormattedEditorSelectionPayload } from '../../../../../shared/multi-window/global-agent-directory-types'

// Strip invisible prompt-injection characters (control chars, bidi overrides, Unicode tags, BOM/zero-width)
// while preserving visible text, tabs, newlines, and valid emoji ZWJ sequences.
/* oxlint-disable no-control-regex, no-misleading-character-class -- intentional security stripping of invisible/control code points */
const ALWAYS_STRIPPED_PROMPT_CHARS =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u034F\u061C\u180E\u200B\u200E\u200F\u202A-\u202E\u2060-\u206F\uFEFF\uFFF0-\uFFFB\u{E0000}-\u{E01EF}]/gu
/* oxlint-enable no-control-regex, no-misleading-character-class */

function sanitizeCrossWindowSelectionText(raw: string): string {
  return raw
    .replace(/\r\n?|[\u2028\u2029]/g, '\n')
    .replace(ALWAYS_STRIPPED_PROMPT_CHARS, '')
    .replace(/(?<!\p{Extended_Pictographic})\u200D|\u200D(?!\p{Extended_Pictographic})/gu, '')
    .replace(/\u200C/g, '')
}

export const MAX_CROSS_WINDOW_SELECTION_BYTES = 256 * 1024

export type FormatCrossWindowEditorSelectionArgs = {
  selectedText: string
  relativeFilePath: string
  startLine: number
  endLine: number
  languageId?: string | null
  side?: 'original' | 'modified'
  sourceWorktreeId?: string | null
  executionHostId?: string | null
  maxBytes?: number
}

const SAFE_LANGUAGE_ID = /^[A-Za-z0-9-]+$/
const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8', { fatal: false })

function truncateUtf8Body(
  text: string,
  maxBytes: number
): { body: string; byteLength: number; truncated: boolean } {
  const bytes = utf8Encoder.encode(text)
  const cap = Number.isFinite(maxBytes)
    ? Math.max(0, Math.floor(maxBytes))
    : MAX_CROSS_WINDOW_SELECTION_BYTES
  if (bytes.byteLength <= cap) {
    return { body: text, byteLength: bytes.byteLength, truncated: false }
  }
  if (cap === 0) {
    return { body: '', byteLength: 0, truncated: true }
  }
  let end = cap
  // Step back past any UTF-8 continuation bytes (10xxxxxx) and their lead byte if a sequence straddles `cap`.
  if ((bytes[end] & 0xc0) === 0x80) {
    end -= 1
    while (end > 0 && (bytes[end] & 0xc0) === 0x80) {
      end -= 1
    }
  }
  const sliced = bytes.subarray(0, end)
  return {
    body: utf8Decoder.decode(sliced),
    byteLength: sliced.byteLength,
    truncated: true
  }
}

function formatSelectionHeader(args: {
  relativeFilePath: string
  startLine: number
  endLine: number
  side?: 'original' | 'modified'
}): string {
  const lineRange =
    args.startLine === args.endLine ? `L${args.startLine}` : `L${args.startLine}-L${args.endLine}`
  const location = `${args.relativeFilePath}:${lineRange}`
  return args.side === 'original' ? `(base) ${location}` : location
}

export function formatCrossWindowEditorSelection(
  args: FormatCrossWindowEditorSelectionArgs
): FormattedEditorSelectionPayload {
  const sanitizedText = sanitizeCrossWindowSelectionText(args.selectedText)
  const { body, byteLength, truncated } = truncateUtf8Body(
    sanitizedText,
    args.maxBytes ?? MAX_CROSS_WINDOW_SELECTION_BYTES
  )
  const header = formatSelectionHeader(args)
  const safeLanguage =
    typeof args.languageId === 'string' && SAFE_LANGUAGE_ID.test(args.languageId)
      ? args.languageId
      : ''
  const fenced = fencedCode(body, safeLanguage)
  const formattedPrompt = truncated
    ? `${header}\n${fenced}\n[...truncated at 256 KB]`
    : `${header}\n${fenced}`

  return {
    formattedPrompt,
    relativeFilePath: args.relativeFilePath,
    startLine: args.startLine,
    endLine: args.endLine,
    ...(args.side !== undefined ? { side: args.side } : {}),
    sourceWorktreeId: args.sourceWorktreeId ?? null,
    executionHostId: args.executionHostId ?? null,
    truncated,
    byteLength
  }
}
