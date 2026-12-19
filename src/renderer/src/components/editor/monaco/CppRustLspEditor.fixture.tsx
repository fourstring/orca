import { useState } from 'react'
import type { LspSessionStatusSnapshot } from '../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { useAppStore } from '@/store/index'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { defineFixture } from '../../../component-fixtures/component-fixture'
import type { LspRuntimeClient } from '@/runtime/lsp/lsp-runtime-client'
import { monaco } from '@/lib/editor/monaco/monaco-setup'
import {
  MonacoLspCapabilityRegistry,
  setMonacoLspCapabilityRegistryForTesting
} from '@/lib/editor/lsp/monaco-bridge/monaco-lsp-capability-registry'
import { CLANGD_SWITCH_SOURCE_HEADER_ACTION_ID } from '@/lib/editor/lsp/workbench/clangd-switch-source-header'
import { EditorLspStatusIndicator } from '../lsp-status/EditorLspStatusIndicator'
import {
  CLANGD_SESSION,
  CPP_HDR_CODE,
  CPP_HDR_PATH,
  CPP_SRC_CODE,
  CPP_SRC_OPEN,
  CPP_SRC_PATH,
  createCppRustFixtureLspClient,
  fixtureWorktree,
  makeCppRustFixtureStore,
  RUST_CODE,
  RUST_OPEN,
  RUST_SESSION
} from './cpp-rust-lsp-fixture-data'
import MonacoEditor from './MonacoEditor'

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function waitUntil(pred: () => boolean, timeoutMs = 5000): Promise<boolean> {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await wait(50)) {
    if (pred()) {
      return true
    }
  }
  return false
}

function syncFixtureMonacoTheme(frame: HTMLElement): void {
  const isDark =
    document.documentElement.classList.contains('dark') || frame.closest('.dark') !== null
  monaco.editor.setTheme(isDark ? 'vs-dark' : 'vs')
}

function installFixtureClient(sessions: LspSessionStatusSnapshot[]): LspRuntimeClient {
  const client = createCppRustFixtureLspClient(sessions)
  setMonacoLspCapabilityRegistryForTesting(new MonacoLspCapabilityRegistry({ client }))
  return client
}

let activeCppClient: LspRuntimeClient
let activeRustClient: LspRuntimeClient

function FixtureEditorShell(props: {
  heightClass: string
  header: React.ReactNode
  footerLeft: string
  filePath: string
  relativePath: string
  content: string
  language: string
  client: LspRuntimeClient
}): React.JSX.Element {
  return (
    <div className={`flex ${props.heightClass} w-full flex-col bg-editor-surface text-foreground`}>
      <div className="flex h-8 items-center justify-between border-b border-border bg-card px-3 text-xs">
        {props.header}
      </div>
      <div className="min-h-0 flex-1">
        <MonacoEditor
          fileId={props.filePath}
          filePath={props.filePath}
          viewStateKey={`fixture:${props.filePath}`}
          relativePath={props.relativePath}
          content={props.content}
          language={props.language}
          worktreeId={fixtureWorktree.id}
          onContentChange={() => {}}
          onSave={() => {}}
        />
      </div>
      <div className="flex h-6 items-center justify-between border-t border-border bg-card px-3 text-[11px] text-muted-foreground">
        <span>{props.footerLeft}</span>
        <EditorLspStatusIndicator client={props.client} />
      </div>
    </div>
  )
}

function CppHeaderSwitchFixtureView(): React.JSX.Element {
  const activeFileId = useAppStoreKey('activeFileId') ?? CPP_SRC_PATH
  const [switchedToHeader, setSwitchedToHeader] = useState(false)
  const isHeader = activeFileId === CPP_HDR_PATH || switchedToHeader
  const relativePath = isHeader ? 'include/tensor_kernel.hpp' : 'src/tensor_kernel.cpp'
  return (
    <FixtureEditorShell
      heightClass="h-[360px]"
      filePath={isHeader ? CPP_HDR_PATH : CPP_SRC_PATH}
      relativePath={relativePath}
      content={isHeader ? CPP_HDR_CODE : CPP_SRC_CODE}
      language="cpp"
      footerLeft={relativePath}
      client={activeCppClient}
      header={
        <>
          <div className="flex items-center gap-2 font-mono">
            <span className={isHeader ? 'text-muted-foreground' : 'font-medium text-foreground'}>
              src/tensor_kernel.cpp
            </span>
            <span className="text-muted-foreground">/</span>
            <span className={isHeader ? 'font-medium text-foreground' : 'text-muted-foreground'}>
              include/tensor_kernel.hpp
            </span>
          </div>
          <button
            type="button"
            className="rounded border border-border px-2 py-0.5 text-[11px] text-muted-foreground"
            onClick={() => setSwitchedToHeader((prev) => !prev)}
          >
            Alt+O Switch Header / Source
          </button>
        </>
      }
    />
  )
}

function RustInlayHintsFixtureView(): React.JSX.Element {
  return (
    <FixtureEditorShell
      heightClass="h-[340px]"
      filePath={RUST_OPEN.filePath}
      relativePath={RUST_OPEN.relativePath}
      content={RUST_CODE}
      language="rust"
      footerLeft="Chained iterator inlay hints"
      client={activeRustClient}
      header={
        <>
          <span className="font-mono">crates/scheduler/src/pipeline.rs</span>
          <span className="text-[11px] text-muted-foreground">
            hunk-mapped diff · RUST_SRC_PATH
          </span>
        </>
      }
    />
  )
}

export const cppClangdDiagnosticsAndHeaderSwitch = defineFixture({
  width: 960,
  store: makeCppRustFixtureStore(CPP_SRC_OPEN),
  setup: () => {
    activeCppClient = installFixtureClient([CLANGD_SESSION])
  },
  render: () => <CppHeaderSwitchFixtureView />,
  interact: async (frame) => {
    await waitUntil(() => frame.querySelector('.view-lines') !== null)
    await waitUntil(() => frame.querySelector('.squiggly-error') !== null)
    syncFixtureMonacoTheme(frame)
    const activeEditor = monaco.editor.getEditors().find((c) => {
      const node = c.getDomNode()
      return node !== null && frame.contains(node)
    })
    const switchAction = activeEditor?.getAction(CLANGD_SWITCH_SOURCE_HEADER_ACTION_ID)
    if (!switchAction) {
      throw new Error(`Expected ${CLANGD_SWITCH_SOURCE_HEADER_ACTION_ID} action`)
    }
    await switchAction.run()
    const switched = await waitUntil(
      () =>
        useAppStore.getState().activeFileId === CPP_HDR_PATH &&
        (frame.querySelector('.view-lines')?.textContent ?? '').includes('struct') &&
        frame.querySelector('.squiggly-error') !== null
    )
    if (!switched) {
      throw new Error('Header/source switch did not open include/tensor_kernel.hpp')
    }
    syncFixtureMonacoTheme(frame)
    await wait(150)
  }
})

export const rustAnalyzerInlayHintsAndStatus = defineFixture({
  width: 960,
  store: makeCppRustFixtureStore(RUST_OPEN),
  setup: () => {
    activeRustClient = installFixtureClient([RUST_SESSION])
  },
  render: () => <RustInlayHintsFixtureView />,
  interact: async (frame) => {
    await waitUntil(() => frame.querySelector('.view-lines') !== null)
    syncFixtureMonacoTheme(frame)
    const hintsPainted = await waitUntil(() => {
      const text = (frame.querySelector('.view-lines')?.textContent ?? '').replace(/\u00a0/g, ' ')
      return text.includes("Iter<'_, Batch>") && text.includes('Vec<usize>')
    })
    if (
      !hintsPainted ||
      !(await waitUntil(() => (frame.textContent ?? '').includes('rust-analyzer')))
    ) {
      throw new Error('Expected rust-analyzer inlay hints and status indicator')
    }
    await wait(150)
  }
})
