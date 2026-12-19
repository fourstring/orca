export const LSP_FILE_CHANGE_TYPE = {
  Created: 1,
  Changed: 2,
  Deleted: 3
} as const

export type LspFileChangeType = 1 | 2 | 3

export const LSP_WATCH_KIND = {
  Create: 1,
  Change: 2,
  Delete: 4,
  All: 7
} as const

const REGEX_META_CHARS = '.+^$()|\\'

export function fileChangeTypeToWatchKindBit(changeType: LspFileChangeType): number {
  switch (changeType) {
    case LSP_FILE_CHANGE_TYPE.Created:
      return LSP_WATCH_KIND.Create
    case LSP_FILE_CHANGE_TYPE.Changed:
      return LSP_WATCH_KIND.Change
    case LSP_FILE_CHANGE_TYPE.Deleted:
      return LSP_WATCH_KIND.Delete
  }
}

export function isIgnoredLspWatchedPath(filePath: string): boolean {
  const segments = filePath.replace(/\\/g, '/').split('/')
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]
    if (segment.startsWith('.__orca_lsp_rev_') || segment.startsWith('.orca-lsp-tx-')) {
      return true
    }
    if (segment === '.git') {
      const next = segments[index + 1]
      if (next === 'objects' || next === 'index.lock') {
        return true
      }
    }
  }
  return false
}

function compileGlobBody(glob: string): string {
  let pattern = ''
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i]
    if (ch === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        pattern += '(?:.*/)?'
        i += 2
      } else {
        pattern += '.*'
        i += 1
      }
    } else if (ch === '*') {
      pattern += '[^/]*'
    } else if (ch === '?') {
      pattern += '[^/]'
    } else if (ch === '[') {
      const close = glob.indexOf(']', i + 1)
      if (close > i + 1) {
        const body = glob.slice(i + 1, close)
        const negated = body.startsWith('!') || body.startsWith('^')
        const chars = (negated ? body.slice(1) : body).replace(/\\/g, '\\\\')
        pattern += `[${negated ? '^' : ''}${chars}]`
        i = close
      } else {
        pattern += '\\['
      }
    } else if (ch === '{') {
      const close = glob.indexOf('}', i + 1)
      if (close !== -1) {
        const alternatives = glob
          .slice(i + 1, close)
          .split(',')
          .map((part) => compileGlobBody(part))
        pattern += `(?:${alternatives.join('|')})`
        i = close
      } else {
        pattern += '\\{'
      }
    } else if (ch === ']' || ch === '}' || REGEX_META_CHARS.includes(ch)) {
      pattern += `\\${ch}`
    } else {
      pattern += ch
    }
  }
  return pattern
}

export function compileWatchedGlobRegExp(
  glob: string,
  options?: { caseInsensitive?: boolean }
): RegExp {
  const normalized = glob.replace(/\\/g, '/').replace(/^\.\//, '')
  return new RegExp(`^${compileGlobBody(normalized)}$`, options?.caseInsensitive ? 'i' : '')
}
