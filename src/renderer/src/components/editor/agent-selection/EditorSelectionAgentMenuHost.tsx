import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from 'react'
import { MessageSquarePlus, MessageSquareText, Send } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { ShortcutKeyCombo } from '@/components/ui/ShortcutKeyCombo'
import { preventAgentSendTargetOutsideDismiss } from '@/components/browser-pane/annotate/delivery/prevent-agent-send-target-outside-dismiss'
import { getInlineChatCopy } from '@/i18n/inline-chat-copy'
import { useTranslate } from '@/i18n/use-translate'
import { useShortcutKeyDetails } from '@/lib/keyboard/useShortcutLabel'
import { useAppStore } from '@/store/index'
import {
  selectRunningAgentTargets,
  subscribeGlobalAgentDirectoryUpdates,
  useGlobalAgentDirectoryStore
} from '@/window-bus/global-agent-directory-store'
import type {
  CrossWindowSelectionDeliveryMode,
  GlobalAgentTargetRecord
} from '../../../../../shared/multi-window/global-agent-directory-types'
import { CrossWindowAgentSendMenuContent } from './CrossWindowAgentSendMenuContent'
import {
  deliverEditorSelectionToTarget,
  isLaunchableWorkspaceId,
  launchNewAgentWithEditorSelection
} from './editor-selection-agent-delivery'
import {
  clearFloatingSelectionOffer,
  closeEditorSelectionAgentMenu,
  getMountedEditorSelectionHostCount,
  openEditorSelectionAgentMenu,
  readEditorSelectionAgentOverlayState,
  registerMountedEditorSelectionHost,
  setEditorSelectionAgentMenuMode,
  subscribeEditorSelectionAgentOverlayState,
  type FloatingSelectionOffer,
  type OpenEditorSelectionAgentMenu
} from './editor-selection-agent-menu-state'

function toVirtualRect(x: number, y: number, width = 0, height = 0): DOMRect {
  return new DOMRect(x, y, width, height)
}

function FloatingSelectionActionBar({
  offer
}: {
  offer: FloatingSelectionOffer
}): React.JSX.Element {
  const t = useTranslate()
  const contentRef = useRef<HTMLDivElement>(null)
  const addShortcut = useShortcutKeyDetails('editor.addSelectionToAgent')
  const sendShortcut = useShortcutKeyDetails('editor.sendSelectionToAgent')
  const inlineChatShortcut = useShortcutKeyDetails('editor.openInlineChat')
  const inlineChatCopy = useMemo(() => getInlineChatCopy(t), [t])
  const inlineChatHostId = offer.inlineChat?.hostId ?? null
  const inlineChatCapabilities = useAppStore((state) =>
    inlineChatHostId ? state.inlineChatCapabilitiesByHost[inlineChatHostId] : undefined
  )
  const loadInlineChatCapabilities = useAppStore((state) => state.loadInlineChatCapabilities)
  const [probedUnsupportedHostId, setProbedUnsupportedHostId] = useState<string | null>(null)

  useEffect(() => {
    if (!inlineChatHostId || inlineChatCapabilities !== undefined) {
      return undefined
    }
    let cancelled = false
    void loadInlineChatCapabilities(inlineChatHostId)
      .then((capabilities) => {
        if (!cancelled && !capabilities.supported) {
          setProbedUnsupportedHostId(inlineChatHostId)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setProbedUnsupportedHostId(inlineChatHostId)
        }
      })
    return () => {
      cancelled = true
    }
  }, [inlineChatCapabilities, inlineChatHostId, loadInlineChatCapabilities])

  const isInlineChatUnsupported =
    inlineChatCapabilities?.supported === false ||
    (inlineChatCapabilities === undefined && probedUnsupportedHostId === inlineChatHostId)
  const showInlineChatAction = offer.inlineChat != null && !isInlineChatUnsupported

  const handleOpenInlineChat = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      event.preventDefault()
      event.stopPropagation()
      const inlineChatOffer = offer.inlineChat
      if (!inlineChatOffer) {
        return
      }
      clearFloatingSelectionOffer(offer.ownerId)
      inlineChatOffer.open()
    },
    [offer.inlineChat, offer.ownerId]
  )

  const virtualRef = useMemo(
    () => ({
      current: {
        getBoundingClientRect: () =>
          toVirtualRect(
            offer.rect.left,
            offer.rect.top,
            Math.max(1, offer.rect.right - offer.rect.left),
            Math.max(1, offer.rect.bottom - offer.rect.top)
          ),
        ...(offer.contextElement ? { contextElement: offer.contextElement } : {})
      }
    }),
    [offer.contextElement, offer.rect.bottom, offer.rect.left, offer.rect.right, offer.rect.top]
  )

  const openFromButton = (mode: CrossWindowSelectionDeliveryMode, buttonRect: DOMRect): void => {
    openEditorSelectionAgentMenu({
      x: buttonRect.left,
      y: buttonRect.bottom,
      deliveryMode: mode,
      portalContainer: offer.portalContainer,
      selection: offer.selection,
      sourceWorktreeId: offer.sourceWorktreeId,
      returnFocus: offer.returnFocus
    })
  }

  return (
    <Popover open onOpenChange={(open) => !open && clearFloatingSelectionOffer(offer.ownerId)}>
      <PopoverAnchor virtualRef={virtualRef} />
      <PopoverContent
        ref={contentRef}
        portalContainer={offer.portalContainer ?? undefined}
        align="start"
        side={offer.preferredSide}
        sideOffset={6}
        collisionPadding={8}
        hideWhenDetached
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onMouseDown={(event) => event.preventDefault()}
        data-slot="editor-selection-agent-bar"
        data-focus-behavior="page"
        className="w-auto"
      >
        <div className="flex items-center gap-0.5 p-0.5">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-agent-selection-action="add-to-chat"
            onClick={(event) => {
              event.preventDefault()
              event.stopPropagation()
              openFromButton('add-to-chat', event.currentTarget.getBoundingClientRect())
            }}
          >
            <MessageSquarePlus className="size-3.5 shrink-0" aria-hidden />
            <span>{t('components.native-chat.addSelectionToChat', 'Add to chat')}</span>
            {addShortcut.keys.length > 0 ? (
              <ShortcutKeyCombo
                keys={addShortcut.keys}
                doubleTap={addShortcut.doubleTap}
                size="compact"
                className="ml-0.5"
              />
            ) : null}
          </Button>
          <div className="mx-0.5 h-3.5 w-px bg-border" aria-hidden />
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-agent-selection-action="send"
            onClick={(event) => {
              event.preventDefault()
              event.stopPropagation()
              openFromButton('send', event.currentTarget.getBoundingClientRect())
            }}
          >
            <Send className="size-3.5 shrink-0" aria-hidden />
            <span>{t('editor.agentSelection.sendToAgent', 'Send to agent')}</span>
            {sendShortcut.keys.length > 0 ? (
              <ShortcutKeyCombo
                keys={sendShortcut.keys}
                doubleTap={sendShortcut.doubleTap}
                size="compact"
                className="ml-0.5"
              />
            ) : null}
          </Button>
          {showInlineChatAction ? (
            <>
              <div className="mx-0.5 h-3.5 w-px bg-border" aria-hidden />
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-agent-selection-action="inline-chat"
                onClick={handleOpenInlineChat}
              >
                <MessageSquareText className="size-3.5 shrink-0" aria-hidden />
                <span>{inlineChatCopy.openAction}</span>
                {inlineChatShortcut.keys.length > 0 ? (
                  <ShortcutKeyCombo
                    keys={inlineChatShortcut.keys}
                    doubleTap={inlineChatShortcut.doubleTap}
                    size="compact"
                    className="ml-0.5"
                  />
                ) : null}
              </Button>
            </>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  )
}

function SelectionTargetMenuPopover({
  menu,
  targetsOverride
}: {
  menu: OpenEditorSelectionAgentMenu
  targetsOverride?: readonly GlobalAgentTargetRecord[]
}): React.JSX.Element {
  const storeTargets = useGlobalAgentDirectoryStore(selectRunningAgentTargets)
  const submittedRef = useRef(false)
  const escapedRef = useRef(false)
  const menuContentRef = useRef<HTMLDivElement>(null)
  const armedRef = useRef(false)
  const targets = targetsOverride ?? storeTargets

  useEffect(() => {
    submittedRef.current = false
    escapedRef.current = false
    armedRef.current = false
    const frame = window.requestAnimationFrame(() => {
      armedRef.current = true
    })
    return () => {
      window.cancelAnimationFrame(frame)
    }
  }, [menu.id])

  useEffect(() => {
    if (targetsOverride) {
      return undefined
    }
    return subscribeGlobalAgentDirectoryUpdates()
  }, [targetsOverride])

  const virtualRef = useMemo(
    () => ({
      current: {
        getBoundingClientRect: () => toVirtualRect(menu.x, menu.y)
      }
    }),
    [menu.x, menu.y]
  )

  const restoreFocusIfCancelled = (): void => {
    if ((escapedRef.current || menu.cancelled) && menu.returnFocus?.isConnected) {
      menu.returnFocus.focus()
    }
  }

  const handleSelectTarget = (
    target: GlobalAgentTargetRecord,
    mode: CrossWindowSelectionDeliveryMode
  ): void => {
    if (submittedRef.current) {
      return
    }
    submittedRef.current = true
    closeEditorSelectionAgentMenu()
    void deliverEditorSelectionToTarget({
      target,
      mode,
      selection: menu.selection
    })
  }

  const canLaunchNewAgent =
    menu.sourceWorktreeId !== null &&
    (targetsOverride !== undefined
      ? !menu.sourceWorktreeId.startsWith('github-pr:')
      : isLaunchableWorkspaceId(menu.sourceWorktreeId))

  const handleRequestNewAgent = canLaunchNewAgent
    ? (mode: CrossWindowSelectionDeliveryMode): void => {
        if (submittedRef.current || !menu.sourceWorktreeId) {
          return
        }
        submittedRef.current = true
        const worktreeId = menu.sourceWorktreeId
        closeEditorSelectionAgentMenu()
        void launchNewAgentWithEditorSelection({
          worktreeId,
          executionHostId: menu.selection.executionHostId,
          mode,
          selection: menu.selection
        })
      }
    : undefined

  return (
    <Popover
      key={menu.id}
      open
      modal={false}
      onOpenChange={(open) => {
        if (!open) {
          closeEditorSelectionAgentMenu()
        }
      }}
    >
      <PopoverAnchor virtualRef={virtualRef} />
      <PopoverContent
        ref={menuContentRef}
        portalContainer={menu.portalContainer ?? undefined}
        tabIndex={-1}
        tone="menu"
        align="start"
        sideOffset={4}
        collisionPadding={8}
        className="w-[340px]"
        data-slot="editor-selection-agent-menu"
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          const focusTarget =
            menuContentRef.current?.querySelector<HTMLInputElement>('input') ??
            menuContentRef.current?.querySelector<HTMLElement>(
              '[data-slot="cross-window-agent-send-menu-content"]'
            ) ??
            menuContentRef.current
          focusTarget?.focus({ preventScroll: true })
        }}
        onInteractOutside={(event) => {
          if (!armedRef.current) {
            event.preventDefault()
            return
          }
          preventAgentSendTargetOutsideDismiss(event)
        }}
        onPointerDownOutside={(event) => {
          if (!armedRef.current) {
            event.preventDefault()
            return
          }
          preventAgentSendTargetOutsideDismiss(event)
        }}
        onEscapeKeyDown={(event) => {
          escapedRef.current = true
          if (menu.portalContainer) {
            event.stopPropagation()
          }
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          restoreFocusIfCancelled()
        }}
      >
        <CrossWindowAgentSendMenuContent
          targets={targets}
          currentWorktreeId={menu.sourceWorktreeId}
          deliveryMode={menu.deliveryMode}
          onDeliveryModeChange={setEditorSelectionAgentMenuMode}
          onSelectTarget={handleSelectTarget}
          onRequestNewAgent={handleRequestNewAgent}
        />
      </PopoverContent>
    </Popover>
  )
}

export type EditorSelectionAgentMenuHostProps = {
  targetsOverride?: readonly GlobalAgentTargetRecord[]
  isPortalFallback?: boolean
}

/** Renders the floating selection action bar and cross-window agent target menu. */
export function EditorSelectionAgentMenuHost({
  targetsOverride,
  isPortalFallback = false
}: EditorSelectionAgentMenuHostProps = {}): React.JSX.Element | null {
  const { offer, menu } = useSyncExternalStore(
    subscribeEditorSelectionAgentOverlayState,
    readEditorSelectionAgentOverlayState,
    readEditorSelectionAgentOverlayState
  )

  useLayoutEffect(
    () => (isPortalFallback ? undefined : registerMountedEditorSelectionHost()),
    [isPortalFallback]
  )

  if (isPortalFallback && getMountedEditorSelectionHostCount() > 0) {
    return null
  }
  if (menu) {
    return <SelectionTargetMenuPopover menu={menu} targetsOverride={targetsOverride} />
  }
  if (offer) {
    return <FloatingSelectionActionBar offer={offer} />
  }
  return null
}
