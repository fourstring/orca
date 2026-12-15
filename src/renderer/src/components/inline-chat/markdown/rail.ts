import { useMemo, useState } from 'react'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../shared/execution-host/execution-host'
import type { ResolvedInlineAnchor } from '../../../../../shared/inline-chat/inline-chat-types'
import { useLatestHandler } from '@/lib/use-latest-handler'
import { useAppStore } from '@/store/index'
import { projectInlineChatAnchorsForBuffer } from '../inline-chat-buffer-projection'
import { useDebouncedLiveBufferText } from '../inline-chat-drawer-anchor-groups'
import { computeMemoizedMutableInlineChatBaselineKey } from '../inline-chat-drawer-baseline-cache'
import {
  inspectResolvedInlineChatBaseline,
  readReadyInlineChatEntryGeneration
} from '../inline-chat-drawer-load-coordinator'
import {
  resolveMonacoInlineChatTarget,
  type MonacoInlineChatTargetInput
} from '../inline-chat-drawer-rename-paths'
import {
  useInlineChatEligibilityStoreState,
  useInlineChatHostSupport
} from '../inline-chat-floating-workspace-path'
import {
  getInlineChatRevealRange,
  type InlineChatRevealAnchorHandler
} from '../inline-chat-reveal-contract'
import { registerInlineChatSurface } from '../inline-chat-surface-registry'
import {
  dispatchMonacoBadgeClick,
  doesFloatingWindowMatchMonacoTarget
} from '../use-inline-chat-drawer-requests'
import {
  useInlineChatDrawerSideSync,
  useInlineChatRepoSubscription
} from '../use-inline-chat-drawer-side-sync'
import {
  syncGlyphBadgeEntry,
  type MonacoInlineChatLineBadge
} from '../surfaces/monaco-inline-chat-anchor-geometry'
import type { MonacoInlineChatBadgeClickPayload } from '../surfaces/monaco-inline-chat-anchor-overlay'

type Scope = {
  fileId: string | null
  viewStateId: string | null
  surfaceKind: 'markdown-preview' | 'rich-markdown'
}

export type MarkdownRail = Scope & {
  anchors: readonly ResolvedInlineAnchor[]
  activeAnchorId: string | null
  open: (payload: MonacoInlineChatBadgeClickPayload) => void
}

export function useMarkdownRail(
  input: Scope & MonacoInlineChatTargetInput & { disabled?: boolean; liveText: string }
): MarkdownRail {
  const { fileId, viewStateId, surfaceKind, baselineText, liveText, relativePath, worktreeId } =
    input
  const enabled = Boolean(fileId && relativePath && !input.disabled && baselineText != null)
  const { state, openFile, gitStatusEntries } = useInlineChatEligibilityStoreState({
    enabled,
    fileId,
    relativePath,
    worktreeId
  })
  const target =
    enabled && openFile
      ? resolveMonacoInlineChatTarget(state, openFile, gitStatusEntries, input)
      : null
  const hostId = target?.eligible.hostId ?? LOCAL_EXECUTION_HOST_ID
  const { canQueryHost } = useInlineChatHostSupport(hostId, !!target)
  const defaultKey = target?.defaultKey ?? null
  const primary = useAppStore((store) =>
    defaultKey ? store.inlineChatFileResolutions[defaultKey] : undefined
  )
  const fallback = useAppStore((store) =>
    !primary && target ? store.inlineChatFileResolutions[target.includeOtherKey] : undefined
  )
  const resolveInlineChatFile = useAppStore((store) => store.resolveInlineChatFile)
  const openInlineChatFloatingWindow = useAppStore((store) => store.openInlineChatFloatingWindow)
  const baselineKey =
    target && openFile
      ? computeMemoizedMutableInlineChatBaselineKey({
          viewTarget: target.request.viewTarget,
          baselineText: baselineText ?? null,
          diskSignature: openFile.lastKnownDiskSignature,
          slot: 'primary',
          sourceObject: openFile
        })
      : null
  const [version, setVersion] = useState(0)
  const overrides =
    fallback?.result &&
    !fallback.stale &&
    target &&
    !inspectResolvedInlineChatBaseline(
      target.includeOtherKey,
      baselineKey,
      resolveInlineChatFile,
      version,
      true,
      readReadyInlineChatEntryGeneration(fallback)
    ).mismatch
  const entry = overrides ? fallback : primary
  const key = overrides ? target.includeOtherKey : defaultKey
  const mismatch =
    !overrides &&
    defaultKey &&
    inspectResolvedInlineChatBaseline(
      defaultKey,
      baselineKey,
      resolveInlineChatFile,
      version,
      !!entry?.result,
      readReadyInlineChatEntryGeneration(entry)
    ).mismatch
  useInlineChatDrawerSideSync({
    side: 'primary',
    canQueryHost: canQueryHost && !overrides,
    key: defaultKey,
    request: target?.request ?? null,
    entry: primary,
    baselineKey,
    pendingRefreshToken: null,
    resolveInlineChatFile,
    onBaselineSettled: () => setVersion((previous) => previous + 1),
    onSideRefreshSettled: () => {}
  })
  useInlineChatRepoSubscription({
    enabled: canQueryHost,
    hostId,
    worktree: target?.eligible.worktree ?? null,
    entryRepoIdentity: entry?.result?.repoIdentity ?? null
  })
  const text = useDebouncedLiveBufferText(enabled ? liveText : undefined, baselineText, key ?? '')
  const resolution =
    canQueryHost && !mismatch && !entry?.stale && text === liveText ? entry?.result : null
  const anchors = useMemo(
    () =>
      resolution
        ? projectInlineChatAnchorsForBuffer({ resolution, baselineText, liveText }).anchored
        : [],
    [resolution, baselineText, liveText]
  )
  const activeAnchorId = useAppStore((store) => {
    const win = store.inlineChatFloatingWindow
    return doesFloatingWindowMatchMonacoTarget(win, target)
      ? win.mode === 'thread'
        ? win.anchorId
        : win.existingAnchorId
      : null
  })
  const open = useLatestHandler((payload: MonacoInlineChatBadgeClickPayload) => {
    if (payload.anchors.every((anchor) => anchors.includes(anchor))) {
      dispatchMonacoBadgeClick({
        payload,
        target,
        resolutionKey: key,
        openInlineChatFloatingWindow
      })
    }
  })
  return useMemo(
    () => ({ fileId, viewStateId, surfaceKind, anchors, activeAnchorId, open }),
    [fileId, viewStateId, surfaceKind, anchors, activeAnchorId, open]
  )
}

export function registerMarkdownReveal(
  rail: MarkdownRail,
  revealAnchor: InlineChatRevealAnchorHandler
) {
  const { fileId, viewStateId, surfaceKind } = rail
  return registerInlineChatSurface({
    fileId,
    viewStateId,
    surfaceKind,
    side: null,
    hasLiveSelection: () => false,
    captureVerifiedSelection: () => null,
    revealAnchor: (request) =>
      request.anchor.resolution.kind === 'anchored' &&
      rail.anchors.some((anchor) => anchor.anchorId === request.anchor.anchorId) &&
      revealAnchor(request)
  }).dispose
}

export type MarkdownBadgeGroups = Map<HTMLElement, ResolvedInlineAnchor[]>

export function addMarkdownBadge(
  groups: MarkdownBadgeGroups,
  block: HTMLElement,
  anchor: ResolvedInlineAnchor
) {
  const group = groups.get(block)
  if (group) {
    group.push(anchor)
  } else {
    groups.set(block, [anchor])
  }
}

export function mountMarkdownBadges(
  root: HTMLElement,
  groups: MarkdownBadgeGroups,
  rail: MarkdownRail
) {
  const layer = document.createElement('div')
  layer.dataset.orcaExportHide = 'true'
  layer.className = 'orca-markdown-chat-rail'
  const buttons = new Map<HTMLElement, HTMLButtonElement>()
  for (const [block, anchors] of groups) {
    const threads = anchors.flatMap((anchor) => anchor.threads)
    if (!threads.length) {
      continue
    }
    const lineNumber = getInlineChatRevealRange(anchors[0]).startLine
    const badge: MonacoInlineChatLineBadge = {
      anchors,
      lineNumber,
      threadCount: threads.length,
      isActive: anchors.some((anchor) => anchor.anchorId === rail.activeAnchorId),
      pendingState: threads.some((thread) => thread.liveState === 'waiting-approval')
        ? 'waiting-approval'
        : threads.some((thread) => thread.liveState === 'working')
          ? 'working'
          : null
    }
    const button = document.createElement('button')
    button.type = 'button'
    const textNode = button.appendChild(document.createTextNode(''))
    syncGlyphBadgeEntry({ button, textNode, badge, dot: null, contentKey: '' }, badge, {
      left: 0,
      top: 0,
      width: threads.length > 9 ? 24 : 18,
      height: 18
    })
    button.style.removeProperty('left')
    button.dataset.orcaExportHide = 'true'
    button.onpointerdown = button.onmousedown = (event) => {
      event.stopPropagation()
      event.preventDefault()
    }
    button.onclick = (event) => {
      event.stopPropagation()
      button.focus({ preventScroll: true })
      const { top, left, width, height } = button.getBoundingClientRect()
      rail.open({ lineNumber, anchors, anchorRect: { top, left, width, height } })
    }
    layer.append(button)
    buttons.set(block, button)
  }
  root.append(layer)
  const layout = () => {
    const origin = layer.getBoundingClientRect().top
    const rows = Array.from(buttons, ([block, button]) => ({
      button,
      top: block.getBoundingClientRect().top - origin
    }))
    let next = 0
    for (const row of rows.sort((left, right) => left.top - right.top)) {
      const top = Math.max(next, row.top)
      row.button.style.top = `${top}px`
      next = top + 20
    }
  }
  const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(layout)
  resize?.observe(root)
  for (const block of buttons.keys()) {
    resize?.observe(block)
  }
  layout()
  return () => {
    resize?.disconnect()
    layer.remove()
  }
}
