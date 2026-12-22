import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { RemoteFileBrowser } from '@/components/sidebar/host-path-browser/RemoteFileBrowser'
import { useTranslate } from '@/i18n/use-translate'

type RemoteProjectMemberPickerDialogProps = {
  open: boolean
  runtimeEnvironmentId: string
  initialPath: string
  onOpenChange: (open: boolean) => void
  onSelect: (pickedPath: string) => void
}

export function RemoteProjectMemberPickerDialog({
  open,
  runtimeEnvironmentId,
  initialPath,
  onOpenChange,
  onSelect
}: RemoteProjectMemberPickerDialogProps): React.JSX.Element {
  const t = useTranslate()
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="min-w-0 overflow-hidden sm:max-w-lg [&>*]:min-w-0">
        <DialogHeader>
          <DialogTitle>
            {t(
              'auto.components.sidebar.AddRepoServerStartStep.ac66a3ed2d',
              'Browse host filesystem'
            )}
          </DialogTitle>
          <DialogDescription>
            {t(
              'auto.components.sidebar.AddRepoServerStartStep.0f8aba944c',
              'Navigate to a directory and click Select to choose it.'
            )}
          </DialogDescription>
        </DialogHeader>
        {open ? (
          <RemoteFileBrowser
            key={`${runtimeEnvironmentId}:${initialPath}`}
            runtimeEnvironmentId={runtimeEnvironmentId}
            initialPath={initialPath}
            onSelect={onSelect}
            onCancel={() => onOpenChange(false)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}
