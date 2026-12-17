import { useEffect, useRef, type RefObject } from 'react'
import type { Editor } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import type { RichMarkdownEditorProps as EditorProps } from '../../editor/rich-markdown/instance/rich-markdown-editor-props'
import { getRichMarkdownSerializationDocument } from '../../editor/rich-markdown/schema/rich-markdown-trailing-paragraph'
import {
  createRichMarkdownVisibleTextMap,
  getRichMarkdownSelectionVisibleText
} from '../../editor/rich-markdown/review/rich-markdown-visible-text-map'
import { getInlineChatRevealRange } from '../inline-chat-reveal-contract'
import {
  alignMarkdownBlocksWithProseMirror,
  parseMarkdownSourceDocument,
  readProseMirrorTopLevelBlockDescriptors,
  normalizeMarkdownVisibleText,
  projectSourceRangeToMarkdownAnchor,
  type MarkdownSourceAnchorProjection
} from '../markdown/markdown-inline-anchor-mapper'
import { buildNormalizedVisibleTextMap } from '../markdown/markdown-source-coordinates'
import { findNthNormalizedOccurrence } from '../markdown/markdown-visible-stream-matching'
import {
  useMarkdownBadges,
  mountMarkdownBadges,
  registerMarkdownReveal,
  useMarkdownRail,
  type MarkdownChatProps,
  type MarkdownRail,
  type MarkdownBadgeGroups
} from '../markdown/rail'

export type RichMarkdownEditorProps = EditorProps & MarkdownChatProps & { baselineContent?: string }

export function buildRichMarkdownAgentSelectionOptions(
  props: RichMarkdownEditorProps,
  review: { readonly markdownSourceLineOffsetRef: { readonly current: number } },
  markdownSource: string,
  pending: {
    readonly flushPendingSerialization: () => boolean
    readonly serializeTimerRef: { readonly current: number | null }
  }
) {
  return {
    filePath: props.filePath,
    worktreeId: props.worktreeId,
    viewStateId: props.viewStateId,
    markdownAnnotationFilePath: props.markdownAnnotationFilePath,
    review,
    markdownSource,
    flushPendingEdit: () => !pending.flushPendingSerialization(),
    hasPendingEdit: () => pending.serializeTimerRef.current !== null,
    requireProvenLiveDraft: props.inlineChatRequireProvenLiveDraft,
    inlineChat: {
      fileId: props.fileId,
      runtimeEnvironmentId: props.runtimeEnvironmentId,
      baselineText: props.baselineContent ?? null,
      disabled: props.inlineChatDisabled === true
    }
  }
}

function mapSourceAnchorToRichMarkdown(
  doc: Editor['state']['doc'],
  from: number,
  to: number,
  projection: MarkdownSourceAnchorProjection,
  expected: string
) {
  if (!projection.selectedVisibleText || projection.requiresBlockBorderFallback) {
    return null
  }
  const { text, segments } = createRichMarkdownVisibleTextMap(doc, from, to)
  const visible = buildNormalizedVisibleTextMap(
    text,
    segments.map((segment) => ({
      visibleStart: segment.visibleFrom,
      visibleEnd: segment.visibleTo,
      sourceStart: segment.from,
      sourceEnd: segment.to,
      kind: segment.kind === 'text' ? 'text' : segment.kind === 'separator' ? 'break' : 'atom'
    }))
  )
  const needle = normalizeMarkdownVisibleText(projection.selectedVisibleText)
  const prefix = visible.text.length - expected.length
  if (!visible.text.endsWith(expected)) {
    return null
  }
  const index = findNthNormalizedOccurrence(expected, needle, projection.visibleTextOccurrence ?? 0)
  if (index === -1) {
    return null
  }
  const selection = {
    from: visible.chars[prefix + index].sourceStart,
    to: visible.chars[prefix + index + needle.length - 1].sourceEnd
  }
  return normalizeMarkdownVisibleText(getRichMarkdownSelectionVisibleText({ doc, selection })) ===
    needle
    ? selection
    : null
}

function snapshotDocument(editor: Editor, source: string) {
  return {
    editor,
    source,
    doc: editor.state.doc,
    serialized: getRichMarkdownSerializationDocument(editor)
  }
}

function decorationsForDocument(
  { editor, source, doc, serialized }: ReturnType<typeof snapshotDocument>,
  rail: MarkdownRail
) {
  const parsed = parseMarkdownSourceDocument(source)
  const descriptors = readProseMirrorTopLevelBlockDescriptors(editor, doc, serialized)
  const { sourceToPm } = alignMarkdownBlocksWithProseMirror(parsed.blocks, descriptors)
  const offsets: number[] = []
  doc.forEach((_block, offset) => offsets.push(offset))
  const decorations: Decoration[] = []
  const groups = new Map<number, MarkdownRail['anchors'][number][]>()
  const borders = new Map<number, boolean>()
  const positions = new Map<string, number>()
  for (const anchor of rail.anchors) {
    const range = getInlineChatRevealRange(anchor)
    const projection = projectSourceRangeToMarkdownAnchor(parsed, range)
    if (!projection) {
      continue
    }
    const mismatch =
      anchor.selectedVisibleText &&
      normalizeMarkdownVisibleText(anchor.selectedVisibleText) !==
        normalizeMarkdownVisibleText(projection.selectedVisibleText ?? '')
    const active = anchor.anchorId === rail.activeAnchorId
    for (const blockIndex of projection.blockIndices) {
      const index = sourceToPm[blockIndex]
      if (index == null) {
        continue
      }
      const block = parsed.blocks[blockIndex]
      const from = offsets[index]
      const to = from + doc.child(index).nodeSize
      const part =
        projection.blockIndices.length === 1
          ? projection
          : projectSourceRangeToMarkdownAnchor(parsed, {
              startLine: Math.max(block.startLine, range.startLine),
              startCol: range.startLine >= block.startLine ? range.startCol : 1,
              endLine: Math.min(block.endLine, range.endLine),
              endCol:
                range.endLine <= block.endLine
                  ? range.endCol
                  : parsed.lineIndex.lines[block.endLine - 1].length + 1
            })
      const inline =
        !mismatch &&
        part &&
        mapSourceAnchorToRichMarkdown(doc, from, to, part, block.normalizedVisibleText)
      if (inline) {
        decorations.push(
          Decoration.inline(inline.from, inline.to, {
            class: active ? 'inline-chat-anchor-highlight-active' : 'inline-chat-anchor-highlight'
          })
        )
      } else {
        borders.set(index, active || !!borders.get(index))
      }
      if (!positions.has(anchor.anchorId)) {
        positions.set(anchor.anchorId, inline ? inline.from : from)
        const group = groups.get(from) ?? []
        group.push(anchor)
        groups.set(from, group)
      }
    }
  }
  for (const [index, active] of borders) {
    const from = offsets[index]
    decorations.push(
      Decoration.node(from, from + doc.child(index).nodeSize, {
        'data-inline-chat-block-anchor': active ? 'active' : 'anchored'
      })
    )
  }
  const matches = (current: typeof doc) =>
    current.eq(doc) ||
    current.eq(serialized) ||
    (current.childCount === serialized.childCount + 1 &&
      current.lastChild?.type.name === 'paragraph' &&
      !current.lastChild.content.size &&
      current.content
        .cut(0, current.content.size - current.lastChild.nodeSize)
        .eq(serialized.content))
  return { set: DecorationSet.create(doc, decorations), groups, positions, matches }
}

export function installRichMarkdownAnchors(
  editor: Editor,
  root: HTMLElement,
  source: string,
  rail: MarkdownRail,
  pending: RefObject<number | null>,
  sharedBadges?: ReturnType<typeof mountMarkdownBadges> | null,
  verified?: ReturnType<typeof snapshotDocument> | null
) {
  const key = new PluginKey('inline-chat-anchors')
  const badges = sharedBadges ?? mountMarkdownBadges(root)
  const snapshot = pending.current === null ? snapshotDocument(editor, source) : verified
  const mapped =
    snapshot?.editor === editor && snapshot.source === source
      ? decorationsForDocument(snapshot, rail)
      : null
  const plugin = new Plugin({
    key,
    props: { decorations: (state) => (mapped?.matches(state.doc) ? mapped.set : null) }
  })
  editor.registerPlugin(plugin)
  let previous: Editor['state']['doc'] | undefined
  const refresh = () => {
    if (previous === editor.state.doc) {
      return
    }
    previous = editor.state.doc
    const targets: MarkdownBadgeGroups = new Map()
    if (mapped?.matches(previous)) {
      for (const [position, anchors] of mapped.groups) {
        const block = editor.view.nodeDOM(position)
        if (block instanceof HTMLElement) {
          targets.set(block, anchors)
        }
      }
    }
    badges.sync(editor.view.dom, targets, rail)
  }
  refresh()
  editor.on('transaction', refresh)
  const dispose = registerMarkdownReveal(rail, ({ anchor }) => {
    const pos = mapped?.positions.get(anchor.anchorId)
    if (pos === undefined || editor.isDestroyed || !mapped?.matches(editor.state.doc)) {
      return false
    }
    const node = editor.view.nodeDOM(pos) ?? editor.view.domAtPos(pos).node
    const element = node instanceof HTMLElement ? node : node.parentElement
    element?.scrollIntoView({ block: 'center', inline: 'nearest' })
    return !!element
  })
  return () => {
    dispose()
    if (!sharedBadges) {
      badges.dispose()
    }
    editor.off('transaction', refresh)
    if (!editor.isDestroyed) {
      editor.unregisterPlugin(key)
    }
  }
}

export function useRichMarkdownInlineChatAnchors(
  editor: Editor | null,
  rootRef: RefObject<HTMLElement | null>,
  props: RichMarkdownEditorProps,
  pending: RefObject<number | null>
) {
  const source = props.markdownReviewContent ?? props.content
  const verified = useRef<ReturnType<typeof snapshotDocument> | null>(null)
  const rail = useMarkdownRail({
    fileId: props.fileId,
    viewStateId: props.viewStateId,
    worktreeId: props.worktreeId,
    relativePath: props.markdownAnnotationFilePath ?? '',
    runtimeEnvironmentId: props.runtimeEnvironmentId,
    surfaceKind: 'rich-markdown',
    disabled: props.inlineChatDisabled || !editor,
    baselineText: props.baselineContent,
    liveText: source
  })
  const badges = useMarkdownBadges(rootRef, rail.anchors.length > 0)
  useEffect(() => {
    const root = rootRef.current
    if (!editor || editor.isDestroyed || !root) {
      return
    }
    if (pending.current === null) {
      verified.current = snapshotDocument(editor, source)
    }
    if (rail.anchors.length) {
      return installRichMarkdownAnchors(
        editor,
        root,
        source,
        rail,
        pending,
        badges.current,
        verified.current
      )
    }
    return undefined
  }, [editor, rootRef, source, rail, pending, badges])
}
