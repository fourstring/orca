import { Copy, ExternalLink, FileText, Globe } from 'lucide-react'
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu'
import { LinkActionDropdownWindowTargets } from '@/components/link-actions/LinkActionWindowTargets'
import { useTranslate } from '@/i18n/use-translate'
import type { FileLinkActions } from '../links/files/terminal-file-link-actions'

export function TerminalContextMenuFileLinkItems({
  fileLink
}: {
  readonly fileLink: FileLinkActions
}): React.JSX.Element {
  const t = useTranslate()
  const rows = [fileLink.primary, fileLink.alternate, ...(fileLink.secondaryActions ?? [])]
  return (
    <>
      {rows.map((action) =>
        action ? (
          <DropdownMenuItem key={action.label} onSelect={() => void action.run()}>
            {action.external === true ? (
              <ExternalLink />
            ) : action.external === false ? (
              <Globe />
            ) : (
              <FileText />
            )}
            {action.label}
          </DropdownMenuItem>
        ) : null
      )}
      {fileLink.windowTargets ? (
        <LinkActionDropdownWindowTargets source={fileLink.windowTargets} />
      ) : null}
      <DropdownMenuItem
        onSelect={() => {
          void window.api.ui.writeClipboardText(fileLink.destination).catch(() => {})
        }}
      >
        <Copy />
        {t(
          'auto.components.terminal.pane.TerminalLinkActionPopover.copyFilePath',
          'Copy file path'
        )}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
    </>
  )
}
