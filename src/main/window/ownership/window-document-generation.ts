import type { WebContents } from 'electron'

type DocGenWatchableWebContents = Pick<WebContents, 'id' | 'isDestroyed'> & {
  on?: {
    (event: 'did-navigate', listener: () => void): unknown
    (event: 'render-process-gone', listener: () => void): unknown
  }
}

type DocGenRecord = {
  generation: number
  readonly listeners: Set<(docToken: string) => void>
  installed: boolean
}

const records = new WeakMap<object, DocGenRecord>()

function recordFor(contents: DocGenWatchableWebContents): DocGenRecord {
  let record = records.get(contents)
  if (!record) {
    record = { generation: 1, listeners: new Set(), installed: false }
    records.set(contents, record)
  }
  if (!record.installed && typeof contents.on === 'function') {
    record.installed = true
    const bump = (): void => {
      record!.generation += 1
      const token = `${contents.id}:${record!.generation}`
      for (const listener of record!.listeners) {
        try {
          listener(token)
        } catch {
          // Navigation listeners must not disrupt Electron webContents events.
        }
      }
    }
    contents.on('did-navigate', bump)
    contents.on('render-process-gone', bump)
  }
  return record
}

export function getWindowDocumentGeneration(contents: DocGenWatchableWebContents): number {
  return recordFor(contents).generation
}

export function windowDocTokenOf(contents: DocGenWatchableWebContents): string {
  return `${contents.id}:${getWindowDocumentGeneration(contents)}`
}

export function watchWindowDocumentGeneration(
  contents: DocGenWatchableWebContents,
  listener: (docToken: string) => void
): () => void {
  const record = recordFor(contents)
  record.listeners.add(listener)
  return () => {
    record.listeners.delete(listener)
  }
}
