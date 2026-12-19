import { loader } from '@monaco-editor/react'
import { editorModelRegistry } from './editor-model-registry'
import * as monaco from 'monaco-editor'
import { typescript as monacoTS } from 'monaco-editor'
import editorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker'
import jsonWorker from './jsonc-aware-json.worker?worker'
import { connectJsonSchemaWorker, installMonacoJsonSchemas } from './monaco-json-schemas'
import cssWorker from 'monaco-editor/esm/vs/language/css/css.worker?worker'
import htmlWorker from 'monaco-editor/esm/vs/language/html/html.worker?worker'
import tsWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker?worker'
import { registerAstroLanguage } from '../../monaco-languages/register-astro'
import { registerCMakeLanguage } from '../../monaco-languages/register-cmake'
import { registerCudaLanguage } from '../../monaco-languages/register-cuda'
import { registerDotenvLanguage } from '../../monaco-languages/register-dotenv'
import { registerGlimmerLanguages } from '../../monaco-languages/register-glimmer'
import { registerGroovyLanguage } from '../../monaco-languages/register-groovy'
import { registerJsonlLanguage } from '../../monaco-languages/register-jsonl'
import { registerLeanLanguage } from '../../monaco-languages/register-lean'
import { registerMakeLanguage } from '../../monaco-languages/register-make'
import { registerMarkdownLanguage } from '../../monaco-languages/register-markdown'
import { registerNimLanguage } from '../../monaco-languages/register-nim'
import { registerPythonLanguage } from '../../monaco-languages/register-python'
import { registerQuartoLanguage } from '../../monaco-languages/register-quarto'
import { registerShellMarkdownAliases } from '../../monaco-languages/register-shell-markdown-aliases'
import { registerSvelteLanguage } from '../../monaco-languages/register-svelte'
import { registerSwiftLanguage } from '../../monaco-languages/register-swift'
import { registerSyntaxOverlays } from '../../monaco-languages/register-syntax-overlays'
import { registerTypstLanguage } from '../../monaco-languages/register-typst'
import { registerVueLanguage } from '../../monaco-languages/register-vue'
import { registerZigLanguage } from '../../monaco-languages/register-zig'
import { installMonacoDelayerCancellationGuard } from './monaco-delayer-cancellation-guard'
import { installMonacoDiffEditorDisposalGuard } from './monaco-diff-editor-disposal'
import { installMonacoDiffViewportTokenization } from './monaco-diff-viewport-tokenization'
import { installMonacoPeekReferencesPreviewOptions } from './monaco-peek-preview-options'
import { installMonacoSemanticTokenStyling } from './monaco-semantic-token-styling'
import { defineBuiltInMonacoThemes } from '../appearance/built-in-monaco-semantic-themes'
import { installMonacoContextMenuPaste } from '@/components/editor/monaco/install-monaco-context-menu-paste'
import { runMonacoSetupSteps } from './monaco-setup-steps'
import {
  installMonacoTsWorkerIdleStop,
  installMonacoTsWorkerProviderGate,
  installMonacoTsWorkerYield
} from './monaco-ts-worker-idle-stop'
import { installMonacoCodeNavigation } from '../navigation/monaco-code-navigation'
import { onPluginFontLoadsChanged } from '@/store/plugins/appearance/plugin-fonts'
import { setDefaultMonacoLspBridgeApi } from '../lsp/monaco-bridge/monaco-lsp-capability-registry'
import { installOrcaCodeEditorOpener } from '../lsp/workbench/orca-code-editor-opener'
import {
  installOrcaPeekModelReferenceService,
  setDefaultStandaloneTextModelServiceResolver
} from '../lsp/workbench/orca-peek-model-reference-service'
import { resolveStandaloneTextModelService } from '../lsp/workbench/orca-peek-standalone-service-lookup'

globalThis.MonacoEnvironment = {
  getWorker(_workerId, label) {
    switch (label) {
      case 'json':
        return connectJsonSchemaWorker(new jsonWorker())
      case 'css':
      case 'scss':
      case 'less':
        return new cssWorker()
      case 'html':
      case 'handlebars':
      case 'razor':
        return new htmlWorker()
      case 'typescript':
      case 'javascript':
        return new tsWorker()
      default:
        return new editorWorker()
    }
  }
}

// Sandboxed workers cannot resolve project imports (producing false diagnostics, bogus `any` hovers, and single-file-only definitions); disable those while retaining Monarch tokenization and cross-file tree-sitter navigation.
const diagnosticsOptions = {
  noSemanticValidation: true,
  noSuggestionDiagnostics: true,
  noSyntaxValidation: true,
  onlyVisible: true
}
monacoTS.typescriptDefaults.setDiagnosticsOptions(diagnosticsOptions)
monacoTS.javascriptDefaults.setDiagnosticsOptions(diagnosticsOptions)
monacoTS.typescriptDefaults.setModeConfiguration({
  ...monacoTS.typescriptDefaults.modeConfiguration,
  diagnostics: false,
  definitions: false,
  references: false,
  documentSymbols: false,
  hovers: false,
  inlayHints: false,
  documentHighlights: false,
  codeActions: false
})
monacoTS.javascriptDefaults.setModeConfiguration({
  ...monacoTS.javascriptDefaults.modeConfiguration,
  diagnostics: false,
  definitions: false,
  references: false,
  documentSymbols: false,
  hovers: false,
  inlayHints: false,
  documentHighlights: false,
  codeActions: false
})

// TSX/JSX share TypeScript/JavaScript defaults; preserve JSX parsing without emission to avoid TS17004 on tags.
monacoTS.typescriptDefaults.setCompilerOptions({
  ...monacoTS.typescriptDefaults.getCompilerOptions(),
  jsx: monacoTS.JsxEmit.Preserve
})
monacoTS.javascriptDefaults.setCompilerOptions({
  ...monacoTS.javascriptDefaults.getCompilerOptions(),
  jsx: monacoTS.JsxEmit.Preserve
})

runMonacoSetupSteps([
  ['Vue language registration', () => registerVueLanguage(monaco)],
  ['Svelte language registration', () => registerSvelteLanguage(monaco)],
  ['Astro language registration', () => registerAstroLanguage(monaco)],
  ['Glimmer language registration', () => registerGlimmerLanguages(monaco)],
  ['CUDA language registration', () => registerCudaLanguage(monaco)],
  ['Nim language registration', () => registerNimLanguage(monaco)],
  ['Lean language registration', () => registerLeanLanguage(monaco)],
  ['Typst language registration', () => registerTypstLanguage(monaco)],
  ['Zig language registration', () => registerZigLanguage(monaco)],
  ['Groovy language registration', () => registerGroovyLanguage(monaco)],
  ['CMake language registration', () => registerCMakeLanguage(monaco)],
  ['Make language registration', () => registerMakeLanguage(monaco)],
  ['Python language registration', () => registerPythonLanguage(monaco)],
  ['Swift language registration', () => registerSwiftLanguage(monaco)],
  ['JSONL language registration', () => registerJsonlLanguage(monaco)],
  ['dotenv language registration', () => registerDotenvLanguage(monaco)],
  ['Quarto language registration', () => registerQuartoLanguage(monaco)],
  ['Markdown language registration', () => registerMarkdownLanguage(monaco)],
  ['shell Markdown alias registration', () => registerShellMarkdownAliases(monaco)],
  ['syntax overlays', () => registerSyntaxOverlays(monaco)],
  ['delayer cancellation guard', installMonacoDelayerCancellationGuard],
  ['diff editor disposal guard', () => installMonacoDiffEditorDisposalGuard(monaco)],
  ['diff viewport tokenization', () => installMonacoDiffViewportTokenization(monaco)],
  ['semantic token styling', installMonacoSemanticTokenStyling],
  ['built-in semantic themes', () => defineBuiltInMonacoThemes(monaco)],
  ['peek references preview options', installMonacoPeekReferencesPreviewOptions],
  // Sandboxed navigator.clipboard blocks Monaco Paste; use trusted IPC as native Cmd+V does.
  ['context-menu paste', () => installMonacoContextMenuPaste(monaco)],
  ['TS worker provider gate', () => installMonacoTsWorkerProviderGate(monaco)],
  ['TS worker idle stop', () => installMonacoTsWorkerIdleStop(monaco)],
  ['TS worker LSP yield', () => installMonacoTsWorkerYield(monaco)],
  // Monaco caches glyph widths, so a plugin font that loads after first paint must re-measure.
  ['plugin font remeasure', () => onPluginFontLoadsChanged(() => monaco.editor.remeasureFonts())],
  ['LSP bridge Monaco API', () => setDefaultMonacoLspBridgeApi(monaco)],
  ['LSP cross-file editor opener', () => installOrcaCodeEditorOpener(monaco)],
  [
    'LSP Peek model reference service',
    () => {
      setDefaultStandaloneTextModelServiceResolver(resolveStandaloneTextModelService)
      installOrcaPeekModelReferenceService(monaco)
    }
  ]
])

loader.config({ monaco })

const unregisterEditorModelRegistry = editorModelRegistry.register(monaco)
const unregisterJsonSchemas = installMonacoJsonSchemas(monaco)
const disposeCodeNavigation = installMonacoCodeNavigation(monaco)
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    unregisterEditorModelRegistry()
    unregisterJsonSchemas()
    disposeCodeNavigation()
  })
}
export { monaco }
