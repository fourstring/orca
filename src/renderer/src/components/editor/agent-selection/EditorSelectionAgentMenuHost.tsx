import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from 'react'
import { MessageSquareText } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { ShortcutKeyCombo } from '@/components/ui/ShortcutKeyCombo'
import { getInlineChatCopy } from '@/i18n/inline-chat-copy'
import { useTranslate } from '@/i18n/use-translate'
import { useShortcutKeyDetails } from '@/lib/keyboard/useShortcutLabel'
import { appStoreActions } from '@/store/actions'
import { useAppStoreEntry } from '@/store/use-app-store-keys'
import {
  clearFloatingSelectionOffer,
  getMountedEditorSelectionHostCount,
  readEditorSelectionAgentOverlayState,
  registerMountedEditorSelectionHost,
  subscribeEditorSelectionAgentOverlayState,
  type FloatingSelectionOffer
} from './editor-selection-agent-menu-state'

function toVirtualRect(x: number, y: number, width = 0, height = 0): DOMRect {
  return new DOMRect(x, y, width, height)
}

function FloatingSelectionActionBar({
  offer
}: {
  offer: FloatingSelectionOffer
}): React.JSX.Element | null {
  const t = useTranslate()
  const contentRef = useRef<HTMLDivElement>(null)
  const inlineChatShortcut = useShortcutKeyDetails('editor.openInlineChat')
  const inlineChatCopy = useMemo(() => getInlineChatCopy(t), [t])
  const inlineChatHostId = offer.inlineChat.hostId
  const inlineChatCapabilities = useAppStoreEntry('inlineChatCapabilitiesByHost', inlineChatHostId)
  const [probedUnsupportedHostId, setProbedUnsupportedHostId] = useState<string | null>(null)

  useEffect(() => {
    if (inlineChatCapabilities !== undefined) {
      return undefined
    }
    let cancelled = false
    void appStoreActions
      .loadInlineChatCapabilities(inlineChatHostId)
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
  }, [inlineChatCapabilities, inlineChatHostId])

  const isInlineChatUnsupported =
    inlineChatCapabilities?.supported === false ||
    (inlineChatCapabilities === undefined && probedUnsupportedHostId === inlineChatHostId)

  const handleOpenInlineChat = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      event.preventDefault()
      event.stopPropagation()
      clearFloatingSelectionOffer(offer.ownerId)
      offer.inlineChat.open()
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

  if (isInlineChatUnsupported) {
    return null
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
        </div>
      </PopoverContent>
    </Popover>
  )
}

export type EditorSelectionAgentMenuHostProps = {
  isPortalFallback?: boolean
}

/** Renders the Quick Chat floating selection pill beside active editor selections. */
export function EditorSelectionAgentMenuHost({
  isPortalFallback = false
}: EditorSelectionAgentMenuHostProps = {}): React.JSX.Element | null {
  const { offer } = useSyncExternalStore(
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
  if (offer) {
    return <FloatingSelectionActionBar offer={offer} />
  }
  return null
}
