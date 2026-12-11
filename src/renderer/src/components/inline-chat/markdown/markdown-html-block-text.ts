import {
  isMarkdownWhitespaceCode,
  normalizeMarkdownVisibleText
} from './markdown-source-coordinates'

const BASIC_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' '
}

const BASIC_ENTITY_RE = /&(?:#[xX]([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([a-zA-Z]+));/g

export function isNonRenderedHtmlComment(value: string): boolean {
  let index = 0
  while (index < value.length) {
    while (index < value.length && isMarkdownWhitespaceCode(value.charCodeAt(index))) {
      index += 1
    }
    if (index >= value.length) {
      return true
    }
    if (!value.startsWith('<!--', index)) {
      return false
    }
    const closeIndex = value.indexOf('-->', index + 4)
    if (closeIndex === -1) {
      return true
    }
    index = closeIndex + 3
  }
  return true
}

function decodeBasicHtmlEntities(value: string): string {
  if (!value.includes('&')) {
    return value
  }
  return value.replace(BASIC_ENTITY_RE, (full, hex?: string, dec?: string, named?: string) => {
    if (hex !== undefined || dec !== undefined) {
      const cp = hex !== undefined ? Number.parseInt(hex, 16) : Number.parseInt(dec!, 10)
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full
    }
    return named ? (BASIC_HTML_ENTITIES[named.toLowerCase()] ?? full) : full
  })
}

/** Linear-time comment and tag stripping for HTML blocks (immune to unclosed-comment ReDoS). */
export function extractHtmlBlockVisibleText(rawHtml: string): string {
  const parts: string[] = []
  let pos = 0

  while (pos < rawHtml.length) {
    const ltIdx = rawHtml.indexOf('<', pos)
    if (ltIdx === -1) {
      parts.push(rawHtml.slice(pos))
      break
    }
    if (ltIdx > pos) {
      parts.push(rawHtml.slice(pos, ltIdx))
    }
    if (rawHtml.startsWith('<!--', ltIdx)) {
      const closeComment = rawHtml.indexOf('-->', ltIdx + 4)
      if (closeComment === -1) {
        break
      }
      parts.push(' ')
      pos = closeComment + 3
      continue
    }
    const gtIdx = rawHtml.indexOf('>', ltIdx + 1)
    if (gtIdx === -1) {
      parts.push(rawHtml.slice(ltIdx))
      break
    }
    parts.push(' ')
    pos = gtIdx + 1
  }

  return normalizeMarkdownVisibleText(decodeBasicHtmlEntities(parts.join('')))
}

function isTagNameBoundary(value: string, index: number): boolean {
  if (index >= value.length) {
    return true
  }
  const ch = value.charAt(index)
  return ch === '>' || ch === '/' || isMarkdownWhitespaceCode(ch.charCodeAt(0))
}

/** Counts net `<details>` nesting change (`<details ...>` => +1, `</details>` => -1), ignoring comments. */
export function countDetailsTagNestingDelta(rawHtml: string): number {
  let delta = 0
  let pos = 0
  while (pos < rawHtml.length) {
    const ltIdx = rawHtml.indexOf('<', pos)
    if (ltIdx === -1) {
      break
    }
    if (rawHtml.startsWith('<!--', ltIdx)) {
      const closeComment = rawHtml.indexOf('-->', ltIdx + 4)
      if (closeComment === -1) {
        break
      }
      pos = closeComment + 3
      continue
    }
    const gtIdx = rawHtml.indexOf('>', ltIdx + 1)
    if (gtIdx === -1) {
      break
    }
    const head = rawHtml.slice(ltIdx, Math.min(gtIdx + 1, ltIdx + 12)).toLowerCase()
    if (head.startsWith('<details') && isTagNameBoundary(rawHtml, ltIdx + 8)) {
      delta += 1
    } else if (head.startsWith('</details') && isTagNameBoundary(rawHtml, ltIdx + 9)) {
      delta -= 1
    }
    pos = gtIdx + 1
  }
  return delta
}

export function findClosingDetailsNodeIndex(
  children: readonly { readonly type: string; readonly value?: string }[],
  openIndex: number,
  initialDelta: number
): number {
  let depth = initialDelta
  for (let idx = openIndex + 1; idx < children.length; idx += 1) {
    const candidate = children[idx]
    if (candidate.type === 'html') {
      depth += countDetailsTagNestingDelta(candidate.value ?? '')
      if (depth <= 0) {
        return idx
      }
    }
  }
  return -1
}
