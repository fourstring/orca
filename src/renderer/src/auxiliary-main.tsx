// Install the import-free hook before react-dom reads it during evaluation; the observer below wraps a per-commit property and can load later.
import './diagnostics/react-commits/react-devtools-commit-hook-shim'
import './diagnostics/react-commits/react-commit-cascade-observer'
import './assets/main.css'

import { StrictMode } from 'react'
import { useTranslation } from 'react-i18next'
import type { GlobalSettings } from '../../shared/settings/global-settings-types'
import { buildAppFontFamily } from './app-shell/appearance/app-font-family'
import {
  applyCachedPluginAppTheme,
  applyDocumentTheme,
  readCachedPluginAppTheme
} from './app-shell/appearance/document-theme'
import { applyStartupAppTheme } from './app-shell/appearance/use-app-theme-paint'
import { applyWindowMaterialToDocument } from './app-shell/appearance/window-material-runtime'
import { AuxiliaryWorkbenchRoot } from './app-shell/multi-window/AuxiliaryWorkbenchRoot'
import { getOrCreateRendererRoot } from './app-shell/startup/react-renderer-root'
import { RecoverableRenderErrorBoundary } from './components/error-boundaries/RecoverableRenderErrorBoundary'
import { recordRendererCrashBreadcrumb } from './diagnostics/crash-reporting/crash-breadcrumb-recorder'
import { installRendererCrashDiagnostics } from './diagnostics/crash-reporting/crash-diagnostics'
import { setReactCommitCascadeRendererSurface } from './diagnostics/react-commits/react-commit-cascade-telemetry'
import { installTypingLatencyDiagnostic } from './diagnostics/typing-latency/diagnostic'
import { I18nProvider } from './i18n/I18nProvider'
import { useTranslate } from './i18n/use-translate'
import { applyCodeFontSmoothing } from './lib/editor/appearance/code-font-smoothing'
import { installOsFileDropCancellationGuard } from './lib/files/drop/os-file-drop-cancellation-guard'
import { installAppKeyboardRouter } from './lib/keyboard/app-keyboard-router'
import { installBodyOverlayAttributes } from './lib/overlay-interaction/body-overlay-attributes'
import { installFocusedHostGestureWake } from './runtime/rpc/calls/focused-host-gesture-wake'
import { useAppStore } from './store/index'

const disposeOsFileDropGuard = installOsFileDropCancellationGuard()
import.meta.hot?.dispose(disposeOsFileDropGuard)
const disposeBodyOverlayAttributes = installBodyOverlayAttributes()
import.meta.hot?.dispose(disposeBodyOverlayAttributes)

recordRendererCrashBreadcrumb('auxiliary_bootstrap_started', { dev: import.meta.env.DEV })
installRendererCrashDiagnostics('auxiliary')
setReactCommitCascadeRendererSurface('auxiliary')
installTypingLatencyDiagnostic()
installFocusedHostGestureWake()
installAppKeyboardRouter()

applyWindowMaterialToDocument()
let startupSettings: GlobalSettings | null = null
try {
  startupSettings = window.api.settings.getSync()
} catch {
  // Async settings hydration in useAuxiliaryStartupHydration remains available.
}
if (startupSettings) {
  useAppStore.setState({ settings: startupSettings })
  applyStartupAppTheme(startupSettings)
  document.documentElement.style.setProperty(
    '--app-font-family',
    buildAppFontFamily(startupSettings.appFontFamily)
  )
  applyCodeFontSmoothing(startupSettings.codeFontSmoothing)
} else {
  const cachedPluginTheme = readCachedPluginAppTheme()
  applyDocumentTheme(cachedPluginTheme?.base ?? 'system', { disableTransitions: false })
  if (cachedPluginTheme) {
    applyCachedPluginAppTheme(cachedPluginTheme)
  }
}

const rootElement = document.getElementById('root')
if (!rootElement) {
  recordRendererCrashBreadcrumb('auxiliary_root_missing')
  throw new Error('Auxiliary renderer root element not found.')
}

function AuxiliaryRendererRoot(): React.JSX.Element {
  const t = useTranslate()
  useTranslation()
  return (
    <RecoverableRenderErrorBoundary
      boundaryId="auxiliary.root"
      surface="app-root"
      title={t('app.recoverableError.rootTitle', 'Orca hit a renderer error.')}
      description={t(
        'app.recoverableError.rootDescription',
        'The app shell could not finish rendering. Retry to remount it, or relaunch Orca if the error persists.'
      )}
    >
      <AuxiliaryWorkbenchRoot />
    </RecoverableRenderErrorBoundary>
  )
}

getOrCreateRendererRoot(rootElement, import.meta.hot?.data).render(
  <StrictMode>
    <I18nProvider>
      <AuxiliaryRendererRoot />
    </I18nProvider>
  </StrictMode>
)
recordRendererCrashBreadcrumb('auxiliary_bootstrap_rendered')
