import { z } from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import {
  noteTargetZ,
  routeRefusalZ,
  windowDisplayZ,
  windowIdZ,
  windowViewZ,
  type WindowRequest
} from './window-request'

const documentFields = () => ({ windowKey: windowIdZ(), doc: windowIdZ() })

const routeOriginZ = () =>
  z.strictObject({
    display: windowDisplayZ(),
    sourceTabId: windowIdZ(),
    filePath: z
      .string()
      .min(1)
      .max(8192)
      .refine((value) => !value.includes('\0'))
  })

export const windowRouteQueryZ = () =>
  z.strictObject({
    source: z.strictObject(documentFields()),
    display: windowDisplayZ(),
    // Main-only verified cross-workspace origin; never accepted on Renderer WindowRequest IPC.
    origin: routeOriginZ().optional(),
    intent: z.discriminatedUnion('op', [
      z.strictObject({
        op: z.literal('openFile'),
        windowKey: windowIdZ(),
        view: windowViewZ().optional(),
        selection: z
          .strictObject({ doc: windowIdZ(), activeGroupId: windowIdZ().nullable() })
          .optional()
      }),
      z.strictObject({ op: z.literal('deliverNotes'), target: noteTargetZ() }),
      z.strictObject({
        op: z.literal('listNoteTargets'),
        verify: z
          .strictObject({
            ...documentFields(),
            items: z.array(z.strictObject({ tabId: windowIdZ(), target: noteTargetZ() })).max(64)
          })
          .optional()
      })
    ])
  })

export const windowRouteResultSchema = lazyZodSchema(() =>
  z.discriminatedUnion('ok', [
    z.strictObject({ ok: z.literal(false), reason: routeRefusalZ() }),
    z.strictObject({
      ok: z.literal(true),
      generation: z.number().int().nonnegative(),
      partial: z.literal(true).optional(),
      targets: z
        .array(
          z.strictObject({
            ...documentFields(),
            groupId: windowIdZ().optional(),
            tabId: windowIdZ().optional()
          })
        )
        .max(64)
    })
  ])
)

export type WindowRouteQuery = z.infer<ReturnType<typeof windowRouteQueryZ>>
export type WindowRouteResult = z.infer<typeof windowRouteResultSchema>
export type WindowDestination = Extract<WindowRouteResult, { ok: true }>['targets'][number]

export function routeIntent(request: WindowRequest): WindowRouteQuery['intent'] {
  switch (request.op) {
    case 'openFile':
      return {
        op: request.op,
        windowKey: request.windowKey,
        ...(request.action.kind === 'navigate' ? { view: request.action.view } : {})
      }
    case 'deliverNotes':
      return { op: request.op, target: request.target }
    case 'listNoteTargets':
      return { op: request.op }
  }
}
