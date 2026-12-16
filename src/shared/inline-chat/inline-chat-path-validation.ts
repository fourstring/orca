import { splitNormalizedLines } from './git-hunk-line-mapper'
import type { InlineChatLineRange } from './inline-chat-types'

export const MAX_INLINE_CHAT_RELATIVE_PATH_LENGTH = 4096

const GIT_COMMIT_SHA_RE = /^[0-9a-f]{40,64}$/
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/

export type InlineChatPathValidationErrorCode =
  | 'empty'
  | 'too-long'
  | 'control-character'
  | 'windows-drive-path'
  | 'absolute-path'
  | 'backslash'
  | 'invalid-segment'

export type InlineChatPathValidationResult =
  | { ok: true; path: string }
  | { ok: false; code: InlineChatPathValidationErrorCode; message: string }

export function isValidGitCommitSha(value: string): boolean {
  return GIT_COMMIT_SHA_RE.test(value)
}

export function normalizeInlineChatContent(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

function containsControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) {
      return true
    }
  }
  return false
}

export function validateInlineChatRelativePath(input: string): InlineChatPathValidationResult {
  if (input.length === 0) {
    return { ok: false, code: 'empty', message: 'Relative path must not be empty' }
  }
  if (input.length > MAX_INLINE_CHAT_RELATIVE_PATH_LENGTH) {
    return {
      ok: false,
      code: 'too-long',
      message: `Relative path exceeds ${MAX_INLINE_CHAT_RELATIVE_PATH_LENGTH} characters`
    }
  }
  if (containsControlChar(input)) {
    return {
      ok: false,
      code: 'control-character',
      message: 'Relative path must not contain NUL, newlines, or control characters'
    }
  }
  if (WINDOWS_DRIVE_PREFIX_RE.test(input)) {
    return {
      ok: false,
      code: 'windows-drive-path',
      message: 'Relative path must not start with a Windows drive prefix'
    }
  }
  if (input.startsWith('/') || input.startsWith('\\\\')) {
    return {
      ok: false,
      code: 'absolute-path',
      message: 'Relative path must not be an absolute or UNC path'
    }
  }
  if (input.includes('\\')) {
    return {
      ok: false,
      code: 'backslash',
      message: 'Relative path must use POSIX "/" separators without backslashes'
    }
  }
  const segments = input.split('/')
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      return {
        ok: false,
        code: 'invalid-segment',
        message: 'Relative path must not contain empty, ".", or ".." segments'
      }
    }
  }
  return { ok: true, path: input }
}

export function isValidInlineChatRelativePath(input: string): boolean {
  return validateInlineChatRelativePath(input).ok
}

export function normalizeInlineChatRelativePath(input: string): string {
  const result = validateInlineChatRelativePath(input)
  if (!result.ok) {
    throw new Error(result.message)
  }
  return result.path
}

export function doesInlineChatSelectionMatchLines(
  lines: readonly string[],
  range: InlineChatLineRange,
  selectedRawText: string
): boolean {
  const { startLine, startCol, endLine, endCol } = range
  if (
    ![startLine, startCol, endLine, endCol].every(Number.isInteger) ||
    startLine < 1 ||
    endLine < startLine ||
    endLine > lines.length ||
    startCol < 1 ||
    endCol < 1 ||
    (startLine === endLine && endCol <= startCol) ||
    startCol - 1 > lines[startLine - 1].length ||
    endCol - 1 > lines[endLine - 1].length
  ) {
    return false
  }
  const selected = selectedRawText.replaceAll('\r\n', '\n').split('\n')
  if (selected.length !== endLine - startLine + 1) {
    return false
  }
  return selected.every((text, offset) => {
    const line = startLine + offset
    return (
      text ===
      lines[line - 1].slice(
        line === startLine ? startCol - 1 : 0,
        line === endLine ? endCol - 1 : undefined
      )
    )
  })
}

export function doesInlineChatSelectionMatchBufferText(
  bufferText: string,
  range: InlineChatLineRange,
  selectedRawText: string
): boolean {
  return doesInlineChatSelectionMatchLines(splitNormalizedLines(bufferText), range, selectedRawText)
}
