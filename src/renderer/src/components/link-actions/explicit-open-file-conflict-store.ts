import type { ExplicitOpenFileConflictTab } from '../../../../shared/window-ownership/window-open-file'

export type ExplicitOpenFileConflictChoice = 'reveal' | 'move' | 'cancel'

export type ExplicitOpenFileConflictPrompt = {
  readonly id: number
  readonly fileName: string
  readonly holderWindowNumber: number
  readonly holderTitle: string
  readonly targetLabel: string
  readonly relatedTabs: readonly ExplicitOpenFileConflictTab[]
  readonly resolve: (choice: ExplicitOpenFileConflictChoice) => void
}

type Listener = () => void

let nextPromptId = 1
let queue: ExplicitOpenFileConflictPrompt[] = []
const listeners = new Set<Listener>()

function emit(): void {
  for (const listener of listeners) {
    listener()
  }
}

export function subscribeExplicitOpenFileConflict(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getActiveExplicitOpenFileConflict(): ExplicitOpenFileConflictPrompt | null {
  return queue[0] ?? null
}

export function requestExplicitOpenFileConflictChoice(
  options: Omit<ExplicitOpenFileConflictPrompt, 'id' | 'resolve'>
): Promise<ExplicitOpenFileConflictChoice> {
  return new Promise<ExplicitOpenFileConflictChoice>((resolve) => {
    queue = [...queue, { ...options, id: nextPromptId++, resolve }]
    emit()
  })
}

export function settleExplicitOpenFileConflict(
  prompt: ExplicitOpenFileConflictPrompt,
  choice: ExplicitOpenFileConflictChoice
): void {
  prompt.resolve(choice)
  queue = queue.filter((entry) => entry.id !== prompt.id)
  emit()
}
