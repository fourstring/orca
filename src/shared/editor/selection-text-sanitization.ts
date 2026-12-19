// Strip invisible prompt-injection characters (control chars, bidi overrides, Unicode tags, BOM/zero-width)
// while preserving visible text, tabs, newlines, and valid emoji ZWJ sequences.
/* oxlint-disable no-control-regex, no-misleading-character-class -- intentional security stripping of invisible/control code points */
const ALWAYS_STRIPPED_PROMPT_CHARS =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u034F\u061C\u180E\u200B\u200E\u200F\u202A-\u202E\u2060-\u206F\uFEFF\uFFF0-\uFFFB\u{E0000}-\u{E01EF}]/gu
/* oxlint-enable no-control-regex, no-misleading-character-class */

const DEFAULT_MAX_UTF8_BODY_BYTES = 256 * 1024
const UNSAFE_FENCE_LANGUAGE_CHARS = /[`\r\n\u2028\u2029]/

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8', { fatal: false })

export type TruncatedUtf8Body = {
  body: string
  byteLength: number
  truncated: boolean
}

export function sanitizeCrossWindowSelectionText(raw: string): string {
  return raw
    .replace(/\r\n?|[\u2028\u2029]/g, '\n')
    .replace(ALWAYS_STRIPPED_PROMPT_CHARS, '')
    .replace(/(?<!\p{Extended_Pictographic})\u200D|\u200D(?!\p{Extended_Pictographic})/gu, '')
    .replace(/\u200C/g, '')
}

export function truncateUtf8Body(text: string, maxBytes: number): TruncatedUtf8Body {
  const bytes = utf8Encoder.encode(text)
  const cap = Number.isFinite(maxBytes)
    ? Math.max(0, Math.floor(maxBytes))
    : DEFAULT_MAX_UTF8_BODY_BYTES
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

/** A fence longer than any backtick run in the text, so the text can't close it. */
export function fencedCode(text: string, language = ''): string {
  let longest = 0
  for (const run of text.matchAll(/`+/g)) {
    longest = Math.max(longest, run[0].length)
  }
  const fence = '`'.repeat(Math.max(3, longest + 1))
  const safeLanguage = UNSAFE_FENCE_LANGUAGE_CHARS.test(language) ? '' : language.trim()
  return `${fence}${safeLanguage}\n${text.replace(/\r?\n$/, '')}\n${fence}`
}
