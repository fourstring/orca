import { isValidHostTerminalTabId } from '../../workspace-layout/terminal-surfaces/terminal-tab-id'

const MAX_SURFACE_TAB_ID_LENGTH = 512

export function isWellFormedUtf16(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0
      if (next < 0xdc00 || next > 0xdfff) {
        return false
      }
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false
    }
  }
  return true
}

/** Use the host tab ID prefix for pane keys; web-surface IDs would decode as another tab. */
export function isAgentSessionSurfaceTabId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_SURFACE_TAB_ID_LENGTH &&
    !value.includes('\0') &&
    isWellFormedUtf16(value) &&
    isValidHostTerminalTabId(value)
  )
}
