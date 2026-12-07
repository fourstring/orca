import {
  auxiliaryEditorDeckRecordSchema,
  type AuxiliaryEditorDeckRecord
} from './auxiliary-editor-deck-types'
import { isAuxiliaryDeckGetResult } from './window-bus-protocol'

export type HydratableAuxiliaryDeckResolution =
  | { status: 'empty' }
  | { status: 'hydrated'; deck: AuxiliaryEditorDeckRecord }
  | { status: 'locked' }

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function rawMapHasNonEmptyArray(record: Record<string, unknown>, key: string): boolean {
  const bucketMap = record[key]
  if (!isPlainRecord(bucketMap)) {
    return false
  }
  return Object.values(bucketMap).some((list) => Array.isArray(list) && list.length > 0)
}

function rawDeckHasStoredItems(rawDeck: Record<string, unknown>): boolean {
  return (
    rawMapHasNonEmptyArray(rawDeck, 'deckOpenFilesByWorkspace') ||
    rawMapHasNonEmptyArray(rawDeck, 'deckTabsByWorkspace')
  )
}

export function parsedAuxiliaryDeckHasItems(deck: AuxiliaryEditorDeckRecord): boolean {
  return (
    Object.values(deck.deckOpenFilesByWorkspace).some((files) => files.length > 0) ||
    Object.values(deck.deckTabsByWorkspace).some((tabs) => tabs.length > 0)
  )
}

/** Classifies a `getAuxiliaryDecks` IPC reply; locks persistence on fenced, unavailable, corrupt, or unsalvageable payloads. */
export function parseHydratableAuxiliaryDeckResponse(
  rawResponse: unknown
): HydratableAuxiliaryDeckResolution {
  if (!isAuxiliaryDeckGetResult(rawResponse) || rawResponse.status !== 'ok') {
    return { status: 'locked' }
  }
  if (rawResponse.deck === null) {
    return { status: 'empty' }
  }
  if (!isPlainRecord(rawResponse.deck)) {
    return { status: 'locked' }
  }
  const parsed = auxiliaryEditorDeckRecordSchema.safeParse(rawResponse.deck)
  if (!parsed.success) {
    return { status: 'locked' }
  }
  if (rawDeckHasStoredItems(rawResponse.deck) && !parsedAuxiliaryDeckHasItems(parsed.data)) {
    return { status: 'locked' }
  }
  return { status: 'hydrated', deck: parsed.data }
}
