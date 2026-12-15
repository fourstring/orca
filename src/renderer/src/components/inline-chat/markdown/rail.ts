import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../shared/execution-host/execution-host'
import type { ResolvedInlineAnchor } from '../../../../../shared/inline-chat/inline-chat-types'
import { useLatestHandler } from '@/lib/use-latest-handler'
import { useAppStore } from '@/store/index'
import { projectInlineChatAnchorsForBuffer } from '../inline-chat-buffer-projection'
import { useDebouncedLiveBufferText } from '../inline-chat-drawer-anchor-groups'
import {
  focusedInlineChatEditor,
  isInlineChatFrontOwner
} from '../inline-chat-drawer-floating-guard'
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
  type MountedGlyphBadgeEntry,
  type MonacoInlineChatLineBadge
} from '../surfaces/monaco-inline-chat-anchor-geometry'
import type { MonacoInlineChatBadgeClickPayload } from '../surfaces/monaco-inline-chat-anchor-overlay'

export type MarkdownChatProps = {
  inlineChatDisabled?: boolean
  inlineChatRequireProvenLiveDraft?: boolean
}

export type MarkdownPreviewChatProps = MarkdownChatProps & {
  inlineChatFileId?: string | null
  inlineChatViewStateId?: string | null
  inlineChatBaselineText?: string | null
}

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
  const scope = { enabled, fileId, relativePath, worktreeId }
  const { state, openFile, gitStatusEntries } = useInlineChatEligibilityStoreState(scope)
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
  const openWindow = useAppStore((store) => store.openInlineChatFloatingWindow)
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
  const mismatched = (key: string, value: typeof primary) =>
    inspectResolvedInlineChatBaseline(
      key,
      baselineKey,
      resolveInlineChatFile,
      version,
      !!value?.result,
      readReadyInlineChatEntryGeneration(value)
    ).mismatch
  const overrides =
    fallback?.result && !fallback.stale && target && !mismatched(target.includeOtherKey, fallback)
  const entry = overrides ? fallback : primary
  const key = overrides ? target.includeOtherKey : defaultKey
  const mismatch = !overrides && defaultKey && mismatched(defaultKey, primary)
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
    if (!fileId || !doesFloatingWindowMatchMonacoTarget(win, target) || win.fileId !== fileId) {
      return null
    }
    const front = focusedInlineChatEditor(store)
    const owner = win.rememberedOwner?.editorTabId ?? front?.tabId ?? fileId
    const wrongPane = (viewStateId ?? fileId) !== owner
    if (wrongPane || (front && !isInlineChatFrontOwner(front, win, fileId))) {
      return null
    }
    return win.mode === 'thread' ? win.anchorId : win.existingAnchorId
  })
  const open = useLatestHandler((payload: MonacoInlineChatBadgeClickPayload) => {
    if (payload.anchors.every((anchor) => anchors.includes(anchor))) {
      const context = { target, resolutionKey: key, openInlineChatFloatingWindow: openWindow }
      dispatchMonacoBadgeClick({ payload, ...context })
    }
  })
  return useMemo(
    () => ({ fileId, viewStateId, surfaceKind, anchors, activeAnchorId, open }),
    [fileId, viewStateId, surfaceKind, anchors, activeAnchorId, open]
  )
}

export function registerMarkdownReveal(
  { fileId, viewStateId, surfaceKind, anchors }: MarkdownRail,
  revealAnchor: InlineChatRevealAnchorHandler
) {
  return registerInlineChatSurface({
    fileId,
    viewStateId,
    surfaceKind,
    side: null,
    hasLiveSelection: () => false,
    captureVerifiedSelection: () => null,
    revealAnchor: (request) =>
      request.anchor.resolution.kind === 'anchored' &&
      anchors.some((anchor) => anchor.anchorId === request.anchor.anchorId) &&
      revealAnchor(request)
  }).dispose
}

export type MarkdownBadgeGroups = Map<HTMLElement, ResolvedInlineAnchor[]>

export function useMarkdownBadges(root: RefObject<HTMLElement | null>, enabled: boolean) {
  const badges = useRef<ReturnType<typeof mountMarkdownBadges> | null>(null)
  useLayoutEffect(() => {
    badges.current = enabled && root.current ? mountMarkdownBadges(root.current) : null
    return () => {
      badges.current?.dispose()
      badges.current = null
    }
  }, [root, enabled])
  return badges
}

export function mountMarkdownBadges(root: HTMLElement) {
  const layer = document.createElement('div')
  layer.dataset.orcaExportHide = 'true'
  layer.className = 'orca-markdown-chat-rail'
  root.append(layer)
  const buttons = new Map<HTMLElement, MountedGlyphBadgeEntry>()
  let frame: number | undefined
  const layout = () => {
    frame = undefined
    const origin = layer.getBoundingClientRect().top
    const topOf = (block: HTMLElement) => block.getBoundingClientRect().top - origin
    const rows = Array.from(buttons, ([block, { button }]) => ({ button, top: topOf(block) }))
    let next = 0
    for (const row of rows.sort((left, right) => left.top - right.top)) {
      const top = Math.max(next, row.top)
      row.button.style.top = `${top}px`
      next = top + 20
    }
  }
  const schedule = () => {
    frame ??= requestAnimationFrame(layout)
  }
  const cancelLayout = () => {
    if (frame !== undefined) {
      cancelAnimationFrame(frame)
    }
  }
  const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule)
  const mutations = new MutationObserver(schedule)
  const events = ['load', 'toggle', 'scroll']
  events.forEach((event) => root.addEventListener(event, schedule, true))
  function sync(flow: HTMLElement, groups: MarkdownBadgeGroups, rail: MarkdownRail) {
    resize?.disconnect()
    resize?.observe(root)
    resize?.observe(flow)
    mutations.disconnect()
    mutations.observe(flow, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['style', 'open', 'class']
    })
    const old = new Map(buttons)
    const previous = new Map(
      Array.from(buttons, ([block, entry]) => [entry.badge.anchors[0].anchorId, block])
    )
    buttons.clear()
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
      const prior = previous.get(anchors[0].anchorId)
      const key = prior && !groups.has(prior) && !old.has(block) ? prior : block
      let entry = old.get(key)
      old.delete(key)
      if (!entry) {
        const button = document.createElement('button')
        button.type = 'button'
        const textNode = button.appendChild(document.createTextNode(''))
        entry = { button, textNode, badge, dot: null, contentKey: '' }
        button.dataset.orcaExportHide = 'true'
        button.onpointerdown = button.onmousedown = (event) => {
          event.stopPropagation()
          event.preventDefault()
        }
        layer.append(button)
      }
      buttons.set(block, entry)
      resize?.observe(block)
      const width = threads.length > 9 ? 24 : 18
      syncGlyphBadgeEntry(entry, badge, { left: 0, top: 0, width, height: 18 })
      const { button } = entry
      button.style.removeProperty('left')
      button.onclick = (event) => {
        event.stopPropagation()
        button.focus({ preventScroll: true })
        const { top, left, width: buttonWidth, height } = button.getBoundingClientRect()
        rail.open({ lineNumber, anchors, anchorRect: { top, left, width: buttonWidth, height } })
      }
    }
    old.forEach((entry) => entry.button.remove())
    cancelLayout()
    layout()
  }
  return {
    sync,
    dispose() {
      cancelLayout()
      events.forEach((event) => root.removeEventListener(event, schedule, true))
      mutations.disconnect()
      resize?.disconnect()
      layer.remove()
    }
  }
}
