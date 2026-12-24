import { describe, expect, it } from 'vitest'
import {
  isPathInsideWorkspaceRoot,
  type ExplicitOpenFileResource
} from '../../../shared/window-ownership/window-open-file'
import { WS } from '../../../shared/workspace-layout/commands/workspace-layout-command.test-fixture'
import { WS_ID } from '../../runtime/window-ownership/window-ownership-tab-windows.test-fixture'
import { verifyRemoteCommandEffect } from '../../runtime/workspace-layout/remote-server-ownership-reconcile'
import { RendererPublicationThrottle } from '../visibility/renderer-publication-throttle'
import { resolutionOf, type TestRequestDoc } from './window-explicit-file-open-harness.test-fixture'
import { setupWorld, WS2 } from './window-explicit-file-open-world.test-fixture'

describe('WP5 explicit file-open ownership invariants', () => {
  it('enforces strict path containment without prefix or traversal bypass', () => {
    expect(isPathInsideWorkspaceRoot('/repos/w2/src/a.ts', '/repos/w2')).toBe(true)
    expect(isPathInsideWorkspaceRoot('/repos/w2-other/src/a.ts', '/repos/w2')).toBe(false)
    expect(isPathInsideWorkspaceRoot('/repos/w2/../w1/a.ts', '/repos/w2')).toBe(false)
    expect(isPathInsideWorkspaceRoot('C:\\Repos\\W2\\src\\a.ts', 'c:\\repos\\w2')).toBe(true)
  })

  it('authorizes verified W1->W2 open without W2 share and refuses forged requests', async () => {
    const env = await setupWorld()
    // Child holds a tab in WS (W1) and has zero share in WS2 (W2); Main owns WS2.
    const origin = { display: { hostId: 'local', workspaceKey: WS }, sourceTabId: env.world.b }
    const w2Display = { hostId: 'local', workspaceKey: WS2 } as const
    const validFile = {
      filePath: '/repos/w2/src/app.ts',
      relativePath: 'src/app.ts',
      language: 'typescript'
    }

    // Ordinary single-display WindowRequest without trusted business origin still refuses no_share.
    expect(
      await env.broker.dispatch(env.childDoc.document, {
        v: 1,
        id: 1,
        budgetMs: 5000,
        op: 'openFile',
        display: w2Display,
        windowKey: 'main',
        action: { kind: 'placement' }
      })
    ).toEqual({ status: 'notExecuted', reason: 'no_share' })

    // Forged path outside W2 root is refused.
    expect(
      await env.listWindows(env.childDoc.document, {
        v: 1,
        origin,
        display: w2Display,
        file: { filePath: '/repos/w1/secret.ts', relativePath: 'secret.ts', language: 'typescript' }
      })
    ).toEqual({ ok: false, reason: 'unauthorized_resource' })

    // Unowned sourceTabId in W1 (world.a belongs to main, not child) is refused.
    expect(
      await env.listWindows(env.childDoc.document, {
        v: 1,
        origin: { display: { hostId: 'local', workspaceKey: WS }, sourceTabId: env.world.a },
        display: w2Display,
        file: validFile
      })
    ).toEqual({ ok: false, reason: 'forbidden' })

    // Verified W1->W2 lists main (owner of W2) and completes placement -> commit -> navigate.
    const listed = await env.listWindows(env.childDoc.document, {
      v: 1,
      origin,
      display: w2Display,
      file: validFile
    })
    expect(listed.ok && listed.hasMultipleLiveWindows).toBe(true)
    expect(listed.ok && listed.windows.map((w) => w.windowKey)).toEqual(['main'])

    const pending = env.openFile(env.childDoc.document, {
      v: 1,
      budgetMs: 5000,
      origin,
      display: w2Display,
      file: validFile,
      target: { kind: 'window', windowKey: 'main' },
      position: { line: 42, column: 3 }
    })
    const placementDelivery = await env.mainDoc.nextDelivery()
    expect(
      placementDelivery.request.op === 'openFile' && placementDelivery.request.action.kind
    ).toBe('placement')
    env.reply(env.mainDoc.document, placementDelivery, {
      status: 'selection',
      activeGroupId: 'w2-g1'
    })
    const navDelivery = await env.mainDoc.nextDelivery()
    expect(navDelivery.request.op === 'openFile' && navDelivery.request.action).toMatchObject({
      kind: 'navigate',
      position: { line: 42, column: 3 }
    })
    const navTabId = navDelivery.tabId!
    env.reply(env.mainDoc.document, navDelivery, {
      status: 'completed',
      stage: 'navigated',
      tabId: navTabId
    })
    expect(await pending).toMatchObject({
      status: 'completed',
      stage: 'navigated',
      windowKey: 'main',
      groupId: 'w2-g1',
      tabId: navTabId,
      reused: false
    })
    expect(env.focusedWindows).toContain('main')
  })

  it('handles single-file diff conflict with reveal, WP3 move, and stale token check', async () => {
    const env = await setupWorld()
    const file = { filePath: '/repos/w1/a.ts', relativePath: 'a.ts', language: 'typescript' }
    const mainGroup = env
      .getModel()
      .workspaces[WS]!.groups.find((g) => g.tabOrder.includes(env.world.a))!.id
    // Put a single-file unstaged diff in child window and a Combined Diff in main.
    env.writeModel({
      type: 'openEditorTab',
      workspace: WS,
      groupId: env.childGroup,
      tabId: 'single-diff',
      fileId: 'diff:a',
      contentType: 'diff',
      view: { file, view: { mode: 'diff', diffSource: 'unstaged' } }
    })
    env.writeModel({
      type: 'openEditorTab',
      workspace: WS,
      groupId: mainGroup,
      tabId: 'combined-diff',
      fileId: 'diff:combined',
      contentType: 'diff',
      view: { file, view: { mode: 'diff', diffSource: 'combined-all' } }
    })
    const origin = { display: { hostId: 'local', workspaceKey: WS }, sourceTabId: env.world.a }
    const display = { hostId: 'local', workspaceKey: WS } as const
    const openReq = {
      v: 1 as const,
      budgetMs: 5000,
      origin,
      display,
      file,
      target: { kind: 'window' as const, windowKey: 'main' }
    }
    // 1. Conflict inspection has zero side effects and excludes combined-diff.
    const firstPending = env.openFile(env.mainDoc.document, openReq)
    env.reply(env.mainDoc.document, await env.mainDoc.nextDelivery(), {
      status: 'selection',
      activeGroupId: mainGroup
    })
    const conflict = await firstPending
    expect(conflict.status).toBe('conflict')
    if (conflict.status !== 'conflict') {
      return
    }
    expect(conflict.holderWindowKey).toBe(env.childKey)
    expect(conflict.primaryTab).toMatchObject({
      tabId: 'single-diff',
      entityId: 'diff:a',
      kind: 'diff'
    })
    expect(conflict.relatedTabs.map((t) => t.tabId)).toEqual(['single-diff'])
    expect(env.focusedWindows).toEqual([])
    expect(env.openedWindows).toEqual([])

    // 2. Reveal reaches exact single-file diff view in original holder window.
    const revealPending = env.openFile(env.mainDoc.document, {
      ...openReq,
      resolution: resolutionOf('reveal', conflict)
    })
    const revealNav = await env.childDoc.nextDelivery()
    expect(revealNav.request.op === 'openFile' && revealNav.request.action).toEqual({
      kind: 'navigate',
      view: { tabId: 'single-diff', entityId: 'diff:a' }
    })
    env.reply(env.childDoc.document, revealNav, {
      status: 'completed',
      stage: 'navigated',
      tabId: 'single-diff'
    })
    expect(await revealPending).toMatchObject({
      status: 'completed',
      windowKey: env.childKey,
      tabId: 'single-diff',
      entityId: 'diff:a',
      reused: true
    })

    // 3. Stale token rejected when related tab set changes.
    env.writeModel({
      type: 'openEditorTab',
      workspace: WS,
      groupId: env.childGroup,
      tabId: 'edit-sibling',
      fileId: file.filePath,
      contentType: 'editor',
      file
    })
    const stalePending = env.openFile(env.mainDoc.document, {
      ...openReq,
      resolution: {
        kind: 'move',
        conflictToken: conflict.conflictToken,
        holderWindowKey: conflict.holderWindowKey,
        holderDoc: conflict.holderDoc,
        primaryTab: { tabId: 'single-diff', entityId: 'diff:a', kind: 'diff' }
      }
    })
    env.reply(env.mainDoc.document, await env.mainDoc.nextDelivery(), {
      status: 'selection',
      activeGroupId: mainGroup
    })
    expect(await stalePending).toEqual({ status: 'notExecuted', reason: 'conflict_changed' })

    // 4. Fresh conflict includes both siblings; WP3 move transfers them together to main.
    const refreshPending = env.openFile(env.mainDoc.document, openReq)
    env.reply(env.mainDoc.document, await env.mainDoc.nextDelivery(), {
      status: 'selection',
      activeGroupId: mainGroup
    })
    const freshConflict = await refreshPending
    expect(freshConflict.status).toBe('conflict')
    if (freshConflict.status !== 'conflict') {
      return
    }
    expect(freshConflict.relatedTabs.map((t) => t.tabId).sort()).toEqual([
      'edit-sibling',
      'single-diff'
    ])
    const movePending = env.openFile(env.mainDoc.document, {
      ...openReq,
      resolution: resolutionOf('move', freshConflict)
    })
    env.reply(env.mainDoc.document, await env.mainDoc.nextDelivery(), {
      status: 'selection',
      activeGroupId: mainGroup
    })
    const moveNav = await env.mainDoc.nextDelivery()
    expect(moveNav.tabId).toBe('edit-sibling')
    env.reply(env.mainDoc.document, moveNav, {
      status: 'completed',
      stage: 'navigated',
      tabId: 'edit-sibling'
    })
    expect(await movePending).toMatchObject({
      status: 'completed',
      windowKey: 'main',
      tabId: 'edit-sibling',
      reused: true
    })
    expect(env.world.service.groups.ownerOfTab(WS_ID, 'edit-sibling')).toBe('main')
    expect(env.world.service.groups.ownerOfTab(WS_ID, 'single-diff')).toBe('main')
    expect(env.world.service.groups.ownerOfTab(WS_ID, env.world.b)).toBe(env.childKey)
  })

  it('opens new file atomically in new window, cleans up on failure, reconciles', async () => {
    const okEnv = await setupWorld()
    const display = { hostId: 'local', workspaceKey: WS } as const
    const origin = { display, sourceTabId: okEnv.world.a }
    const file = { filePath: '/repos/w1/new.ts', relativePath: 'new.ts', language: 'typescript' }
    const pending = okEnv.openFile(okEnv.mainDoc.document, {
      v: 1,
      budgetMs: 5000,
      origin,
      display,
      file,
      target: { kind: 'new-window' }
    })
    // Wait a tick for new window creation + commit, then answer navigate on the new window.
    await new Promise((r) => setTimeout(r, 10))
    const newKey = okEnv.openedWindows[0]!
    const newDoc = okEnv.documents.get(newKey)!
    const nav = await newDoc.nextDelivery()
    expect(nav.request.op === 'openFile' && nav.request.action.kind).toBe('navigate')
    okEnv.reply(newDoc.document, nav, {
      status: 'completed',
      stage: 'navigated',
      tabId: nav.tabId!
    })
    const result = await pending
    expect(result).toMatchObject({
      status: 'completed',
      stage: 'navigated',
      windowKey: newKey,
      reused: false
    })
    // Main never owns the newly created tab's group.
    expect(okEnv.world.service.groups.ownerOfTab(WS_ID, nav.tabId)).toBe(newKey)

    // Failed commit destroys the idle window created for that attempt.
    const failEnv = await setupWorld({ failNewWindowCommit: true })
    const failed = await failEnv.openFile(failEnv.mainDoc.document, {
      v: 1,
      budgetMs: 5000,
      origin: { display, sourceTabId: failEnv.world.a },
      display,
      file,
      target: { kind: 'new-window' }
    })
    expect(failed).toEqual({ status: 'notExecuted', reason: 'commit_failed' })
    expect(failEnv.destroyedWindows).toEqual(failEnv.openedWindows)

    // Paired server lost-reply reconciliation verifies openEditorTab against live layout.
    const reconciled = verifyRemoteCommandEffect(
      {
        type: 'openEditorTab',
        workspace: WS,
        tabId: nav.tabId!,
        fileId: okEnv.getModel().workspaces[WS]!.tabs.find((t) => t.id === nav.tabId)!.entityId,
        contentType: 'editor',
        file
      },
      {
        statusIdentity: '1:rt',
        streamGeneration: 1,
        epoch: 'e1',
        seq: 1,
        groupIds: new Set(['g1']),
        tabGroupByTabId: new Map(),
        hadTabIds: new Set()
      },
      okEnv.getModel().workspaces[WS],
      true
    )
    expect(reconciled).toMatchObject({ tabId: nav.tabId })
  })

  it('B6: supersedes slow click X, blocks reloaded target, and marks moved+promote failure unconfirmed', async () => {
    // 1. Slow new-window click X superseded by fast click Y on childKey.
    const env = await setupWorld({ holdNewWindowOpenFileReady: true })
    const display = { hostId: 'local', workspaceKey: WS } as const
    const origin = { display, sourceTabId: env.world.a }
    const slowPending = env.openFile(env.mainDoc.document, {
      v: 1,
      budgetMs: 5000,
      origin,
      display,
      file: { filePath: '/repos/w1/slow.ts', relativePath: 'slow.ts', language: 'typescript' },
      target: { kind: 'new-window' }
    })
    const slowNewKey = await env.openFileReadyEntered.promise
    const fastPending = env.openFile(env.mainDoc.document, {
      v: 1,
      budgetMs: 5000,
      origin,
      display,
      file: { filePath: '/repos/w1/fast.ts', relativePath: 'fast.ts', language: 'typescript' },
      target: { kind: 'window', windowKey: env.childKey }
    })
    env.reply(env.childDoc.document, await env.childDoc.nextDelivery(), {
      status: 'selection',
      activeGroupId: env.childGroup
    })
    const fastNav = await env.childDoc.nextDelivery()
    env.reply(env.childDoc.document, fastNav, {
      status: 'completed',
      stage: 'navigated',
      tabId: fastNav.tabId!
    })
    expect(await fastPending).toMatchObject({
      status: 'completed',
      windowKey: env.childKey,
      tabId: fastNav.tabId
    })
    env.openFileReadyGates.get(slowNewKey)?.resolve(true)
    expect(await slowPending).toEqual({
      status: 'unknown',
      stage: 'dispatched',
      reason: 'cancelled'
    })
    expect(env.documents.get(slowNewKey)?.deliveries).toEqual([])
    expect(env.focusedWindows).toEqual([env.childKey])
    expect(env.destroyedWindows).not.toContain(slowNewKey)

    // 2. Existing target window reloads between placement and commit: zero write, zero navigate to new doc.
    const replacedChildDocs: TestRequestDoc[] = []
    let reloadOnCommit: (() => void) | null = null
    const reloadEnv = await setupWorld({ onBeforeCommit: () => reloadOnCommit?.() })
    reloadOnCommit = () => {
      replacedChildDocs.push(reloadEnv.replaceDoc(reloadEnv.childKey, '2:2'))
    }
    const beforeTabs = reloadEnv.getModel().workspaces[WS]!.tabs.length
    const reloadPending = reloadEnv.openFile(reloadEnv.mainDoc.document, {
      v: 1,
      budgetMs: 5000,
      origin: { display, sourceTabId: reloadEnv.world.a },
      display,
      file: {
        filePath: '/repos/w1/reloaded.ts',
        relativePath: 'reloaded.ts',
        language: 'typescript'
      },
      target: { kind: 'window', windowKey: reloadEnv.childKey }
    })
    const reloadPlacement = await reloadEnv.childDoc.nextDelivery()
    reloadEnv.reply(reloadEnv.childDoc.document, reloadPlacement, {
      status: 'selection',
      activeGroupId: reloadEnv.childGroup
    })
    expect(await reloadPending).toEqual({ status: 'notExecuted', reason: 'window_unavailable' })
    expect(reloadEnv.getModel().workspaces[WS]!.tabs.length).toBe(beforeTabs)
    expect(replacedChildDocs).toHaveLength(1)
    expect(replacedChildDocs[0]?.deliveries).toEqual([])
    expect(reloadEnv.focusedWindows).toEqual([])

    // 3. Move commits but preview promotion fails: must report unknown/unconfirmed, never notExecuted.
    const promoEnv = await setupWorld({ failPromotePreview: true })
    const promoFile = {
      filePath: '/repos/w1/preview.ts',
      relativePath: 'preview.ts',
      language: 'typescript'
    }
    promoEnv.writeModel({
      type: 'openEditorTab',
      workspace: WS,
      groupId: promoEnv.childGroup,
      tabId: 'preview-tab',
      fileId: promoFile.filePath,
      contentType: 'editor',
      file: promoFile,
      preview: true
    })
    const promoMainGroup = promoEnv
      .getModel()
      .workspaces[WS]!.groups.find((g) => g.tabOrder.includes(promoEnv.world.a))!.id
    const promoReq = {
      v: 1 as const,
      budgetMs: 5000,
      origin: { display, sourceTabId: promoEnv.world.a },
      display,
      file: promoFile,
      target: { kind: 'window' as const, windowKey: 'main' }
    }
    const conflictPending = promoEnv.openFile(promoEnv.mainDoc.document, promoReq)
    promoEnv.reply(promoEnv.mainDoc.document, await promoEnv.mainDoc.nextDelivery(), {
      status: 'selection',
      activeGroupId: promoMainGroup
    })
    const promoConflict = await conflictPending
    expect(promoConflict.status).toBe('conflict')
    if (promoConflict.status !== 'conflict') {
      return
    }
    const moveFailedPromote = promoEnv.openFile(promoEnv.mainDoc.document, {
      ...promoReq,
      resolution: resolutionOf('move', promoConflict)
    })
    promoEnv.reply(promoEnv.mainDoc.document, await promoEnv.mainDoc.nextDelivery(), {
      status: 'selection',
      activeGroupId: promoMainGroup
    })
    expect(await moveFailedPromote).toEqual({
      status: 'unknown',
      stage: 'commit',
      reason: 'unconfirmed'
    })
    expect(promoEnv.world.service.groups.ownerOfTab(WS_ID, 'preview-tab')).toBe('main')
  })

  it('restores a minimized target window only after commit before navigate and releases throttling across all paths', async () => {
    const display = { hostId: 'local', workspaceKey: WS } as const
    let childMinimized = true
    let childFocused = false
    let targetWindowKey = ''
    let docOf: (key: string) => string | null = () => null
    let onRestoreHook: (() => void) | null = null
    const events: string[] = []
    const throttle = new RendererPublicationThrottle()
    const throttleCalls: boolean[] = []
    const childThrottleTarget = {
      isDestroyed: () => false,
      isFocused: () => childFocused,
      setBackgroundThrottling: (allowed: boolean) => {
        throttleCalls.push(allowed)
      },
      capturePage: async () => undefined
    }
    const env = await setupWorld({
      onAfterCommit: (res) => {
        if (res.status === 'opened') {
          events.push('commit')
        }
      },
      onFocusWindow: (key) => {
        if (key === targetWindowKey) {
          childFocused = true
        }
        events.push(`focus:${key}`)
      },
      prepareMinimizedTargetForNavigation: (windowKey, expectedDoc) => {
        if (windowKey !== targetWindowKey || docOf(windowKey) !== expectedDoc || !childMinimized) {
          return undefined
        }
        const release = throttle.acquire(childThrottleTarget)
        childMinimized = false
        events.push('restore')
        onRestoreHook?.()
        return () => {
          events.push('release-throttle')
          release()
        }
      }
    })
    targetWindowKey = env.childKey
    docOf = (key) => env.documents.get(key)?.document.doc ?? null
    const mainGroup = env
      .getModel()
      .workspaces[WS]!.groups.find((g) => g.tabOrder.includes(env.world.a))!.id
    const origin = { display, sourceTabId: env.world.a }
    const fileOf = (name: string, root = '/repos/w1') => ({
      filePath: `${root}/${name}`,
      relativePath: name,
      language: 'typescript'
    })
    const reqFor = (
      file: ExplicitOpenFileResource,
      windowKey: string,
      extra?: {
        position?: { line: number; column: number }
        resolution?: ReturnType<typeof resolutionOf>
      }
    ) => ({
      v: 1 as const,
      budgetMs: 5000,
      origin,
      display,
      file,
      target: { kind: 'window' as const, windowKey },
      ...extra
    })
    const replySelection = async (doc: TestRequestDoc, activeGroupId: string) => {
      const delivery = await doc.nextDelivery()
      expect(delivery.request.op === 'openFile' && delivery.request.action.kind).toBe('placement')
      env.reply(doc.document, delivery, { status: 'selection', activeGroupId })
    }
    const resetMinimized = () => {
      childMinimized = true
      childFocused = false
      events.length = 0
      env.focusedWindows.length = 0
    }

    // Restored and unthrottled after commit before navigate arrives; focus waits for navigated.
    const minOpenFile = fileOf('min-open.ts')
    const openPending = env.openFile(
      env.mainDoc.document,
      reqFor(minOpenFile, env.childKey, { position: { line: 54, column: 8 } })
    )
    const openPlacement = await env.childDoc.nextDelivery()
    expect(openPlacement.request.op === 'openFile' && openPlacement.request.action.kind).toBe(
      'placement'
    )
    expect(childMinimized).toBe(true)
    env.reply(env.childDoc.document, openPlacement, {
      status: 'selection',
      activeGroupId: env.childGroup
    })
    const openNav = await env.childDoc.nextDelivery()
    expect(openNav.request.op === 'openFile' && openNav.request.action).toMatchObject({
      kind: 'navigate',
      position: { line: 54, column: 8 }
    })
    events.push('navigate-received')
    expect(childMinimized).toBe(false)
    expect(throttle.isLeased(childThrottleTarget)).toBe(true)
    expect(throttleCalls).toEqual([false])
    expect(env.focusedWindows).toEqual([])
    env.reply(env.childDoc.document, openNav, {
      status: 'completed',
      stage: 'navigated',
      tabId: openNav.tabId!
    })
    expect(await openPending).toMatchObject({
      status: 'completed',
      stage: 'navigated',
      windowKey: env.childKey,
      groupId: env.childGroup,
      tabId: openNav.tabId,
      reused: false
    })
    expect(events).toEqual([
      'commit',
      'restore',
      'navigate-received',
      `focus:${env.childKey}`,
      'release-throttle'
    ])
    expect(env.focusedWindows).toEqual([env.childKey])
    expect(throttle.isLeased(childThrottleTarget)).toBe(false)

    // Conflict inspection and refusal stay minimized; explicit reveal restores post-commit.
    resetMinimized()
    const inspectPending = env.openFile(env.mainDoc.document, reqFor(minOpenFile, 'main'))
    await replySelection(env.mainDoc, mainGroup)
    const conflict = await inspectPending
    expect(conflict.status).toBe('conflict')
    if (conflict.status !== 'conflict') {
      return
    }
    expect(childMinimized).toBe(true)
    expect(events).toEqual([])
    expect(throttle.isLeased(childThrottleTarget)).toBe(false)
    expect(env.focusedWindows).toEqual([])

    const refusedPending = env.openFile(
      env.mainDoc.document,
      reqFor(
        { ...fileOf('forbidden.ts', '/outside'), runtimeEnvironmentId: 'remote-other' },
        env.childKey
      )
    )
    await replySelection(env.childDoc, env.childGroup)
    expect(await refusedPending).toEqual({ status: 'notExecuted', reason: 'unauthorized_resource' })
    expect(childMinimized).toBe(true)
    expect(events).toEqual([])
    expect(throttle.isLeased(childThrottleTarget)).toBe(false)
    expect(env.focusedWindows).toEqual([])

    const revealPending = env.openFile(
      env.mainDoc.document,
      reqFor(minOpenFile, 'main', { resolution: resolutionOf('reveal', conflict) })
    )
    const revealNav = await env.childDoc.nextDelivery()
    expect(revealNav.request.op === 'openFile' && revealNav.request.action.kind).toBe('navigate')
    expect(childMinimized).toBe(false)
    expect(throttle.isLeased(childThrottleTarget)).toBe(true)
    expect(env.focusedWindows).toEqual([])
    env.reply(env.childDoc.document, revealNav, {
      status: 'completed',
      stage: 'navigated',
      tabId: revealNav.tabId!
    })
    expect(await revealPending).toMatchObject({
      status: 'completed',
      stage: 'navigated',
      windowKey: env.childKey,
      tabId: revealNav.tabId,
      reused: true
    })
    expect(env.focusedWindows).toEqual([env.childKey])
    expect(throttle.isLeased(childThrottleTarget)).toBe(false)

    // Target doc drift during restore stops before navigate and releases the lease.
    resetMinimized()
    onRestoreHook = () => {
      env.replaceDoc(env.childKey, '2:2')
    }
    const driftPending = env.openFile(
      env.mainDoc.document,
      reqFor(fileOf('min-drift.ts'), env.childKey)
    )
    await replySelection(env.childDoc, env.childGroup)
    expect(await driftPending).toEqual({
      status: 'unknown',
      stage: 'dispatched',
      reason: 'unconfirmed'
    })
    expect(env.childDoc.deliveries).toEqual([])
    const childDoc2 = env.documents.get(env.childKey)!
    expect(childDoc2.document.doc).toBe('2:2')
    expect(childDoc2.deliveries).toEqual([])
    expect(env.focusedWindows).toEqual([])
    expect(throttle.isLeased(childThrottleTarget)).toBe(false)
    expect(events).toEqual(['commit', 'restore', 'release-throttle'])

    // Superseded navigate never focuses minimized target and preserves independent leases.
    onRestoreHook = null
    resetMinimized()
    const releaseExternalLease = throttle.acquire(childThrottleTarget)
    const supersededPending = env.openFile(
      env.mainDoc.document,
      reqFor(fileOf('min-superseded.ts'), env.childKey)
    )
    await replySelection(childDoc2, env.childGroup)
    const supersededNav = await childDoc2.nextDelivery()
    expect(supersededNav.request.op === 'openFile' && supersededNav.request.action.kind).toBe(
      'navigate'
    )
    expect(childMinimized).toBe(false)

    const winnerPending = env.openFile(
      env.mainDoc.document,
      reqFor(fileOf('min-winner.ts'), 'main')
    )
    await replySelection(env.mainDoc, mainGroup)
    const winnerNav = await env.mainDoc.nextDelivery()
    env.reply(env.mainDoc.document, winnerNav, {
      status: 'completed',
      stage: 'navigated',
      tabId: winnerNav.tabId!
    })
    expect(await winnerPending).toMatchObject({
      status: 'completed',
      stage: 'navigated',
      windowKey: 'main',
      tabId: winnerNav.tabId
    })
    expect(await supersededPending).toEqual({
      status: 'unknown',
      stage: 'dispatched',
      reason: 'lost'
    })
    expect(env.focusedWindows).toEqual(['main'])
    expect(events).toContain('release-throttle')
    expect(throttle.isLeased(childThrottleTarget)).toBe(true)
    releaseExternalLease()
    expect(throttle.isLeased(childThrottleTarget)).toBe(false)
  })
})
