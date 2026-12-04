import { useRef, useState } from 'react'
import type { editor as monacoEditor } from 'monaco-editor'
import { defineFixture } from '../../../../component-fixtures/component-fixture'
import { combinedDiffViewportAttributes } from '../../combined-diff/scroll-viewport/combined-diff-viewport'
import { DiffSectionItem } from '../sections/DiffSectionItem'
import type { DiffSection } from '../sections/diff-section-types'
import {
  FIXTURE_MODIFIED_CODE,
  FIXTURE_ORIGINAL_CODE,
  getActiveDiffFixtureTelemetry,
  installFixtureLspEnvironment,
  triggerHoverOnDiffPaneToken,
  waitForFixtureElement
} from './diff-lsp-projection.test-fixture'
import DiffViewer from './DiffViewer'

function DualModeDiffDemo({ badgeId }: { badgeId: string }): React.JSX.Element {
  return (
    <div className="flex flex-col gap-2 rounded-md border border-border bg-card p-3">
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span className="font-medium text-foreground">
          src/pricing.ts — Working Tree Dual-Mode Diff (Original: Mode B Shadow · Modified: Mode A)
        </span>
        <span data-testid={badgeId} className="font-mono text-[11px]" />
      </div>
      <div className="flex h-[280px] w-full flex-col overflow-hidden rounded border border-border">
        <DiffViewer
          modelKey={`fixture-diff:${badgeId}`}
          modelOwnerKey={`owner:${badgeId}`}
          originalContent={FIXTURE_ORIGINAL_CODE}
          modifiedContent={FIXTURE_MODIFIED_CODE}
          language="typescript"
          filePath="/workspace/src/pricing.ts"
          relativePath="src/pricing.ts"
          workspaceRootPath="/workspace"
          editable
          sideBySide
        />
      </div>
    </div>
  )
}

export const originalShadowHoverZeroSquiggles = defineFixture({
  width: 1080,
  setup: installFixtureLspEnvironment,
  render: () => <DualModeDiffDemo badgeId="orig-hover-telemetry" />,
  interact: async (frame) => {
    const origPane = await waitForFixtureElement<HTMLElement>(
      frame,
      '.monaco-diff-editor .editor.original'
    )
    await waitForFixtureElement(frame, '.monaco-diff-editor .editor.modified .squiggly-error')
    const telemetry = getActiveDiffFixtureTelemetry()
    telemetry.shadowOpenedBeforeHover = telemetry.shadowOpenedUris.length
    if (telemetry.shadowOpenedBeforeHover !== 0) {
      throw new Error('Expected zero shadow didOpen calls before interactive hover!')
    }
    await triggerHoverOnDiffPaneToken(origPane, 'legacyDiscountRate', 3, 6, 'original')
    const origSquiggles = origPane.querySelectorAll('.squiggly-error, .squiggly-warning').length
    if (origSquiggles !== 0) {
      throw new Error(`Expected 0 squiggles on historical original pane, found ${origSquiggles}`)
    }
    const badge = frame.querySelector('[data-testid="orig-hover-telemetry"]')
    if (badge) {
      badge.textContent = `preHoverShadowOpens=${telemetry.shadowOpenedBeforeHover} | lazyShadowOpens=${telemetry.shadowOpenedUris.length} | origSquiggles=${origSquiggles}`
    }
  }
})

export const modifiedModeAHoverAndDiagnostics = defineFixture({
  width: 1080,
  setup: installFixtureLspEnvironment,
  render: () => <DualModeDiffDemo badgeId="mod-hover-telemetry" />,
  interact: async (frame) => {
    const modPane = await waitForFixtureElement<HTMLElement>(
      frame,
      '.monaco-diff-editor .editor.modified'
    )
    await waitForFixtureElement(modPane, '.squiggly-error')
    await triggerHoverOnDiffPaneToken(modPane, 'brokenTotal', 8, 11, 'modified')
    const telemetry = getActiveDiffFixtureTelemetry()
    const badge = frame.querySelector('[data-testid="mod-hover-telemetry"]')
    if (badge) {
      badge.textContent = `modeAOpens=${telemetry.modeAOpenedUris.length} | shadowOpens=${telemetry.shadowOpenedUris.length} | modSquiggle=active`
    }
  }
})

function CombinedDiffViewportDemo(): React.JSX.Element {
  const [sections, setSections] = useState<DiffSection[]>([
    {
      key: 'unstaged:src/pricing.ts',
      path: 'src/pricing.ts',
      status: 'M',
      area: 'unstaged',
      added: 4,
      removed: 3,
      originalContent: FIXTURE_ORIGINAL_CODE,
      modifiedContent: FIXTURE_MODIFIED_CODE,
      collapsed: false,
      loading: false,
      dirty: false,
      diffResult: {
        kind: 'text',
        originalContent: FIXTURE_ORIGINAL_CODE,
        modifiedContent: FIXTURE_MODIFIED_CODE,
        originalIsBinary: false,
        modifiedIsBinary: false
      },
      largeDiffRenderLimit: null
    },
    {
      key: 'staged:src/staged-snapshot.ts',
      path: 'src/staged-snapshot.ts',
      status: 'M',
      area: 'staged',
      added: 1,
      removed: 1,
      originalContent: 'export const v = 1;\n',
      modifiedContent: 'export const v = 2;\n',
      collapsed: false,
      loading: false,
      dirty: false,
      diffResult: {
        kind: 'text',
        originalContent: 'export const v = 1;\n',
        modifiedContent: 'export const v = 2;\n',
        originalIsBinary: false,
        modifiedIsBinary: false
      },
      largeDiffRenderLimit: null
    },
    {
      key: 'unstaged:src/offscreen-below-fold.ts',
      path: 'src/offscreen-below-fold.ts',
      status: 'M',
      area: 'unstaged',
      added: 1,
      removed: 1,
      originalContent: 'export const off = 0;\n',
      modifiedContent: 'export const off = 1;\n',
      collapsed: false,
      loading: false,
      dirty: false,
      diffResult: {
        kind: 'text',
        originalContent: 'export const off = 0;\n',
        modifiedContent: 'export const off = 1;\n',
        originalIsBinary: false,
        modifiedIsBinary: false
      },
      largeDiffRenderLimit: null
    }
  ])
  const [heights, setHeights] = useState<Record<number, number>>({ 0: 210, 1: 110, 2: 210 })
  const modifiedEditorsRef = useRef(new Map<number, monacoEditor.IStandaloneCodeEditor>())
  const saveRef = useRef(async () => {})

  return (
    <div className="flex flex-col gap-2 rounded-md border border-border bg-card p-3">
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span className="font-medium text-foreground">
          CombinedDiff Viewport Throttling (150ms Stationary Gate · Offscreen & Staged Suppressed)
        </span>
        <span data-testid="combined-viewport-telemetry" className="font-mono text-[11px]" />
      </div>
      <div
        {...combinedDiffViewportAttributes}
        className="h-[340px] overflow-auto rounded border border-border bg-background scrollbar-editor"
      >
        {sections.map((section, idx) => (
          <div key={section.key} style={idx === 1 ? { marginBottom: 220 } : undefined}>
            <DiffSectionItem
              section={section}
              index={idx}
              isBranchMode={false}
              sideBySide
              isDark={document.documentElement.classList.contains('dark')}
              sectionHeight={heights[idx]}
              workspaceRootPath="/workspace"
              loadSection={() => {}}
              retrySection={() => {}}
              toggleSection={(i) =>
                setSections((prev) =>
                  prev.map((s, j) => (j === i ? { ...s, collapsed: !s.collapsed } : s))
                )
              }
              openSection={() => {}}
              openSectionTitle="Open in editor"
              setSectionHeights={setHeights}
              setSections={setSections}
              modifiedEditorsRef={modifiedEditorsRef}
              handleSectionSaveRef={saveRef}
            />
          </div>
        ))}
      </div>
    </div>
  )
}

export const combinedDiffViewportThrottling = defineFixture({
  width: 1080,
  setup: installFixtureLspEnvironment,
  render: () => <CombinedDiffViewportDemo />,
  interact: async (frame) => {
    await new Promise((r) => setTimeout(r, 260))
    await waitForFixtureElement(frame, '.monaco-diff-editor .editor.modified .squiggly-error')
    const telemetry = getActiveDiffFixtureTelemetry()
    if (
      telemetry.modeAOpenedUris.some((uri) => uri.includes('offscreen-below-fold.ts')) ||
      telemetry.modeAOpenedUris.some((uri) => uri.includes('staged-snapshot.ts'))
    ) {
      throw new Error(
        `Offscreen or staged section unexpectedly sent didOpen: ${JSON.stringify(telemetry.modeAOpenedUris)}`
      )
    }
    const badge = frame.querySelector('[data-testid="combined-viewport-telemetry"]')
    if (badge) {
      badge.textContent = `settledModeAOpens=${telemetry.modeAOpenedUris.length} (pricing.ts only) | offscreenOpens=0 | stagedOpens=0`
    }
  }
})
