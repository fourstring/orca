import { diffArrays } from 'diff'
import {
  readGitHubCalloutKind,
  type GitHubCalloutKind
} from '../../../../../shared/github/markdown/github-callouts'
import type { MarkdownBlockKind, MarkdownSourceBlock, ProseMirrorBlockDescriptor } from './blocks'
import { normalizeMarkdownVisibleText } from './markdown-source-coordinates'

type Kind = MarkdownBlockKind | 'list' | 'unknown'
const kinds = new Map<string, Kind>()
function registerKind(kind: Kind, aliases = ''): void {
  kinds.set(kind, kind)
  if (aliases) {
    for (const alias of aliases.split(' ')) {
      kinds.set(alias, kind)
    }
  }
}
registerKind('heading', 'h1 h2 h3 h4 h5 h6')
registerKind('paragraph', 'p')
registerKind('blockquote', 'callout')
registerKind('bullet-list', 'bulletlist ul')
registerKind('ordered-list', 'orderedlist ol')
registerKind('task-list', 'tasklist')
registerKind('list')
registerKind('code', 'codeblock code-block pre')
registerKind('table')
registerKind('thematic-break', 'horizontalrule thematicbreak hr')
registerKind('math', 'blockmath')
registerKind('html', 'rawmarkdownhtmlblock details orcadetails')
registerKind('footnote-definition', 'footnotedefinition')

export function normalizeProseMirrorBlockKind(rawKind: string): Kind {
  return kinds.get(rawKind.trim().toLowerCase()) ?? 'unknown'
}

export type MarkdownBlockAlignmentPair = {
  readonly sourceBlockIndex: number
  readonly pmBlockIndex: number
}
export type MarkdownProseMirrorBlockAlignment = {
  readonly sourceToPm: readonly (number | null)[]
  readonly pmToSource: readonly (number | null)[]
  readonly pairs: readonly MarkdownBlockAlignmentPair[]
}

type Item = {
  source: boolean
  index: number
  kind: Kind
  text: string
  level?: number
  callout?: GitHubCalloutKind
}
type Pair = [source: number, pm: number]
const lists = new Set<Kind>(['bullet-list', 'ordered-list', 'task-list'])
function stripCallout(text: string, expected?: GitHubCalloutKind) {
  const match = /^\[!([a-z]+)\](?:\s+|$)/i.exec(text)
  const kind = match && readGitHubCalloutKind(match[1].toLowerCase())
  return match && kind && (!expected || expected === kind) ? text.slice(match[0].length) : null
}
function stripRefs(text: string) {
  return text.includes('[^')
    ? normalizeMarkdownVisibleText(text.replace(/\[\^[^\]\s]+\]/g, ''))
    : text
}
function stripDefinition(text: string) {
  const match = /^\[\^[^\]\s]+\]:\s*/.exec(text)
  return match ? text.slice(match[0].length) : null
}
function matches(left: Item, right: Item): boolean {
  const source = left.source ? left : right
  const pm = left.source ? right : left
  const { kind, level, callout, text } = source
  const sameText = (other: string | null) =>
    other !== null && (text === other || stripRefs(text) === stripRefs(other))
  if (kind === 'footnote-definition' && pm.kind === 'paragraph') {
    return sameText(stripDefinition(pm.text))
  }
  if (
    kind !== pm.kind &&
    !(kind === 'list' && lists.has(pm.kind)) &&
    !(pm.kind === 'list' && lists.has(kind))
  ) {
    return false
  }
  if (kind === 'heading' && level !== undefined && pm.level !== undefined && level !== pm.level) {
    return false
  }
  return sameText(pm.text) || (!!callout && sameText(stripCallout(pm.text, callout)))
}

function canonicalKey({ source, kind, text }: Item): string {
  const definition = !source && kind === 'paragraph' ? stripDefinition(text) : null
  if (definition !== null) {
    return `footnote-definition\0${stripRefs(definition)}`
  }
  const base = kind === 'blockquote' ? (stripCallout(text) ?? text) : text
  return `${lists.has(kind) ? 'list' : kind}\0${stripRefs(base)}`
}

function uniqueIndices(items: Item[]) {
  const indices = new Map<string, number>()
  items.forEach((item, index) => {
    const key = canonicalKey(item)
    indices.set(key, indices.has(key) ? -1 : index)
  })
  return indices
}

function uniqueLis(source: Item[], pm: Item[]): Pair[] {
  const targets = uniqueIndices(pm)
  const candidates: Pair[] = []
  const tails: number[] = []
  const prev: number[] = []
  for (const [key, index] of uniqueIndices(source)) {
    const target = targets.get(key) ?? -1
    if (index < 0 || target < 0 || !matches(source[index], pm[target])) {
      continue
    }
    let low = 0
    let high = tails.length
    while (low < high) {
      const mid = (low + high) >> 1
      if (candidates[tails[mid]][1] < target) {
        low = mid + 1
      } else {
        high = mid
      }
    }
    prev.push(tails[low - 1] ?? -1)
    tails[low] = candidates.length
    candidates.push([index, target])
  }
  const pairs: Pair[] = []
  for (let cursor = tails.at(-1) ?? -1; cursor !== -1; cursor = prev[cursor]) {
    pairs.push(candidates[cursor])
  }
  return pairs.toReversed()
}

function alignItems(source: Item[], pm: Item[]): Pair[] {
  const pairs: Pair[] = []
  const limit = Math.min(source.length, pm.length)
  let prefix = 0
  while (prefix < limit && matches(source[prefix], pm[prefix])) {
    pairs.push([prefix, prefix])
    prefix++
  }
  let suffix = 0
  while (suffix < limit - prefix && matches(source.at(-1 - suffix)!, pm.at(-1 - suffix)!)) {
    suffix++
  }
  if (prefix + suffix < limit) {
    const before = source.slice(prefix, source.length - suffix)
    const after = pm.slice(prefix, pm.length - suffix)
    const changes = diffArrays(before, after, { comparator: matches, maxEditLength: 512 })
    if (changes) {
      let from = prefix
      let to = prefix
      for (const change of changes) {
        const count = change.count ?? change.value.length
        if (!change.added && !change.removed) {
          for (let offset = 0; offset < count; offset++) {
            pairs.push([from + offset, to + offset])
          }
        }
        if (!change.added) {
          from += count
        }
        if (!change.removed) {
          to += count
        }
      }
    } else {
      for (const [from, to] of uniqueLis(before, after)) {
        pairs.push([prefix + from, prefix + to])
      }
    }
  }
  for (let remaining = suffix; remaining > 0; remaining--) {
    pairs.push([source.length - remaining, pm.length - remaining])
  }
  return pairs
}

function htmlRun(pm: Item[], start: number, limit: number, target: string) {
  for (let first = start; first < limit; first++) {
    if (pm[first].kind !== 'html') {
      continue
    }
    const parts: string[] = []
    let content: number | undefined
    for (let last = first; last < limit; last++) {
      if (pm[last].text) {
        parts.push(pm[last].text)
        content ??= last
      }
      const combined = stripRefs(parts.join(' '))
      if (combined.length > target.length) {
        break
      }
      if (combined === target && last > first) {
        const next = last + 1
        const closing = next < limit && pm[next].kind === 'html' && !pm[next].text
        return { index: content ?? first, next: closing ? next + 1 : next }
      }
    }
  }
  return null
}

export function alignMarkdownBlocksWithProseMirror(
  sourceBlocks: readonly MarkdownSourceBlock[],
  pmBlocks: readonly ProseMirrorBlockDescriptor[]
): MarkdownProseMirrorBlockAlignment {
  const source: Item[] = sourceBlocks.map((block, index) => ({
    source: true,
    index,
    kind: block.kind,
    level: block.headingLevel,
    callout: block.calloutKind,
    text: block.normalizedVisibleText
  }))
  const pm: Item[] = []
  pmBlocks.forEach((block, index) => {
    if (block.isSyntheticTrailingParagraph || block.isEmpty) {
      return
    }
    const kind = normalizeProseMirrorBlockKind(block.kind)
    const text = normalizeMarkdownVisibleText(block.visibleText)
    if (block.isEmpty !== false && kind === 'paragraph' && !text) {
      return
    }
    pm.push({ source: false, index, kind, text, level: block.headingLevel })
  })
  const sourceToPm: (number | null)[] = sourceBlocks.map(() => null)
  const pmToSource: (number | null)[] = pmBlocks.map(() => null)
  const pairs: MarkdownBlockAlignmentPair[] = []
  const add = (sourceBlockIndex: number, pmIndex: number) => {
    const pmBlockIndex = pm[pmIndex].index
    pairs.push({ sourceBlockIndex, pmBlockIndex })
    sourceToPm[sourceBlockIndex] = pmBlockIndex
    pmToSource[pmBlockIndex] = sourceBlockIndex
  }
  let nextSource = 0
  let nextPm = 0
  const aligned = alignItems(source, pm)
  aligned.push([source.length, pm.length])
  for (const [from, to] of aligned) {
    for (let index = nextSource; index < from; index++) {
      const block = source[index]
      if (block.kind !== 'html' || !block.text) {
        continue
      }
      const run = htmlRun(pm, nextPm, to, stripRefs(block.text))
      if (run) {
        add(index, run.index)
        nextPm = run.next
      }
    }
    if (from < source.length) {
      add(from, to)
    }
    nextSource = from + 1
    nextPm = to + 1
  }
  return { sourceToPm, pmToSource, pairs }
}
