import { monaco } from '@/lib/editor/monaco/monaco-setup'
import { isPlainRecord } from '@/lib/editor/lsp/monaco-bridge/lsp-monaco-protocol-codec'
import {
  MonacoLspCapabilityRegistry,
  setMonacoLspCapabilityRegistryForTesting
} from '@/lib/editor/lsp/monaco-bridge/monaco-lsp-capability-registry'
import { createLspRuntimeClient } from '@/runtime/lsp/lsp-runtime-client'
import type {
  LspServerPushEvent,
  LspSessionStatusSnapshot
} from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'

export const FIXTURE_ORIGINAL_CODE = [
  'export interface QuoteInput {',
  '  subtotalCents: number',
  '  legacyDiscountRate: number',
  '}',
  '',
  'export function computeQuoteTotal(input: QuoteInput): number {',
  '  const discount = input.subtotalCents * input.legacyDiscountRate',
  '  return Math.round(input.subtotalCents - discount)',
  '}'
].join('\n')

export const FIXTURE_MODIFIED_CODE = [
  'export interface QuoteInput {',
  '  subtotalCents: number',
  '  tierCode: "standard" | "vip"',
  '}',
  '',
  'export function computeQuoteTotal(input: QuoteInput): number {',
  '  const rate = input.tierCode === "vip" ? 0.15 : 0.05',
  '  const brokenTotal: number = "invalid_currency_literal"',
  '  return Math.round(input.subtotalCents * (1 - rate)) + brokenTotal',
  '}'
].join('\n')

export type DiffFixtureLspTelemetry = {
  modeAOpenedUris: string[]
  shadowOpenedBeforeHover: number
  shadowOpenedUris: string[]
  closedUris: string[]
  hoverRequests: string[]
}

let activeTelemetry: DiffFixtureLspTelemetry = {
  modeAOpenedUris: [],
  shadowOpenedBeforeHover: 0,
  shadowOpenedUris: [],
  closedUris: [],
  hoverRequests: []
}

export function getActiveDiffFixtureTelemetry(): DiffFixtureLspTelemetry {
  return activeTelemetry
}

function dispatchMockHostRoute(
  method: string,
  rawParams: unknown,
  session: LspSessionStatusSnapshot,
  telemetry: DiffFixtureLspTelemetry,
  emitPush: (event: LspServerPushEvent) => void
): unknown {
  if (method === 'lsp.ensureSession' || method === 'lsp.statusList') {
    return { sessions: [session] }
  }
  if (method === 'lsp.syncDocument' && isPlainRecord(rawParams)) {
    const syncKind = typeof rawParams.syncKind === 'string' ? rawParams.syncKind : ''
    const documentUri = typeof rawParams.documentUri === 'string' ? rawParams.documentUri : ''
    const filePath = typeof rawParams.filePath === 'string' ? rawParams.filePath : ''
    const version = typeof rawParams.version === 'number' ? rawParams.version : undefined
    const isShadow = rawParams.isShadowDocument === true
    if (syncKind === 'open') {
      if (isShadow) {
        telemetry.shadowOpenedUris.push(documentUri)
        emitPush({
          type: 'diagnostics',
          sessionKey: session.sessionKey,
          serverId: 'vtsls',
          filePath,
          documentUri,
          version,
          isShadowDocument: true,
          diagnostics: [
            {
              range: { start: { line: 2, character: 2 }, end: { line: 2, character: 20 } },
              severity: 1,
              message: 'Suppressed historical cross-commit diagnostic'
            }
          ]
        })
      } else {
        telemetry.modeAOpenedUris.push(documentUri)
        if (documentUri.endsWith('/pricing.ts')) {
          emitPush({
            type: 'diagnostics',
            sessionKey: session.sessionKey,
            serverId: 'vtsls',
            filePath,
            documentUri,
            version,
            diagnostics: [
              {
                range: { start: { line: 7, character: 8 }, end: { line: 7, character: 19 } },
                severity: 1,
                code: 2322,
                source: 'ts',
                message: "Type 'string' is not assignable to type 'number'."
              }
            ]
          })
        }
      }
    } else if (syncKind === 'close') {
      telemetry.closedUris.push(documentUri)
    }
    return { syncedSessions: [session.sessionKey] }
  }
  if (method === 'lsp.request' && isPlainRecord(rawParams)) {
    if (rawParams.method === 'textDocument/hover') {
      const documentUri = typeof rawParams.documentUri === 'string' ? rawParams.documentUri : ''
      const isShadow = rawParams.isShadowDocument === true
      telemetry.hoverRequests.push(documentUri)
      return {
        responses: [
          {
            serverId: 'vtsls',
            sessionKey: session.sessionKey,
            result: {
              contents: {
                kind: 'markdown',
                value: isShadow
                  ? '```ts\n(property) QuoteInput.legacyDiscountRate: number\n```\nHistorical HEAD snapshot symbol resolved via lazy `shadow-sibling`.'
                  : '```ts\nconst brokenTotal: number\n```\nLive Mode A workspace buffer symbol (arbitrated single-version sync).'
              },
              range: isShadow
                ? { start: { line: 2, character: 2 }, end: { line: 2, character: 20 } }
                : { start: { line: 7, character: 8 }, end: { line: 7, character: 19 } }
            }
          }
        ]
      }
    }
    return { responses: [] }
  }
  return {}
}

export function installFixtureLspEnvironment(): void {
  const pushListeners = new Set<(event: LspServerPushEvent) => void>()
  const telemetry: DiffFixtureLspTelemetry = {
    modeAOpenedUris: [],
    shadowOpenedBeforeHover: 0,
    shadowOpenedUris: [],
    closedUris: [],
    hoverRequests: []
  }
  activeTelemetry = telemetry

  const session: LspSessionStatusSnapshot = {
    sessionKey: 'local|/workspace|vtsls',
    serverId: 'vtsls',
    displayName: 'TypeScript (vtsls)',
    languageIds: ['typescript'],
    state: 'ready',
    projectRoot: '/workspace',
    executionHostId: 'local',
    diffSnapshotStrategy: 'shadow-sibling',
    trustedWorkspace: true,
    capabilities: {
      hoverProvider: true,
      definitionProvider: true,
      referencesProvider: true
    }
  }

  const emitPush = (event: LspServerPushEvent): void => {
    queueMicrotask(() => {
      for (const cb of pushListeners) {
        cb(event)
      }
    })
  }

  const client = createLspRuntimeClient({
    subscribeRuntimeRpc: async (_target, _method, _params, handlers) => {
      const forward = (ev: LspServerPushEvent): void => handlers.onEvent(ev, 'fixture-runtime')
      pushListeners.add(forward)
      emitPush({ type: 'sessionStatus', session })
      return {
        unsubscribe: () => {
          pushListeners.delete(forward)
        }
      }
    },
    callHostRoute: async <TResult>(_route: unknown, method: string, rawParams: unknown) => {
      const response = dispatchMockHostRoute(method, rawParams, session, telemetry, emitPush)
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Mock host route dispatcher returns fixture payloads matching each method's TResult contract.
      return response as TResult
    }
  })

  const registry = new MonacoLspCapabilityRegistry({ monaco, client })
  setMonacoLspCapabilityRegistryForTesting(registry)
}

export async function waitForFixtureElement<T extends Element>(
  root: ParentNode,
  selector: string,
  timeoutMs = 5000
): Promise<T> {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    const found = root.querySelector<T>(selector)
    if (found) {
      return found
    }
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error(`Timed out waiting for selector: ${selector}`)
}

export async function triggerHoverOnDiffPaneToken(
  paneRoot: HTMLElement,
  tokenText: string,
  fallbackLine: number,
  fallbackCol: number,
  side: 'original' | 'modified'
): Promise<void> {
  await waitForFixtureElement(paneRoot, '.view-line')
  const spans = Array.from(paneRoot.querySelectorAll<HTMLElement>('.view-line span'))
  const targetSpan = spans.find((el) => el.textContent?.includes(tokenText))
  if (targetSpan) {
    const rect = targetSpan.getBoundingClientRect()
    const cx = rect.left + Math.min(12, Math.max(2, rect.width / 2))
    const cy = rect.top + rect.height / 2
    targetSpan.dispatchEvent(
      new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: cx, clientY: cy })
    )
    targetSpan.dispatchEvent(
      new MouseEvent('mouseover', { bubbles: true, cancelable: true, clientX: cx, clientY: cy })
    )
  }

  await new Promise((r) => setTimeout(r, 380))
  const visibleHover = Array.from(document.querySelectorAll<HTMLElement>('.monaco-hover')).some(
    (el) => el.getBoundingClientRect().height > 0 && el.textContent?.trim()
  )
  if (!visibleHover) {
    const targetModel = monaco.editor
      .getModels()
      .find((m) => m.uri.scheme === 'diff' && m.uri.authority.includes(side))
    const targetUri = targetModel?.uri.toString()
    const codeEditor = monaco.editor
      .getEditors()
      .find((ed) => ed.getModel()?.uri.toString() === targetUri)
    if (codeEditor) {
      codeEditor.setPosition({ lineNumber: fallbackLine, column: fallbackCol })
      await codeEditor.getAction('editor.action.showHover')?.run()
    }
  }
  await waitForFixtureElement(document, '.monaco-hover .hover-contents')
}
