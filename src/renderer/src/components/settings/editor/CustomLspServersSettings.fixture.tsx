import { useState } from 'react'
import type { CustomLspServerConfig } from '../../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import { defineFixture } from '../../../component-fixtures/component-fixture'
import { CustomLspServersSettings } from './CustomLspServersSettings'

const SAMPLE_SERVERS: CustomLspServerConfig[] = [
  {
    id: 'gopls',
    enabled: true,
    languageIds: ['go', 'gomod'],
    command: 'gopls',
    args: ['serve']
  },
  {
    id: 'zls',
    enabled: false,
    languageIds: ['zig'],
    command: 'zls'
  }
]

function StatefulPreview({ initial }: { initial: CustomLspServerConfig[] }) {
  const [servers, setServers] = useState<CustomLspServerConfig[]>(initial)
  return (
    <div className="settings-view-shell bg-background p-4">
      <CustomLspServersSettings servers={servers} onChange={setServers} forceVisible />
    </div>
  )
}

function setInputValue(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

export const populated = defineFixture({
  width: 680,
  render: () => <StatefulPreview initial={SAMPLE_SERVERS} />
})

export const empty = defineFixture({
  width: 680,
  render: () => <StatefulPreview initial={[]} />
})

export const addServerForm = defineFixture({
  width: 680,
  render: () => <StatefulPreview initial={SAMPLE_SERVERS} />,
  interact: async (frame) => {
    const addButton = frame.querySelector<HTMLButtonElement>('[data-custom-lsp-add]')
    if (!addButton) {
      throw new Error('Expected Add server button to render')
    }
    addButton.click()
    for (let i = 0; i < 30; i += 1) {
      if (frame.querySelector('[data-custom-lsp-field="id"]')) {
        break
      }
      await new Promise((resolve) => requestAnimationFrame(resolve))
    }
    const idInput = frame.querySelector<HTMLInputElement>('[data-custom-lsp-field="id"]')
    const langInput = frame.querySelector<HTMLInputElement>('[data-custom-lsp-field="languages"]')
    const cmdInput = frame.querySelector<HTMLInputElement>('[data-custom-lsp-field="command"]')
    const argsInput = frame.querySelector<HTMLInputElement>('[data-custom-lsp-field="args"]')
    if (!idInput || !langInput || !cmdInput || !argsInput) {
      throw new Error('Expected add server form inputs to render')
    }
    setInputValue(idInput, 'lua-language-server')
    setInputValue(langInput, 'lua')
    setInputValue(cmdInput, 'lua-language-server')
    setInputValue(argsInput, '--locale=en-us')
    await new Promise((resolve) => requestAnimationFrame(resolve))
  }
})
