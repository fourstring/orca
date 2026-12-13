import { getWrittenContentDiskSignature } from '../../../../shared/file-write/disk-baseline-signature'
import type { InlineChatViewTarget } from '../../../../shared/inline-chat/inline-chat-types'
import type {
  DiffContentTargetFreshness,
  FileContentTargetFreshness
} from '@/components/editor/diff/monaco-view/diff-viewer-props'
import type {
  DiffContent,
  FileContent
} from '@/components/editor/loading/editor-panel-content-types'
import type { MarkdownRenderState } from '@/components/editor/markdown/render-mode/markdown-render-mode'
import type { MarkdownViewMode, OpenFile } from '@/store/slices/editor/types/open-file'
import type { InlineChatSurfaceKind } from '@/store/slices/inline-chat/inline-chat-store-types'
import {
  resolveInlineChatDiffBaselineText,
  resolveInlineChatFileBaselineText
} from './inline-chat-buffer-projection'
import { encodeInlineChatBaselineDescriptor } from './inline-chat-drawer-load-coordinator'

type CachedContentSignature = {
  readonly text: string
  readonly signature: string
}

export type InlineChatDrawerBaselineKeyCache = {
  primary?: CachedContentSignature
  original?: CachedContentSignature
}

type WeakObjectSignatureSlot = {
  primary?: CachedContentSignature
  original?: CachedContentSignature
}

// WeakMap keyed on the loaded FileContent/DiffContent object: released immediately on reload or close.
const signatureBySourceObject = new WeakMap<object, WeakObjectSignatureSlot>()

function resolveMemoizedContentSignature(args: {
  readonly text: string
  readonly slot: 'primary' | 'original'
  readonly cache?: InlineChatDrawerBaselineKeyCache
  readonly sourceObject?: object
}): string {
  const { text, slot, cache, sourceObject } = args
  const localHit = cache?.[slot]
  if (localHit && localHit.text === text) {
    return localHit.signature
  }
  const objectSlot = sourceObject ? signatureBySourceObject.get(sourceObject) : undefined
  const objectHit = objectSlot?.[slot]
  if (objectHit && objectHit.text === text) {
    if (cache) {
      cache[slot] = objectHit
    }
    return objectHit.signature
  }
  const computed: CachedContentSignature = {
    text,
    signature: getWrittenContentDiskSignature(text)
  }
  if (cache) {
    cache[slot] = computed
  }
  if (sourceObject) {
    const nextSlot = objectSlot ?? {}
    nextSlot[slot] = computed
    if (!objectSlot) {
      signatureBySourceObject.set(sourceObject, nextSlot)
    }
  }
  return computed.signature
}

/**
 * Memoize mutable baseline descriptor hashing against `(viewTarget.kind, baselineText, diskSignature)`
 * without retaining large strings globally or rehashing disk text on live draft keystrokes.
 */
export function computeMemoizedMutableInlineChatBaselineKey(args: {
  readonly viewTarget: InlineChatViewTarget
  readonly baselineText: string | null
  readonly diskSignature: string | undefined
  readonly slot: 'primary' | 'original'
  readonly cache?: InlineChatDrawerBaselineKeyCache
  readonly sourceObject?: object
}): string | null {
  const { viewTarget, baselineText, diskSignature, slot, cache, sourceObject } = args
  if (viewTarget.kind === 'working-tree' || viewTarget.kind === 'folder') {
    const contentSig =
      baselineText !== null
        ? resolveMemoizedContentSignature({ text: baselineText, slot, cache, sourceObject })
        : null
    return encodeInlineChatBaselineDescriptor(diskSignature, contentSig)
  }
  if (viewTarget.kind === 'index' && baselineText !== null) {
    return resolveMemoizedContentSignature({ text: baselineText, slot, cache, sourceObject })
  }
  return null
}

export function resolveDrawerTargetBaselines(args: {
  readonly activeFile: OpenFile
  readonly isChangesMode: boolean
  readonly primaryViewTarget: InlineChatViewTarget
  readonly originalViewTarget: InlineChatViewTarget | null
  readonly primaryLiveText: string | undefined
  readonly trustedFileContent: FileContent | undefined
  readonly trustedDiffContent: Extract<DiffContent, { kind: 'text' }> | undefined
  readonly modifiedBaselineTrusted: boolean
  readonly chosenModifiedBaselineText?: string | null
  readonly originalStale: boolean
  readonly baselineCache?: InlineChatDrawerBaselineKeyCache
}): {
  readonly isWritablePrimaryTarget: boolean
  readonly baselineText: string | null
  readonly liveText: string | undefined
  readonly primaryBaselineKey: string | null
  readonly originalBaselineKey: string | null
} {
  const {
    activeFile,
    isChangesMode,
    primaryViewTarget,
    originalViewTarget,
    primaryLiveText,
    trustedFileContent,
    trustedDiffContent,
    modifiedBaselineTrusted,
    chosenModifiedBaselineText,
    originalStale,
    baselineCache
  } = args

  const isWritablePrimaryTarget =
    primaryViewTarget.kind === 'working-tree' || primaryViewTarget.kind === 'folder'
  let baselineText: string | null = null
  let baselineSourceObject: object | undefined
  let liveText: string | undefined = undefined

  if (isWritablePrimaryTarget) {
    if (activeFile.mode === 'diff') {
      if (trustedDiffContent && modifiedBaselineTrusted) {
        baselineText = resolveInlineChatDiffBaselineText(trustedDiffContent, 'modified')
        baselineSourceObject = trustedDiffContent
      }
    } else if (isChangesMode) {
      if (modifiedBaselineTrusted) {
        const chosen = chosenModifiedBaselineText ?? null
        if (chosen !== null) {
          baselineText = chosen
          baselineSourceObject =
            trustedDiffContent && chosen === trustedDiffContent.modifiedContent
              ? trustedDiffContent
              : trustedFileContent
        }
      }
    } else {
      baselineText = resolveInlineChatFileBaselineText(trustedFileContent)
      baselineSourceObject = trustedFileContent
    }
    liveText = primaryLiveText
  }

  const primaryIndexText =
    primaryViewTarget.kind === 'index' && trustedDiffContent && modifiedBaselineTrusted
      ? resolveInlineChatDiffBaselineText(trustedDiffContent, 'modified')
      : null
  const originalIndexText =
    originalViewTarget?.kind === 'index' && trustedDiffContent && !originalStale
      ? resolveInlineChatDiffBaselineText(trustedDiffContent, 'original')
      : null

  const primaryBaselineKey = computeMemoizedMutableInlineChatBaselineKey({
    viewTarget: primaryViewTarget,
    baselineText: isWritablePrimaryTarget ? baselineText : primaryIndexText,
    diskSignature: isWritablePrimaryTarget ? activeFile.lastKnownDiskSignature : undefined,
    slot: 'primary',
    cache: baselineCache,
    sourceObject: isWritablePrimaryTarget ? baselineSourceObject : trustedDiffContent
  })
  const originalBaselineKey = originalViewTarget
    ? computeMemoizedMutableInlineChatBaselineKey({
        viewTarget: originalViewTarget,
        baselineText: originalIndexText,
        diskSignature: undefined,
        slot: 'original',
        cache: baselineCache,
        sourceObject: trustedDiffContent
      })
    : null

  return {
    isWritablePrimaryTarget,
    baselineText,
    liveText,
    primaryBaselineKey,
    originalBaselineKey
  }
}

const MARKDOWN_RENDER_SURFACE_KIND: Record<
  MarkdownRenderState['renderMode'],
  InlineChatSurfaceKind
> = {
  source: 'monaco-file',
  'rich-editor': 'rich-markdown',
  preview: 'markdown-preview'
}

export function buildNonDiffContentTargetFreshness(
  fileFreshness: FileContentTargetFreshness | null
): DiffContentTargetFreshness {
  return {
    loadFailed: false,
    originalStale: false,
    modifiedStale: false,
    originalDisabled: false,
    modifiedDisabled: false,
    modifiedBaselineTrusted: fileFreshness?.baselineTrusted === true,
    modifiedRequiresProvenLiveDraft: fileFreshness?.requiresProvenLiveDraft === true,
    chosenModifiedBaselineText: null
  }
}

export function resolveDrawerPrimarySurfaceKind(args: {
  readonly activeFile: OpenFile
  readonly isDiffSurface: boolean
  readonly isMarkdown: boolean
  readonly mdViewMode: MarkdownViewMode | undefined
  readonly markdownRenderMode: MarkdownRenderState['renderMode'] | null | undefined
  readonly isLargeDiffLimited: boolean
}): InlineChatSurfaceKind {
  const { activeFile, isDiffSurface, isMarkdown, mdViewMode, markdownRenderMode } = args
  if (activeFile.mode === 'markdown-preview') {
    return 'markdown-preview'
  }
  if (isDiffSurface) {
    return activeFile.mode === 'diff' &&
      isMarkdown &&
      mdViewMode === 'preview' &&
      !args.isLargeDiffLimited
      ? 'markdown-preview'
      : 'monaco-diff-modified'
  }
  if (activeFile.mode === 'edit' && isMarkdown) {
    if (markdownRenderMode) {
      return MARKDOWN_RENDER_SURFACE_KIND[markdownRenderMode]
    }
    if (activeFile.readOnly === true) {
      return 'monaco-file'
    }
    return mdViewMode === 'rich'
      ? 'rich-markdown'
      : mdViewMode === 'preview'
        ? 'markdown-preview'
        : 'monaco-file'
  }
  return 'monaco-file'
}
