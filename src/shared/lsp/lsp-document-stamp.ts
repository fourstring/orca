export type ParsedLspDocumentStamp = {
  readonly issuer: string
  readonly serviceGeneration: number
  readonly sequence: number
}

export function formatLspDocumentStamp(
  issuer: string,
  serviceGeneration: number,
  sequence: number
): string {
  return `${issuer}:${serviceGeneration}:${sequence}`
}

export function parseLspDocumentStamp(stamp: string | undefined): ParsedLspDocumentStamp | null {
  if (typeof stamp !== 'string' || stamp.length === 0) {
    return null
  }
  const lastColon = stamp.lastIndexOf(':')
  if (lastColon <= 0) {
    return null
  }
  const firstColon = stamp.lastIndexOf(':', lastColon - 1)
  if (firstColon <= 0) {
    return null
  }
  const issuer = stamp.slice(0, firstColon)
  const serviceGeneration = Number(stamp.slice(firstColon + 1, lastColon))
  const sequence = Number(stamp.slice(lastColon + 1))
  if (
    !issuer ||
    issuer.includes(':') ||
    !Number.isSafeInteger(serviceGeneration) ||
    serviceGeneration <= 0 ||
    !Number.isSafeInteger(sequence) ||
    sequence <= 0
  ) {
    return null
  }
  return { issuer, serviceGeneration, sequence }
}

/**
 * Compares two production `documentStamp`s strictly within the same process `issuer` and `serviceGeneration`.
 * Foreign, malformed, or cross-generation stamps return `null` so they never falsely invalidate newer state.
 */
export function compareSameGenerationLspDocumentStamps(
  incoming: string | undefined,
  baseline: string | undefined,
  expectedServiceGeneration?: number
): number | null {
  const parsedIncoming = parseLspDocumentStamp(incoming)
  const parsedBaseline = parseLspDocumentStamp(baseline)
  if (
    !parsedIncoming ||
    !parsedBaseline ||
    parsedIncoming.issuer !== parsedBaseline.issuer ||
    parsedIncoming.serviceGeneration !== parsedBaseline.serviceGeneration ||
    (expectedServiceGeneration !== undefined &&
      parsedIncoming.serviceGeneration !== expectedServiceGeneration)
  ) {
    return null
  }
  return parsedIncoming.sequence - parsedBaseline.sequence
}
