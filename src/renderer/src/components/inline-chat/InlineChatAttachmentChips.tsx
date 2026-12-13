import { X } from 'lucide-react'
import { Button } from '@/components/ui/button'

export function InlineChatAttachmentChips({
  paths,
  disabled,
  onRemove
}: {
  paths: readonly string[]
  disabled: boolean
  onRemove: (index: number) => void
}): React.JSX.Element | null {
  if (!paths.length) {
    return null
  }
  const occurrences = new Map<string, number>()
  const chips = paths.map((path) => {
    const occurrence = occurrences.get(path) ?? 0
    occurrences.set(path, occurrence + 1)
    return { path, key: `${path}:${occurrence}` }
  })
  return (
    <div className="scrollbar-sleek flex gap-1 overflow-x-auto">
      {chips.map(({ path, key }, index) => (
        <Button
          key={key}
          variant="secondary"
          size="xs"
          className="max-w-40"
          disabled={disabled}
          onClick={() => onRemove(index)}
        >
          <span className="truncate font-mono">{path.split(/[\\/]/).at(-1)}</span>
          <X className="size-3" />
        </Button>
      ))}
    </div>
  )
}
