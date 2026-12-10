/**
 * How string code units map to PTY bytes:
 * - `'utf8'` (default): text and ASCII escape sequences encoded as UTF-8.
 * - `'latin1'`: raw 8-bit octets from xterm.js `onBinary` (X10/VT200 default mouse reports),
 *   where each UTF-16 code unit `0x00..0xFF` represents one raw byte.
 */
export type TerminalInputEncoding = 'utf8' | 'latin1'

export type OptionalLatin1Arg = readonly ['latin1'?]

export function optionalLatin1Arg(encoding?: TerminalInputEncoding): OptionalLatin1Arg {
  return encoding === 'latin1' ? ['latin1'] : []
}

export function isTerminalInputEncoding(value: unknown): value is TerminalInputEncoding {
  return value === 'utf8' || value === 'latin1'
}

export function isValidLatin1TerminalInput(data: string): boolean {
  for (let i = 0; i < data.length; i += 1) {
    if (data.charCodeAt(i) > 0xff) {
      return false
    }
  }
  return true
}

export function isAsciiOnlyTerminalInput(data: string): boolean {
  for (let i = 0; i < data.length; i += 1) {
    if (data.charCodeAt(i) > 0x7f) {
      return false
    }
  }
  return true
}

/** Encodes a Latin-1 byte string to raw octets; returns null if any code unit exceeds 0xFF. */
export function encodeLatin1TerminalBytes(data: string): Uint8Array | null {
  const bytes = new Uint8Array(data.length)
  for (let i = 0; i < data.length; i += 1) {
    const code = data.charCodeAt(i)
    if (code > 0xff) {
      return null
    }
    bytes[i] = code
  }
  return bytes
}

const DECODE_CHUNK_BYTES = 0x8000

/** Decodes raw octets into a Latin-1 JS string preserving one byte per code unit (0x00..0xFF). */
export function decodeLatin1TerminalBytes(bytes: Uint8Array): string {
  if (bytes.length === 0) {
    return ''
  }
  if (bytes.length <= DECODE_CHUNK_BYTES) {
    return String.fromCharCode(...bytes)
  }
  let out = ''
  for (let offset = 0; offset < bytes.length; offset += DECODE_CHUNK_BYTES) {
    const slice = bytes.subarray(offset, Math.min(bytes.length, offset + DECODE_CHUNK_BYTES))
    out += String.fromCharCode(...slice)
  }
  return out
}

/**
 * Resolves the exact payload to write to an OS PTY master.
 * Returns `null` when a `'latin1'` write cannot be delivered verbatim on this host (invalid code unit > 0xFF,
 * or high byte 0x80..0xFF on Windows ConPTY, which decodes input as UTF-8 and would corrupt the packet / leak keys).
 */
export function resolvePtyWriteBytes(
  data: string,
  encoding: TerminalInputEncoding | undefined,
  platform: NodeJS.Platform = process.platform
): string | Buffer | null {
  if (encoding !== 'latin1') {
    return data
  }
  if (!isValidLatin1TerminalInput(data)) {
    return null
  }
  // ASCII bytes (0x00..0x7F) are identical in UTF-8 and Latin-1 and pass Windows ConPTY intact.
  if (isAsciiOnlyTerminalInput(data)) {
    return data
  }
  // ConPTY UTF-8-decodes its input pipe: raw 0x80..0xFF becomes U+FFFD (EF BF BD) and UTF-8 expands to 2 bytes.
  if (platform === 'win32') {
    return null
  }
  return Buffer.from(data, 'latin1')
}

export function writtenTerminalInputBytes(
  data: string,
  encoding: TerminalInputEncoding | undefined,
  platform: NodeJS.Platform = process.platform
): number {
  if (encoding === 'latin1') {
    return resolvePtyWriteBytes(data, 'latin1', platform) === null ? 0 : data.length
  }
  return Buffer.byteLength(data, 'utf8')
}
