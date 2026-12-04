import { createRoot } from 'react-dom/client'
import type { LspChangeAnnotation } from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  ConfirmationDialogSurface,
  type ConfirmationDialogRequest
} from '@/components/dismiss/confirmation/ConfirmationDialogSurface'
import {
  getMountedConfirmationDialog,
  type ConfirmationDialogOptions
} from '@/components/dismiss/confirmation/confirmation-dialog-context'
import { translate } from '@/i18n/i18n'

let nextStandaloneConfirmId = 1

function buildWorkspaceEditConfirmationOptions(
  annotations: readonly LspChangeAnnotation[],
  label?: string
): ConfirmationDialogOptions {
  const title = label
    ? translate('editor.lspWorkspaceEdit.confirmNamedTitle', 'Apply "{{label}}"?', { label })
    : translate('editor.lspWorkspaceEdit.confirmTitle', 'Apply workspace refactoring?')
  const description = annotations
    .map((ann) => (ann.description ? `${ann.label} — ${ann.description}` : ann.label))
    .join('\n')

  return {
    title,
    description,
    confirmLabel: translate('editor.lspWorkspaceEdit.confirmApply', 'Apply'),
    surface: 'security',
    initialFocus: 'confirm',
    ignoresOpeningGesture: 'buttons'
  }
}

/**
 * Non-blocking confirmation prompt backed by Orca's unified shadcn `Dialog` (`ConfirmationDialogSurface`).
 * Uses the app-level `ConfirmationDialogProvider` queue when mounted, and portals a standalone
 * `ConfirmationDialogSurface` instance in isolated fixtures or tests without blocking the renderer thread.
 */
export function confirmWorkspaceEditWithDialog(
  annotations: readonly LspChangeAnnotation[],
  label?: string
): Promise<boolean> {
  const options = buildWorkspaceEditConfirmationOptions(annotations, label)
  const mountedConfirm = getMountedConfirmationDialog()
  if (mountedConfirm) {
    return mountedConfirm(options)
  }

  if (typeof document === 'undefined' || !document.body) {
    return Promise.resolve(false)
  }

  return new Promise<boolean>((resolve) => {
    const host = document.createElement('div')
    host.dataset.lspWorkspaceEditConfirmHost = ''
    document.body.appendChild(host)
    const root = createRoot(host)
    let settled = false

    const finish = (confirmed: boolean): void => {
      if (settled) {
        return
      }
      settled = true
      root.render(<ConfirmationDialogSurface activeRequest={null} onSettle={() => {}} />)
      queueMicrotask(() => {
        root.unmount()
        host.remove()
      })
      resolve(confirmed)
    }

    const request: ConfirmationDialogRequest = {
      id: nextStandaloneConfirmId++,
      options,
      resolve: finish
    }

    root.render(
      <ConfirmationDialogSurface
        activeRequest={request}
        onSettle={(_req, confirmed) => finish(confirmed)}
      />
    )
  })
}
