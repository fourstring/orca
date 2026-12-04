import { ITextModelService } from 'monaco-editor/esm/vs/editor/common/services/resolverService.js'
import { StandaloneServices } from 'monaco-editor/esm/vs/editor/standalone/browser/standaloneServices.js'
import type { InternalStandaloneTextModelService } from './orca-peek-model-reference-service'

function isStandaloneTextModelService(value: unknown): value is InternalStandaloneTextModelService {
  return (
    typeof value === 'object' &&
    value !== null &&
    'createModelReference' in value &&
    typeof value.createModelReference === 'function'
  )
}

export function resolveStandaloneTextModelService(): InternalStandaloneTextModelService | null {
  try {
    const service = StandaloneServices.get(ITextModelService)
    return isStandaloneTextModelService(service) ? service : null
  } catch {
    return null
  }
}
