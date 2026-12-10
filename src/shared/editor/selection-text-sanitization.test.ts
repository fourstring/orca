import { expect, it } from 'vitest'
import {
  fencedCode,
  sanitizeCrossWindowSelectionText,
  truncateUtf8Body
} from './selection-text-sanitization'

it('strips invisible prompt-injection characters while preserving visible text and emoji ZWJ sequences', () => {
  const sanitized = sanitizeCrossWindowSelectionText(
    '\u200Bconst\u202E code = "ok"\r\nnext\u2028line\u2029\u{E0061}\uFEFF\t👩‍💻\u200Da\u200C'
  )

  expect(sanitized).toBe('const code = "ok"\nnext\nline\n\t👩‍💻a')
})

it('truncates multi-byte UTF-8 text cleanly without splitting characters at small and 256 KB caps', () => {
  const smallCap = truncateUtf8Body('a中中中', 8)
  expect(smallCap).toEqual({ body: 'a中中', byteLength: 7, truncated: true })
  expect(smallCap.body.includes('\uFFFD')).toBe(false)

  const emojiCap = truncateUtf8Body('😀😀', 6)
  expect(emojiCap).toEqual({ body: '😀', byteLength: 4, truncated: true })
  expect(emojiCap.body.includes('\uFFFD')).toBe(false)

  const zeroCap = truncateUtf8Body('abc', 0)
  expect(zeroCap).toEqual({ body: '', byteLength: 0, truncated: true })

  // 2 bytes ('aa') + 87,381 * 3 bytes = 262,145 bytes; byte 262,144 lands inside the last 3-byte char.
  const hugeText = `aa${'中'.repeat(87381)}`
  const defaultCap = truncateUtf8Body(hugeText, 256 * 1024)
  expect(defaultCap.truncated).toBe(true)
  expect(defaultCap.byteLength).toBe(262142)
  expect(defaultCap.byteLength).toBeLessThanOrEqual(262144)
  expect(defaultCap.body.includes('\uFFFD')).toBe(false)
})

it('chooses a code fence longer than any backtick run and blocks unsafe language info strings', () => {
  expect(fencedCode('const x = ```\n  `````indented`````\n```', 'typescript')).toBe(
    '``````typescript\nconst x = ```\n  `````indented`````\n```\n``````'
  )

  expect(fencedCode('plain code', 'ts\n```malicious')).toBe('```\nplain code\n```')
  expect(fencedCode('plain code', 'ts```evil')).toBe('```\nplain code\n```')
})
