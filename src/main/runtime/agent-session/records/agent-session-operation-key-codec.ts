const UTF8_DECODER = new TextDecoder()

/** Node's node:sqlite truncates TEXT at embedded NUL bytes; read CAST(operation_key AS BLOB) as UTF-8. */
export function decodeSqliteOperationKey(value: unknown): string | null {
  if (value instanceof Uint8Array) {
    return UTF8_DECODER.decode(value)
  }
  return typeof value === 'string' ? value : null
}
