import { normalizeMarkdownVisibleText } from '@/components/inline-chat/markdown/markdown-inline-anchor-mapper'
import { countNormalizedVisibleOccurrencesBefore } from './inline-chat-markdown-occurrence'
import {
  anchorRectFromDomRange,
  canOfferDomMarkdownPreviewInlineChatSelection,
  collectDomTextInScope,
  inspectDomMarkdownPreviewSelection,
  isCodeBlockDomElement
} from './inline-chat-markdown-preview-dom-inspection'
import { resolveMarkdownPreviewSourceCoordinates } from './inline-chat-markdown-preview-source-alignment'
import type { CapturedInlineChatSelection } from './inline-chat-monaco-selection-reader'

export { canOfferDomMarkdownPreviewInlineChatSelection }

export type ReadDomMarkdownPreviewInlineChatSelectionArgs = {
  readonly root: HTMLElement
  readonly content: string
  readonly relativePath: string
  readonly worktreeId: string | null
  readonly pointerPoint?: { readonly x: number; readonly y: number } | null
}

/** Read a Markdown Preview DOM selection and map it to exact 1-based source coordinates. */
export function readDomMarkdownPreviewInlineChatSelection(
  args: ReadDomMarkdownPreviewInlineChatSelectionArgs
): CapturedInlineChatSelection | null {
  const inspected = inspectDomMarkdownPreviewSelection(args.root, args.content)
  if (!inspected) {
    return null
  }
  const {
    domRange,
    bodyRoot,
    hasMarkdownBody,
    isVirtualizedPreview,
    isDisplayMathSelection,
    rawVisible,
    selectedVisibleText,
    normalizedNeedle,
    firstBlock,
    lastBlock,
    outerFirstBlock,
    outerLastBlock,
    virtualFirstBlockLines,
    virtualLastBlockLines,
    mdBlockStartLine,
    mdBlockEndLine
  } = inspected

  const beforeText = collectDomTextInScope(firstBlock.element, bodyRoot, hasMarkdownBody, {
    container: domRange.startContainer,
    offset: domRange.startOffset
  })
  const occurrence = countNormalizedVisibleOccurrencesBefore(
    beforeText,
    rawVisible,
    normalizedNeedle
  )
  const isSingleBlock = firstBlock.element === lastBlock.element
  const resolved = resolveMarkdownPreviewSourceCoordinates({
    content: args.content,
    isVirtualizedPreview,
    isDisplayMathSelection,
    selectedVisibleText,
    normalizedNeedle,
    occurrence,
    firstBlockLines: { startLine: firstBlock.startLine, endLine: firstBlock.endLine },
    lastBlockLines: { startLine: lastBlock.startLine, endLine: lastBlock.endLine },
    isSingleBlock,
    outerFirstLines: outerFirstBlock
      ? { startLine: outerFirstBlock.startLine, endLine: outerFirstBlock.endLine }
      : null,
    outerLastLines: outerLastBlock
      ? { startLine: outerLastBlock.startLine, endLine: outerLastBlock.endLine }
      : null,
    virtualFirstLines: virtualFirstBlockLines,
    virtualLastLines: virtualLastBlockLines,
    isCodeBlock: outerFirstBlock ? isCodeBlockDomElement(outerFirstBlock.element) : false,
    mdBlockStartLine,
    mdBlockEndLine,
    domBeforeNormalized: normalizeMarkdownVisibleText(beforeText),
    domFirstBlockNormalized: normalizeMarkdownVisibleText(
      collectDomTextInScope(firstBlock.element, bodyRoot, hasMarkdownBody)
    ),
    domLastBlockNormalized: !isSingleBlock
      ? normalizeMarkdownVisibleText(
          collectDomTextInScope(lastBlock.element, bodyRoot, hasMarkdownBody)
        )
      : null
  })
  if (!resolved) {
    return null
  }
  return {
    ...resolved,
    anchorRect: anchorRectFromDomRange(domRange, args.pointerPoint),
    languageId: 'markdown',
    relativePath: args.relativePath,
    worktreeId: args.worktreeId
  }
}
