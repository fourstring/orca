import { describe, expect, it } from 'vitest'
import {
  isValidGitCommitSha,
  isValidInlineChatRelativePath,
  MAX_INLINE_CHAT_RELATIVE_PATH_LENGTH,
  normalizeInlineChatRelativePath,
  validateInlineChatRelativePath
} from './inline-chat-path-validation'

describe('isValidGitCommitSha', () => {
  it('accepts 40-char SHA-1 and 64-char SHA-256 lowercase hex digests', () => {
    expect(isValidGitCommitSha('a'.repeat(40))).toBe(true)
    expect(isValidGitCommitSha('0123456789abcdef'.repeat(4))).toBe(true)
  })

  it('rejects uppercase, short, oversized, and revision expression inputs', () => {
    const invalid = [
      '',
      'a'.repeat(39),
      'a'.repeat(65),
      'A'.repeat(40),
      `${'a'.repeat(39)}g`,
      'HEAD',
      'HEAD~1',
      `${'a'.repeat(40)}^{commit}`,
      ` ${'a'.repeat(40)}`
    ]
    for (const candidate of invalid) {
      expect(isValidGitCommitSha(candidate)).toBe(false)
    }
  })
})

describe('validateInlineChatRelativePath', () => {
  it('accepts valid POSIX relative paths including colon and leading-hyphen filenames', () => {
    const accepted = [
      ':foo',
      'dir/:bar',
      'foo:bar.ts',
      '-x',
      '--flag.ts',
      'dir/-file.ts',
      'src/a/b.ts',
      '.github/workflows/ci.yml',
      'src/.../..hidden'
    ]
    for (const candidate of accepted) {
      expect(validateInlineChatRelativePath(candidate)).toEqual({ ok: true, path: candidate })
      expect(isValidInlineChatRelativePath(candidate)).toBe(true)
      expect(normalizeInlineChatRelativePath(candidate)).toBe(candidate)
    }
  })

  it('rejects unsafe characters, traversal segments, backslashes, absolute paths, drive roots, and UNC paths', () => {
    const rejected: [string, string][] = [
      ['', 'empty'],
      ['a'.repeat(MAX_INLINE_CHAT_RELATIVE_PATH_LENGTH + 1), 'too-long'],
      ['src/a\0b.ts', 'control-character'],
      ['src/a\rb.ts', 'control-character'],
      ['src/a\nb.ts', 'control-character'],
      ['src/a\x1fb.ts', 'control-character'],
      ['C:\\foo', 'windows-drive-path'],
      ['C:foo', 'windows-drive-path'],
      ['d:/bar/baz.ts', 'windows-drive-path'],
      ['/etc/passwd', 'absolute-path'],
      ['//server/share', 'absolute-path'],
      ['\\\\server\\share', 'absolute-path'],
      ['src\\a.ts', 'backslash'],
      ['.', 'invalid-segment'],
      ['..', 'invalid-segment'],
      ['./src/a.ts', 'invalid-segment'],
      ['src/./a.ts', 'invalid-segment'],
      ['src/../a.ts', 'invalid-segment'],
      ['src/..', 'invalid-segment'],
      ['src//a.ts', 'invalid-segment'],
      ['src/a/', 'invalid-segment']
    ]

    for (const [candidate, expectedCode] of rejected) {
      const result = validateInlineChatRelativePath(candidate)
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.code).toBe(expectedCode)
      }
      expect(isValidInlineChatRelativePath(candidate)).toBe(false)
      expect(() => normalizeInlineChatRelativePath(candidate)).toThrow()
    }
  })
})
