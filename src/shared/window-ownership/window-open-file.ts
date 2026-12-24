import { z } from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import { measureUtf8ByteLength } from '../text/utf8-byte-limits'
import { routeRefusalZ, windowDisplayZ, windowIdZ, windowViewZ } from './window-request'

const text = (length: number) =>
  z
    .string()
    .min(1)
    .max(length)
    .refine((value) => !value.includes('\0'))
const resource = () => text(8192)
const coordinate = () => z.number().int().positive().max(2147483647)

export const explicitOpenFileResourceZ = () =>
  z.strictObject({
    filePath: resource(),
    relativePath: resource(),
    language: text(128),
    runtimeEnvironmentId: windowIdZ().nullable().optional(),
    externalSshTargetId: windowIdZ().nullable().optional(),
    readOnly: z.literal(true).optional()
  })

export const explicitOpenFileOriginZ = () =>
  z.strictObject({
    display: windowDisplayZ(),
    sourceTabId: windowIdZ().optional()
  })

export const explicitOpenFileTargetZ = () =>
  z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('window'),
      windowKey: windowIdZ(),
      groupId: windowIdZ().optional(),
      ownerEmpty: z.literal(true).optional()
    }),
    z.strictObject({ kind: z.literal('new-window') })
  ])

export const explicitOpenFileTabKindZ = () => z.enum(['editor', 'diff'])

export const explicitOpenFileConflictTabZ = () =>
  z.strictObject({
    windowKey: windowIdZ(),
    groupId: windowIdZ(),
    tabId: windowIdZ(),
    entityId: resource(),
    kind: explicitOpenFileTabKindZ(),
    label: z.string().min(1).max(512),
    isDirty: z.boolean()
  })

export const explicitOpenFileResolutionZ = () =>
  z.strictObject({
    kind: z.enum(['reveal', 'move']),
    conflictToken: text(128),
    holderWindowKey: windowIdZ(),
    holderDoc: windowIdZ(),
    primaryTab: z.strictObject({
      tabId: windowIdZ(),
      entityId: resource(),
      kind: explicitOpenFileTabKindZ()
    })
  })

export const explicitOpenFilePositionZ = () =>
  z.strictObject({ line: coordinate(), column: coordinate() })

export const explicitOpenWindowCandidateZ = () =>
  z.strictObject({
    windowKey: windowIdZ(),
    windowNumber: z.number().int().positive(),
    title: z.string().min(1).max(512),
    isCurrent: z.boolean(),
    ownerEmpty: z.boolean()
  })

export const explicitOpenRefusalReasonZ = () =>
  z.union([
    routeRefusalZ(),
    z.enum([
      'invalid_request',
      'forbidden',
      'unauthorized_resource',
      'conflict_changed',
      'workspace_archived',
      'host_outdated',
      'busy',
      'cancelled',
      'timeout',
      'commit_failed'
    ])
  ])

const withinBudget = (value: unknown): boolean =>
  !measureUtf8ByteLength(JSON.stringify(value), { stopAfterBytes: 256 * 1024 }).exceededLimit

const sourceDocZ = () => z.strictObject({ windowKey: windowIdZ(), doc: windowIdZ() })

export const explicitOpenFileListRequestSchema = lazyZodSchema(() =>
  z
    .strictObject({
      v: z.literal(1),
      origin: explicitOpenFileOriginZ(),
      display: windowDisplayZ(),
      file: explicitOpenFileResourceZ()
    })
    .refine(withinBudget)
)

export const explicitOpenFileListCoreArgsZ = () =>
  z.strictObject({
    source: sourceDocZ(),
    origin: explicitOpenFileOriginZ(),
    display: windowDisplayZ(),
    file: explicitOpenFileResourceZ()
  })

export const explicitOpenFileListResultSchema = lazyZodSchema(() =>
  z.discriminatedUnion('ok', [
    z.strictObject({
      ok: z.literal(true),
      windows: z.array(explicitOpenWindowCandidateZ()).max(64),
      hasMultipleLiveWindows: z.boolean(),
      canOpenNewWindow: z.boolean()
    }),
    z.strictObject({
      ok: z.literal(false),
      reason: explicitOpenRefusalReasonZ()
    })
  ])
)

export const explicitOpenFileRequestSchema = lazyZodSchema(() =>
  z
    .strictObject({
      v: z.literal(1),
      budgetMs: z.number().int().positive().max(30000),
      origin: explicitOpenFileOriginZ(),
      display: windowDisplayZ(),
      file: explicitOpenFileResourceZ(),
      target: explicitOpenFileTargetZ(),
      position: explicitOpenFilePositionZ().optional(),
      resolution: explicitOpenFileResolutionZ().optional()
    })
    .refine(withinBudget)
)

export const explicitOpenFileCommitCoreArgsZ = () =>
  z.strictObject({
    source: sourceDocZ(),
    origin: explicitOpenFileOriginZ(),
    display: windowDisplayZ(),
    file: explicitOpenFileResourceZ(),
    target: explicitOpenFileTargetZ(),
    expectedTargetDoc: windowIdZ().optional(),
    budgetMs: z.number().int().positive().max(30000).optional(),
    resolution: explicitOpenFileResolutionZ().optional()
  })

export const explicitOpenFileWaitPublishedCoreArgsZ = () =>
  z.strictObject({
    display: windowDisplayZ(),
    windowKey: windowIdZ(),
    expectedDoc: windowIdZ(),
    timeoutMs: z.number().int().positive().max(30000)
  })

export const explicitOpenFileWaitPublishedResultSchema = lazyZodSchema(() =>
  z.discriminatedUnion('ok', [
    z.strictObject({ ok: z.literal(true) }),
    z.strictObject({ ok: z.literal(false), reason: explicitOpenRefusalReasonZ() })
  ])
)

const conflictFields = () => ({
  status: z.literal('conflict'),
  conflictToken: text(128),
  holderWindowKey: windowIdZ(),
  holderDoc: windowIdZ(),
  holderWindowNumber: z.number().int().positive(),
  holderTitle: z.string().min(1).max(512),
  primaryTab: explicitOpenFileConflictTabZ(),
  relatedTabs: z.array(explicitOpenFileConflictTabZ()).min(1).max(64)
})

const refusalFields = () => ({
  status: z.literal('notExecuted'),
  reason: explicitOpenRefusalReasonZ()
})

const unknownFields = () => ({
  status: z.literal('unknown'),
  stage: z.enum(['commit', 'dispatched', 'expired']),
  reason: z.enum(['timeout', 'cancelled', 'lost', 'unconfirmed'])
})

export const explicitOpenFileCommitResultSchema = lazyZodSchema(() =>
  z.discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('opened'),
      windowKey: windowIdZ(),
      targetDoc: windowIdZ(),
      groupId: windowIdZ(),
      view: windowViewZ(),
      kind: explicitOpenFileTabKindZ(),
      reused: z.boolean()
    }),
    z.strictObject(conflictFields()),
    z.strictObject(refusalFields()),
    z.strictObject(unknownFields())
  ])
)

export const explicitOpenFileResultSchema = lazyZodSchema(() =>
  z.discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('completed'),
      stage: z.literal('navigated'),
      windowKey: windowIdZ(),
      groupId: windowIdZ(),
      tabId: windowIdZ(),
      entityId: resource(),
      reused: z.boolean()
    }),
    z.strictObject(conflictFields()),
    z.strictObject(refusalFields()),
    z.strictObject(unknownFields())
  ])
)

export type ExplicitOpenFileResource = z.infer<ReturnType<typeof explicitOpenFileResourceZ>>
export type ExplicitOpenFileOrigin = z.infer<ReturnType<typeof explicitOpenFileOriginZ>>
export type ExplicitOpenFileTarget = z.infer<ReturnType<typeof explicitOpenFileTargetZ>>
export type ExplicitOpenFileConflictTab = z.infer<ReturnType<typeof explicitOpenFileConflictTabZ>>
export type ExplicitOpenFileResolution = z.infer<ReturnType<typeof explicitOpenFileResolutionZ>>
export type ExplicitOpenFilePosition = z.infer<ReturnType<typeof explicitOpenFilePositionZ>>
export type ExplicitOpenWindowCandidate = z.infer<ReturnType<typeof explicitOpenWindowCandidateZ>>
export type ExplicitOpenRefusalReason = z.infer<ReturnType<typeof explicitOpenRefusalReasonZ>>
export type ExplicitOpenFileListRequest = z.infer<typeof explicitOpenFileListRequestSchema>
export type ExplicitOpenFileListCoreArgs = z.infer<ReturnType<typeof explicitOpenFileListCoreArgsZ>>
export type ExplicitOpenFileListResult = z.infer<typeof explicitOpenFileListResultSchema>
export type ExplicitOpenFileRequest = z.infer<typeof explicitOpenFileRequestSchema>
export type ExplicitOpenFileCommitCoreArgs = z.infer<
  ReturnType<typeof explicitOpenFileCommitCoreArgsZ>
>
export type ExplicitOpenFileWaitPublishedCoreArgs = z.infer<
  ReturnType<typeof explicitOpenFileWaitPublishedCoreArgsZ>
>
export type ExplicitOpenFileWaitPublishedResult = z.infer<
  typeof explicitOpenFileWaitPublishedResultSchema
>
export type ExplicitOpenFileCommitResult = z.infer<typeof explicitOpenFileCommitResultSchema>
export type ExplicitOpenFileResult = z.infer<typeof explicitOpenFileResultSchema>

/** Normalize a POSIX, Windows drive, or UNC path into comparable segments; null if unsafe (`..`). */
function normalizedSegments(
  raw: string
): { prefix: string; segments: string[]; fold: boolean } | null {
  if (!raw || raw.includes('\0')) {
    return null
  }
  const unc = raw.startsWith('\\\\') || raw.startsWith('//')
  const slash = raw.replace(/\\/g, '/')
  const drive = /^[A-Za-z]:(?:\/|$)/.test(slash)
  const fold = drive || unc
  let prefix = ''
  let rest = slash
  if (unc) {
    const trimmed = slash.replace(/^\/+/, '')
    const parts = trimmed.split('/')
    if (parts.length < 2 || !parts[0] || !parts[1]) {
      return null
    }
    prefix = `//${parts[0].toLowerCase()}/${parts[1].toLowerCase()}`
    rest = parts.slice(2).join('/')
  } else if (drive) {
    prefix = slash.slice(0, 2).toLowerCase()
    rest = slash.slice(2)
  } else if (slash.startsWith('/')) {
    prefix = '/'
    rest = slash.slice(1)
  } else {
    return null
  }
  const segments: string[] = []
  for (const part of rest.split('/')) {
    if (!part || part === '.') {
      continue
    }
    if (part === '..') {
      return null
    }
    segments.push(fold ? part.toLowerCase() : part)
  }
  return { prefix, segments, fold }
}

/** Strict path containment check without trusting prefix string matching or `..` traversal. */
export function isPathInsideWorkspaceRoot(filePath: string, rootPath: string | undefined): boolean {
  if (!rootPath) {
    return false
  }
  const file = normalizedSegments(filePath)
  const root = normalizedSegments(rootPath)
  if (!file || !root || file.prefix !== root.prefix) {
    return false
  }
  if (file.segments.length <= root.segments.length) {
    return false
  }
  for (let i = 0; i < root.segments.length; i += 1) {
    if (file.segments[i] !== root.segments[i]) {
      return false
    }
  }
  return true
}
