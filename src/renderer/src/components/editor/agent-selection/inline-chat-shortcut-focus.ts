import type { Editor as TipTapEditor } from '@tiptap/react'
import { isImeOwnedKeyboardEvent } from '@/lib/text-input/ime/ime-composition-keyboard-event'

const MONACO_NON_TEXT_WIDGET_SELECTOR = [
  '.find-widget',
  '.monaco-findInput',
  '.rename-box',
  '.zone-widget',
  '.suggest-widget',
  '.parameter-hints-widget',
  '.monaco-hover',
  '.orca-diff-comment-popover',
  '.orca-diff-comment-card',
  '.markdown-annotation-controls',
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[role="combobox"]'
].join(', ')

const RICH_MARKDOWN_WIDGET_SELECTOR = [
  'input',
  'textarea',
  'select',
  'button',
  '.rich-markdown-search-bar',
  '.markdown-annotation-controls',
  '.markdown-annotation-composer',
  '.markdown-annotation-card',
  '.orca-diff-comment-popover',
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[role="combobox"]',
  '[role="searchbox"]'
].join(', ')

const MARKDOWN_PREVIEW_WIDGET_SELECTOR = [
  'input',
  'textarea',
  'select',
  'button',
  '[contenteditable=""]',
  '[contenteditable="true"]',
  '.markdown-preview-search',
  '.markdown-review-toolbar',
  '.markdown-annotation-controls',
  '.markdown-annotation-composer',
  '.markdown-annotation-card',
  '.markdown-annotation-note-stack',
  '.code-block-copy-btn',
  '[data-orca-export-hide]',
  '[data-markdown-preview-non-source]',
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[role="combobox"]',
  '[role="textbox"]',
  '[role="searchbox"]'
].join(', ')

function elementFromEventTarget(target: EventTarget | null): Element | null {
  if (target instanceof Element) {
    return target
  }
  if (target instanceof Node) {
    return target.parentElement
  }
  return null
}

/** Check if `element` or any ancestor strictly inside `boundary` (excluding `boundary`) matches `selector`. */
function matchesWithinBoundary(
  element: Element | null,
  boundary: Element,
  selector: string
): boolean {
  let current: Element | null = element
  while (current && current !== boundary) {
    if (current.matches(selector)) {
      return true
    }
    current = current.parentElement
  }
  return false
}

export function canDispatchMonacoInlineChatShortcut(
  editorInstance: { hasTextFocus: () => boolean },
  domNode: HTMLElement,
  event: KeyboardEvent
): boolean {
  if (event.repeat || isImeOwnedKeyboardEvent(event)) {
    return false
  }
  if (!editorInstance.hasTextFocus()) {
    return false
  }
  const targetElement = elementFromEventTarget(event.target)
  if (targetElement && !domNode.contains(targetElement)) {
    return false
  }
  if (matchesWithinBoundary(targetElement, domNode, MONACO_NON_TEXT_WIDGET_SELECTOR)) {
    return false
  }
  const activeElement = typeof document !== 'undefined' ? document.activeElement : null
  if (
    activeElement instanceof Element &&
    domNode.contains(activeElement) &&
    matchesWithinBoundary(activeElement, domNode, MONACO_NON_TEXT_WIDGET_SELECTOR)
  ) {
    return false
  }
  return true
}

export function canDispatchRichMarkdownInlineChatShortcut(
  editor: Pick<TipTapEditor, 'view'>,
  event: KeyboardEvent
): boolean {
  if (event.repeat || isImeOwnedKeyboardEvent(event) || editor.view.composing === true) {
    return false
  }
  const pmDom = editor.view.dom
  if (!pmDom) {
    return false
  }
  if (typeof editor.view.hasFocus === 'function' && !editor.view.hasFocus()) {
    return false
  }
  const activeElement = typeof document !== 'undefined' ? document.activeElement : null
  if (!(activeElement instanceof Node) || !pmDom.contains(activeElement)) {
    return false
  }
  const targetElement = elementFromEventTarget(event.target)
  if (targetElement && !pmDom.contains(targetElement)) {
    return false
  }
  if (matchesWithinBoundary(targetElement, pmDom, RICH_MARKDOWN_WIDGET_SELECTOR)) {
    return false
  }
  if (
    activeElement instanceof Element &&
    matchesWithinBoundary(activeElement, pmDom, RICH_MARKDOWN_WIDGET_SELECTOR)
  ) {
    return false
  }
  return true
}

export function canDispatchMarkdownPreviewInlineChatShortcut(
  root: HTMLElement,
  event: KeyboardEvent
): boolean {
  if (event.repeat || isImeOwnedKeyboardEvent(event)) {
    return false
  }
  const activeElement = typeof document !== 'undefined' ? document.activeElement : null
  if (!(activeElement instanceof Node) || !root.contains(activeElement)) {
    return false
  }
  const targetElement = elementFromEventTarget(event.target)
  if (targetElement && !root.contains(targetElement)) {
    return false
  }
  if (matchesWithinBoundary(targetElement, root, MARKDOWN_PREVIEW_WIDGET_SELECTOR)) {
    return false
  }
  if (
    activeElement instanceof Element &&
    matchesWithinBoundary(activeElement, root, MARKDOWN_PREVIEW_WIDGET_SELECTOR)
  ) {
    return false
  }
  return true
}
