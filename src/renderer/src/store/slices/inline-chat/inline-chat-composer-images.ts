import { isAgentInlineImagePath } from '../../../../../shared/native-chat/input/composer/agent-inline-image-types'
import {
  IMAGE_PROMPT_MARKER,
  imageReferencesToPromptMarkers,
  promptMarkersToImageReferences
} from '../../../../../shared/native-chat/transcript/images/native-chat-sent-image-prompt-markers'
import type { InlineChatComposerState, InlineChatRecovery } from './inline-chat-store-types'

function imageIds(paths: readonly string[], prefix: string): string[] {
  return paths.flatMap((path, index) =>
    isAgentInlineImagePath(path) ? [`${prefix}:${index}`] : []
  )
}

export function remapInlineChatImageMarkers(text: string, ids: string[], next: string[]): string {
  if (ids.every((id, index) => next[index] === id) || !IMAGE_PROMPT_MARKER.test(text)) {
    return text
  }
  const literals: string[] = []
  const protectedText = text.replace(/^ {0,3}>[^\n]*|\[Image\]\(orca-image:|\0/gm, (token) => {
    literals.push(token)
    return '\0'
  })
  const chips = promptMarkersToImageReferences(protectedText, ids)
  let index = 0
  return imageReferencesToPromptMarkers(chips, next).replaceAll('\0', () => literals[index++])
}

export function appendInlineChatRecovery(
  prefix: InlineChatRecovery | undefined,
  addition: InlineChatRecovery
): InlineChatRecovery {
  if (!prefix) {
    return addition
  }
  const firstLocal = imageIds(prefix.paths, 'first')
  const firstRemote = imageIds(prefix.uploadedPaths ?? [], 'first-stored')
  const lastLocal = imageIds(addition.paths, 'last')
  const lastRemote = imageIds(addition.uploadedPaths ?? [], 'last-stored')
  const order = [...firstLocal, ...lastLocal, ...firstRemote, ...lastRemote]
  const first = remapInlineChatImageMarkers(prefix.text, [...firstLocal, ...firstRemote], order)
  const last = remapInlineChatImageMarkers(addition.text, [...lastLocal, ...lastRemote], order)
  return {
    text: [first, last].filter(Boolean).join('\n\n'),
    paths: [...prefix.paths, ...addition.paths],
    uploadedPaths: [...(prefix.uploadedPaths ?? []), ...(addition.uploadedPaths ?? [])],
    error: addition.error ?? prefix.error
  }
}

export function changeInlineChatPaths(
  current: InlineChatComposerState,
  change: { add: string[] } | { remove: number }
): InlineChatComposerState {
  const local = current.paths
  const remote = current.uploadedPaths ?? []
  const paths =
    'add' in change
      ? [...local, ...new Set(change.add.filter((path) => !local.includes(path)))]
      : local.filter((_, index) => index !== change.remove)
  const uploadedPaths =
    'add' in change ? remote : remote.filter((_, index) => index + local.length !== change.remove)
  const ids = [...imageIds(local, 'local'), ...imageIds(remote, 'stored')]
  const next =
    'add' in change
      ? [...imageIds(paths, 'local'), ...imageIds(remote, 'stored')]
      : ids.filter(
          (id) =>
            id !==
            (change.remove < local.length
              ? `local:${change.remove}`
              : `stored:${change.remove - local.length}`)
        )
  const text = remapInlineChatImageMarkers(current.text, ids, next)
  return {
    ...current,
    text,
    paths,
    uploadedPaths,
    selection: undefined,
    attempt: undefined,
    error: undefined
  }
}
