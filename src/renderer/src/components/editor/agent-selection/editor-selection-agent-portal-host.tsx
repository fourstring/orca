import { createRoot, type Root } from 'react-dom/client'
import { TooltipProvider } from '@/components/ui/tooltip'
import { TranslationScopeProvider } from '@/i18n/translation-scope-provider'
import { EditorSelectionAgentMenuHost } from './EditorSelectionAgentMenuHost'
import {
  getMountedEditorSelectionHostCount,
  registerEditorSelectionPortalHostEnsurer
} from './editor-selection-agent-menu-state'

let portalRoot: Root | null = null
let portalContainer: HTMLDivElement | null = null

export function ensureEditorSelectionAgentMenuHostMounted(): void {
  if (
    typeof document === 'undefined' ||
    !document.body ||
    getMountedEditorSelectionHostCount() > 0
  ) {
    return
  }
  if (portalRoot && portalContainer?.isConnected) {
    return
  }
  portalContainer = document.createElement('div')
  portalContainer.dataset.slot = 'editor-selection-agent-portal-host'
  document.body.appendChild(portalContainer)
  portalRoot = createRoot(portalContainer)
  portalRoot.render(
    <TranslationScopeProvider>
      <TooltipProvider>
        <EditorSelectionAgentMenuHost isPortalFallback />
      </TooltipProvider>
    </TranslationScopeProvider>
  )
}

registerEditorSelectionPortalHostEnsurer(ensureEditorSelectionAgentMenuHostMounted)
