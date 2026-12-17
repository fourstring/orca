import { describe, expect, it } from 'vitest'
import {
  doesInlineChatDisplayedContentMatchSource,
  doesInlineChatSelectionMatchBufferText,
  doesInlineChatSelectionMatchLines,
  hasBareCarriageReturn,
  isValidGitCommitSha,
  isValidInlineChatRelativePath,
  MAX_INLINE_CHAT_RELATIVE_PATH_LENGTH,
  normalizeInlineChatContent,
  normalizeInlineChatRelativePath,
  stripLeadingUtf8Bom,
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

describe('inline-chat content normalization, bare CR detection, and BOM selection offsets', () => {
  it('normalizes only CRLF pairs and preserves lone CR and UTF-8 BOM', () => {
    expect(normalizeInlineChatContent('a\r\nb\r\n')).toBe('a\nb\n')
    expect(normalizeInlineChatContent('foo stable\rfoo other\n')).toBe('foo stable\rfoo other\n')
    expect(normalizeInlineChatContent('foo\r\r\n')).toBe('foo\r\n')
    expect(normalizeInlineChatContent('tail\r')).toBe('tail\r')
    expect(normalizeInlineChatContent('\uFEFFheader\r\nfoo\r\n')).toBe('\uFEFFheader\nfoo\n')

    expect(hasBareCarriageReturn('a\nb\n')).toBe(false)
    expect(hasBareCarriageReturn('a\r\nb\r\n')).toBe(false)
    expect(hasBareCarriageReturn('\uFEFFheader\r\nfoo\n')).toBe(false)
    expect(hasBareCarriageReturn('foo stable\rfoo other\n')).toBe(true)
    expect(hasBareCarriageReturn('foo\r\r\n')).toBe(true)
    expect(hasBareCarriageReturn('tail\r')).toBe(true)

    expect(doesInlineChatDisplayedContentMatchSource('foo\nbar\n', 'foo\r\nbar\r\n')).toBe(true)
    expect(
      doesInlineChatDisplayedContentMatchSource(
        '\uFEFFheader\nfoo other\n',
        '\uFEFFheader\r\nfoo other\r\n'
      )
    ).toBe(true)
    expect(
      doesInlineChatDisplayedContentMatchSource('header\nfoo other\n', '\uFEFFheader\nfoo other\n')
    ).toBe(false)
    expect(
      doesInlineChatDisplayedContentMatchSource(
        'foo stable\nfoo other\n',
        'foo stable\rfoo other\n'
      )
    ).toBe(false)
    expect(
      doesInlineChatDisplayedContentMatchSource(
        'foo stable\rfoo other\n',
        'foo stable\rfoo other\n'
      )
    ).toBe(false)
  })

  it('accounts for Monaco hidden file-start BOM on line 1 while rejecting off-by-one raw offsets', () => {
    const bomFile = '\uFEFFheader\nfoo other\n'
    expect(
      doesInlineChatSelectionMatchBufferText(
        bomFile,
        { startLine: 2, startCol: 1, endLine: 2, endCol: 4 },
        'foo'
      )
    ).toBe(true)
    expect(
      doesInlineChatSelectionMatchBufferText(
        bomFile,
        { startLine: 1, startCol: 1, endLine: 1, endCol: 7 },
        'header'
      )
    ).toBe(true)
    expect(
      doesInlineChatSelectionMatchBufferText(
        bomFile,
        { startLine: 1, startCol: 2, endLine: 1, endCol: 5 },
        'ead'
      )
    ).toBe(true)
    expect(
      doesInlineChatSelectionMatchBufferText(
        bomFile,
        { startLine: 1, startCol: 1, endLine: 2, endCol: 4 },
        'header\nfoo'
      )
    ).toBe(true)
    // Raw-index column shift or including the hidden BOM fails closed.
    expect(
      doesInlineChatSelectionMatchBufferText(
        bomFile,
        { startLine: 1, startCol: 2, endLine: 1, endCol: 8 },
        'header'
      )
    ).toBe(false)
    expect(
      doesInlineChatSelectionMatchBufferText(
        bomFile,
        { startLine: 1, startCol: 1, endLine: 1, endCol: 8 },
        '\uFEFFheader'
      )
    ).toBe(false)
    // Only a single file-start BOM is hidden; double BOM and non-line-1 U+FEFF remain visible.
    expect(
      doesInlineChatSelectionMatchBufferText(
        '\uFEFF\uFEFFheader\n',
        { startLine: 1, startCol: 1, endLine: 1, endCol: 8 },
        '\uFEFFheader'
      )
    ).toBe(true)
    expect(
      doesInlineChatSelectionMatchLines(
        ['\uFEFFmid'],
        { startLine: 1, startCol: 1, endLine: 1, endCol: 5 },
        '\uFEFFmid',
        false
      )
    ).toBe(true)
    expect(
      doesInlineChatSelectionMatchLines(
        ['\uFEFFmid'],
        { startLine: 1, startCol: 1, endLine: 1, endCol: 4 },
        'mid',
        false
      )
    ).toBe(false)
  })

  it('strips at most one leading UTF-8 BOM without altering interior or trailing BOMs', () => {
    expect(stripLeadingUtf8Bom('')).toBe('')
    expect(stripLeadingUtf8Bom('header\n')).toBe('header\n')
    expect(stripLeadingUtf8Bom('\uFEFFheader\n')).toBe('header\n')
    expect(stripLeadingUtf8Bom('\uFEFF\uFEFFheader\n')).toBe('\uFEFFheader\n')
    expect(stripLeadingUtf8Bom('\uFEFF\nfoo\n')).toBe('\nfoo\n')
    expect(stripLeadingUtf8Bom('a\uFEFFb\n')).toBe('a\uFEFFb\n')
  })

  it('preserves literal line-1 U+FEFF on BOM-less Monaco dirty buffers when stripLeadingBom is false', () => {
    const cleanDoubleBom = '\uFEFF\uFEFFfoo bar\nline2\n'
    const dirtyDoubleBom = '\uFEFFfoo bar\nline2-edit\n'
    expect(
      doesInlineChatSelectionMatchBufferText(
        cleanDoubleBom,
        { startLine: 1, startCol: 2, endLine: 1, endCol: 5 },
        'foo'
      )
    ).toBe(true)
    expect(
      doesInlineChatSelectionMatchBufferText(
        cleanDoubleBom,
        { startLine: 1, startCol: 1, endLine: 1, endCol: 4 },
        'foo'
      )
    ).toBe(false)
    expect(
      doesInlineChatSelectionMatchBufferText(
        dirtyDoubleBom,
        { startLine: 1, startCol: 2, endLine: 1, endCol: 5 },
        'foo',
        false
      )
    ).toBe(true)
    expect(
      doesInlineChatSelectionMatchBufferText(
        dirtyDoubleBom,
        { startLine: 1, startCol: 1, endLine: 1, endCol: 5 },
        '\uFEFFfoo',
        false
      )
    ).toBe(true)
    expect(
      doesInlineChatSelectionMatchBufferText(
        dirtyDoubleBom,
        { startLine: 1, startCol: 1, endLine: 1, endCol: 4 },
        'foo',
        false
      )
    ).toBe(false)
    expect(
      doesInlineChatSelectionMatchLines(
        ['\uFEFFfoo bar'],
        { startLine: 1, startCol: 2, endLine: 1, endCol: 5 },
        'foo',
        false
      )
    ).toBe(true)
    expect(
      doesInlineChatSelectionMatchLines(
        ['\uFEFFfoo bar'],
        { startLine: 1, startCol: 1, endLine: 1, endCol: 4 },
        'foo',
        false
      )
    ).toBe(false)
  })
})
