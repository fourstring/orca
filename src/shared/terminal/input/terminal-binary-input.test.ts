import { describe, expect, it } from 'vitest'
import {
  decodeLatin1TerminalBytes,
  encodeLatin1TerminalBytes,
  isAsciiOnlyTerminalInput,
  isValidLatin1TerminalInput,
  resolvePtyWriteBytes
} from './terminal-binary-input'

describe('terminal-binary-input', () => {
  it('round-trips all 256 byte values without UTF-8 expansion', () => {
    const allBytes = Uint8Array.from({ length: 256 }, (_, index) => index)
    const latin1 = decodeLatin1TerminalBytes(allBytes)
    expect(latin1.length).toBe(256)
    expect(isValidLatin1TerminalInput(latin1)).toBe(true)
    expect(isAsciiOnlyTerminalInput(latin1)).toBe(false)
    expect(encodeLatin1TerminalBytes(latin1)).toEqual(allBytes)
  })

  it('rejects code units above 0xFF instead of silently truncating', () => {
    expect(isValidLatin1TerminalInput('\x1b[M \u0100!')).toBe(false)
    expect(encodeLatin1TerminalBytes('\x1b[M \u0100!')).toBeNull()
    expect(resolvePtyWriteBytes('\x1b[M \u0100!', 'latin1', 'linux')).toBeNull()
  })

  it('writes exact single octets for wide VT200 coordinates (96..223) on POSIX', () => {
    // Left click at col=100 (0x84), row=223 (0xFF)
    const report = `\x1b[M ${String.fromCharCode(100 + 32)}${String.fromCharCode(223 + 32)}`
    const linuxBytes = resolvePtyWriteBytes(report, 'latin1', 'linux')
    const macBytes = resolvePtyWriteBytes(report, 'latin1', 'darwin')
    const expected = Buffer.from([0x1b, 0x5b, 0x4d, 0x20, 0x84, 0xff])
    expect(linuxBytes).toEqual(expected)
    expect(macBytes).toEqual(expected)
  })

  it('passes ASCII-range VT200 reports (coords 1..95 including 0x7F) on Windows and drops high bytes', () => {
    const asciiCol95 = '\x1b[M \x7f\x7f'
    expect(resolvePtyWriteBytes(asciiCol95, 'latin1', 'win32')).toBe(asciiCol95)
    expect(resolvePtyWriteBytes(asciiCol95, 'latin1', 'linux')).toBe(asciiCol95)

    // Col=96 (0x80) cannot pass Windows ConPTY intact; returning null prevents leaking the trailing byte as a keystroke.
    const col96 = '\x1b[M \x80!'
    expect(resolvePtyWriteBytes(col96, 'latin1', 'win32')).toBeNull()
    // High button byte (aux button >= 0x80) is also blocked on Windows ConPTY.
    const highButton = '\x1b[M\xa0!!'
    expect(resolvePtyWriteBytes(highButton, 'latin1', 'win32')).toBeNull()
  })

  it('leaves utf8 writes untouched on every platform', () => {
    expect(resolvePtyWriteBytes('中文🚀', 'utf8', 'win32')).toBe('中文🚀')
    expect(resolvePtyWriteBytes('中文🚀', undefined, 'linux')).toBe('中文🚀')
  })
})
