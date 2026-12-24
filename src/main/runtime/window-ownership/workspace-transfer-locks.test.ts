import { expect, it } from 'vitest'
import { releaseWindowClaims } from '../../../shared/window-ownership/window-claim-mutations'
import { workspaceIdentityOf } from '../../../shared/window-ownership/window-claims'
import { wt } from '../../../shared/window-ownership/window-ownership.test-fixture'
import { admitEditorOpen } from './window-editor-admission'
import { executeSplitWorkspaceCommand } from './window-group-routing'
import { WindowOwnershipState } from './window-ownership-state'
import { executeClaimMutationReconcile } from './window-ownership-transfer'
import { createNoopWindowOwnershipPorts } from './window-ownership-validation'

const workspace = 'repo::/work'
const identity = workspaceIdentityOf('local', workspace)

it('interrupts queued and arriving layout writers on release without waking full-unlock waiters', async () => {
  const state = new WindowOwnershipState()
  state.applied.set(identity, 'child')
  state.claimsByWindow.set('child', [
    { kind: 'workspace', hostId: 'local', workspaceKey: workspace }
  ])
  const ports = createNoopWindowOwnershipPorts()
  ports.catalog.getMembershipInput = () => ({ rows: [wt(workspace, 'repo')] })
  ports.windows.isLive = () => true
  const cancel = Promise.withResolvers<void>()
  ports.windows.requestRelease = async (_key, request) => {
    await cancel.promise
    return { transferId: request.transferId, heldInput: {} }
  }
  const context = { state, ports, quiesceTimeoutMs: 1000, targetReadyTimeoutMs: 10000 }
  const firstWrite = Promise.withResolvers<void>()
  const open = (tabId: string) =>
    admitEditorOpen(
      context,
      identity,
      { type: 'openEditorTab', workspace, tabId, fileId: '/work/a.ts', contentType: 'editor' },
      'child',
      async () => {
        if (tabId === 'first') {
          await firstWrite.promise
        }
        return { ok: true, result: { tabId } }
      },
      { policy: 'ordinary', validate: () => true }
    )
  const split = () =>
    executeSplitWorkspaceCommand(
      context,
      identity,
      {
        type: 'createEmptyGroup',
        workspace,
        groupId: 'beside',
        split: { besideGroupId: 'root', direction: 'right' }
      },
      undefined,
      false
    )
  const writing = open('first')
  const queued = [open('second'), split()]
  let unlocked = false
  const fullUnlock = state.whenUnlocked(identity).then(() => {
    unlocked = true
  })
  const release = executeClaimMutationReconcile({
    ...context,
    mutate: (claims) => releaseWindowClaims(claims, 'child'),
    reason: 'release',
    beforeCommit: () => false
  })
  const refused = { ok: false, code: 'group_set_changed' }
  expect(await Promise.all([...queued, open('third'), split()])).toEqual([
    refused,
    refused,
    refused,
    refused
  ])
  firstWrite.resolve()
  expect(await writing).toEqual({ ok: true, result: { tabId: 'first' } })
  expect(unlocked).toBe(false)
  expect(await open('after-write')).toEqual(refused)
  cancel.resolve()
  expect(await release).toBe(false)
  await fullUnlock
  expect(state.isTransferring(identity)).toBe(false)
  expect(await open('retry')).toEqual({ ok: true, result: { tabId: 'retry' } })
})

it('after cancellation only the outstanding write can release a newly queued writer', async () => {
  const state = new WindowOwnershipState()
  const finishWrite = state.lockLayoutWrite(identity)
  const interrupted = state.waitForLayoutWrite(identity)
  state.lockWorkspaces([identity])
  const finishMove = state.lockLayoutWrite(identity, true)
  state.unlockWorkspaces([identity])
  expect(await interrupted).toBe(false)
  expect(await state.waitForLayoutWrite(identity)).toBe(false)
  finishMove()
  expect(state.isTransferring(identity)).toBe(true)
  const waiting = state.waitForLayoutWrite(identity)
  finishWrite()
  expect(await waiting).toBe(true)
  expect(state.isTransferring(identity)).toBe(false)
})
