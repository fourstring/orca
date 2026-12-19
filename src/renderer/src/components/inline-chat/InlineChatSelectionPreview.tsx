import { useId, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { detectLanguage } from '../../../../shared/editor-language/editor-language-detect'
import type { ResolvedInlineAnchor } from '../../../../shared/inline-chat/inline-chat-types'
import { getCodeFenceLanguageLabel } from '@/components/native-chat/markdown/code/code-fence-language-label'
import { NativeChatHighlightedCode } from '@/components/native-chat/markdown/code/NativeChatHighlightedCode'
import { NativeChatCopyButton } from '@/components/native-chat/messages/actions/NativeChatCopyButton'
import { useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import type { InlineChatFloatingWindowState } from '@/store/slices/inline-chat/store-types'
import { formatInlineChatLineRange } from './thread-tree'

const SHIKI_EXTENSION_OVERRIDES: Record<string, string> = {
  '.tsx': 'tsx',
  '.jsx': 'jsx',
  '.cts': 'typescript',
  '.mts': 'typescript',
  '.cjs': 'javascript',
  '.mjs': 'javascript',
  '.toml': 'toml',
  '.jsonc': 'jsonc',
  '.mdx': 'mdx',
  '.sol': 'solidity'
}

const SHIKI_LANGUAGE_ID_ALIASES: Record<string, string | null> = {
  plaintext: null,
  text: null,
  plain: null,
  ignore: null,
  typescriptreact: 'tsx',
  javascriptreact: 'jsx',
  shellscript: 'shell',
  dockercompose: 'yaml',
  sol: 'solidity'
}

function fileExtensionLower(filePath: string): string {
  const lastDot = filePath.lastIndexOf('.')
  const lastSep = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
  if (lastDot <= lastSep) {
    return ''
  }
  return filePath.slice(lastDot).toLowerCase()
}

function normalizeShikiLanguageId(raw: string | null | undefined): string | null {
  const key = raw?.trim().toLowerCase() ?? ''
  if (!key) {
    return null
  }
  if (Object.hasOwn(SHIKI_LANGUAGE_ID_ALIASES, key)) {
    return SHIKI_LANGUAGE_ID_ALIASES[key]
  }
  return key
}

/** Resolve a Shiki grammar language id from the editor's languageId and file path. */
export function resolveInlineChatSyntaxLanguage(
  filePath: string,
  languageId?: string | null
): string | null {
  // Prefer extension overrides where Shiki separates JSX/TOML/JSONC/MDX grammars that Monaco collapses.
  const extensionOverride = SHIKI_EXTENSION_OVERRIDES[fileExtensionLower(filePath)]
  if (extensionOverride) {
    return extensionOverride
  }
  const normalizedId = normalizeShikiLanguageId(languageId)
  if (normalizedId) {
    return normalizedId
  }
  return normalizeShikiLanguageId(detectLanguage(filePath))
}

export type InlineChatSelectionPreviewModel = {
  key: string
  filePath: string
  code: string
  language: string | null
  rangeLabel: string | null
}

export function resolveInlineChatSelectionPreviewModel({
  win,
  anchor,
  needsSelection
}: {
  win: InlineChatFloatingWindowState
  anchor: ResolvedInlineAnchor | null
  needsSelection: boolean
}): InlineChatSelectionPreviewModel | null {
  const filePath = win.mode === 'thread' ? (anchor?.anchorFilePath ?? win.filePath) : win.filePath
  const rawText = win.mode === 'thread' ? (anchor?.selectedRawText ?? '') : win.selectedRawText
  const visibleText =
    win.mode === 'thread' ? (anchor?.selectedVisibleText ?? null) : win.selectedVisibleText
  const isVisibleProse = typeof visibleText === 'string' && visibleText.length > 0
  const code = isVisibleProse ? visibleText : rawText
  if (!code.length) {
    return null
  }
  const range =
    win.mode === 'draft' && !win.existingAnchorId
      ? needsSelection
        ? null
        : win.range
      : anchor?.resolution.kind === 'anchored'
        ? {
            startLine: anchor.resolution.currentStartLine,
            endLine: anchor.resolution.currentEndLine
          }
        : (anchor?.originalRange ?? (win.mode === 'draft' && !needsSelection ? win.range : null))
  return {
    key:
      win.mode === 'thread'
        ? (anchor?.anchorId ?? win.anchorId)
        : (win.existingAnchorId ?? win.draftId),
    filePath,
    code,
    language: isVisibleProse
      ? null
      : resolveInlineChatSyntaxLanguage(filePath, win.mode === 'draft' ? win.languageId : null),
    rangeLabel: range ? formatInlineChatLineRange(range.startLine, range.endLine) : null
  }
}

function formatCompactSelectionPath(filePath: string): string {
  const segments = filePath.split(/[\\/]/).filter(Boolean)
  if (segments.length <= 2) {
    return filePath
  }
  return `…/${segments.slice(-2).join('/')}`
}

/** Shows the anchored editor selection by default in both draft and active thread views with Shiki syntax highlighting. */
export function InlineChatSelectionPreview({
  model,
  variant
}: {
  model: InlineChatSelectionPreviewModel
  variant: 'draft' | 'thread'
}): React.JSX.Element {
  const t = useTranslate()
  const contentId = useId()
  const [collapsedKey, setCollapsedKey] = useState<string | null>(null)
  const expanded = collapsedKey !== model.key
  const languageLabel = model.language ? getCodeFenceLanguageLabel(model.language) : null

  return (
    <section
      dir="ltr"
      data-slot="inline-chat-selection-preview"
      data-inline-chat-selection-variant={variant}
      className={cn(
        'min-w-0 overflow-hidden rounded-md border border-chat-code-border bg-chat-code-surface',
        variant === 'thread' ? 'mx-2.5 mt-2 shrink-0' : 'flex max-h-full flex-col'
      )}
    >
      <div
        className={cn(
          'flex h-7 min-w-0 shrink-0 items-center justify-between gap-1.5 px-2',
          expanded && 'border-b border-chat-code-border/60'
        )}
      >
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={contentId}
          onClick={() => setCollapsedKey(expanded ? model.key : null)}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-sm py-0.5 text-left text-chat-foreground-faint transition-colors hover:text-chat-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronDown
            className={cn(
              'size-3 shrink-0 transition-transform duration-150 motion-reduce:transition-none',
              !expanded && '-rotate-90'
            )}
            aria-hidden="true"
          />
          <span className="truncate font-mono text-2xs" title={model.filePath}>
            {formatCompactSelectionPath(model.filePath)}
          </span>
          {model.rangeLabel ? (
            <span className="shrink-0 font-mono text-2xs text-chat-foreground-faint/80">
              {model.rangeLabel}
            </span>
          ) : null}
        </button>
        <div className="flex shrink-0 items-center gap-1">
          {languageLabel ? (
            <span
              data-code-language={model.language ?? undefined}
              className="shrink-0 font-sans text-2xs text-chat-foreground-faint"
            >
              {languageLabel}
            </span>
          ) : null}
          <NativeChatCopyButton
            platformLineEndings
            text={model.code}
            label={t('components.native-chat.copyCode', 'Copy code')}
          />
        </div>
      </div>
      {expanded ? (
        <pre
          id={contentId}
          data-inline-chat-selection-code="true"
          className={cn(
            'scrollbar-sleek m-0 min-w-0 max-w-full overflow-auto px-2.5 py-2 font-mono text-chat-code text-chat-code-foreground',
            model.language ? 'whitespace-pre' : 'whitespace-pre-wrap break-words',
            variant === 'thread' ? 'max-h-[min(10rem,28cqh)]' : 'min-h-0 flex-1'
          )}
        >
          <code>
            {model.language ? (
              <NativeChatHighlightedCode code={model.code} language={model.language} />
            ) : (
              model.code
            )}
          </code>
        </pre>
      ) : null}
    </section>
  )
}
