import { rmSync } from 'node:fs'
import path from 'node:path'
import { expect, type ElectronApplication, type Page } from '@stablyai/playwright-test'
import {
  test as multiWindowTest,
  waitForAuxiliaryPage
} from '../desktop/electron-fixtures/orca-multi-window'
import { createMultiWindowRestartSession } from '../desktop/electron-fixtures/orca-restart'
import { waitForSessionReady } from '../desktop/renderer-probes/store'
import { removeWorktreeViaStore } from '../terminal/input/dead-terminal'
import { dismissSetupScriptPrompts } from '../workspaces/sidebar/sidebar-setup-prompt'
import { ACP_STUB_TRIGGERS } from '../fixtures/structured-acp-stub/acp-stub-contract'
import {
  assertGlyphBadgeDisjointFromReviewPlus,
  assertZeroInlineChatLeakage,
  attachAndActivateWorktree,
  configureOpenCode2Stub,
  openWorkspaceFileInStore,
  selectMonacoLines,
  setViewportAndTheme,
  submitInlineChatFromSelection
} from './golden-inline-chat-driver'
import {
  ANCHOR_LINE_A,
  ANCHOR_TARGET_PATH,
  blockReadyFileExists,
  COMMIT_SEED_SUBJECT,
  commitLinesAboveAnchor,
  createInlineChatFixtureRepo,
  createInlineChatStubPaths,
  DIFF_CASE_PATH,
  hardKillElectronProcess,
  INLINE_CHAT_VIEWPORT,
  LARGE_DIFF_PATH,
  MD_CALLOUT_TARGET,
  MD_PROSE_TARGET,
  MD_VIRTUAL_TOP_TARGET,
  modifyAnchoredLineAndCommit,
  readMainSessionSubscriberCount,
  readPromptLedgerEntries,
  RICH_MARKDOWN_PATH,
  seedFourStateDiffs,
  STAGED_CASE_PATH,
  VIRTUALIZED_MARKDOWN_PATH
} from './golden-inline-chat-fixture'

multiWindowTest.use({ orcaAppExtraArgs: ['--force-device-scale-factor=1'] })

const closeFileTabInStore = (page: Page, fileId: string) =>
  page.evaluate((id) => window.__store?.getState().closeFile(id), fileId)

const closeFloatingWindow = (page: Page) =>
  page
    .locator('[data-slot="inline-chat-floating-window"]')
    .getByRole('button', { name: 'Close' })
    .click()

const openDiffTab = (page: Page, id: string, wtPath: string, rel: string, staged: boolean) =>
  page.evaluate(
    (p) => window.__store?.getState().openDiff(p.id, p.absPath, p.rel, 'typescript', p.staged),
    { id, absPath: path.join(wtPath, rel), rel, staged }
  )

const openMarkdownPreviewTab = (
  page: Page,
  id: string,
  wtPath: string,
  rel: string,
  srcId: string,
  split = false
) =>
  page.evaluate(
    (p) => {
      const store = window.__store?.getState()
      const srcGroup = p.split ? (store?.activeGroupIdByWorktree[p.id] ?? null) : null
      const targetGroupId =
        srcGroup && store?.createEmptySplitGroup
          ? store.createEmptySplitGroup(p.id, srcGroup, 'right', { activate: false })
          : undefined
      store?.openMarkdownPreview(
        { filePath: p.absPath, relativePath: p.rel, worktreeId: p.id, language: 'markdown' },
        { sourceFileId: p.srcId, ...(targetGroupId ? { targetGroupId } : {}) }
      )
    },
    { id, absPath: path.join(wtPath, rel), rel, srcId, split }
  )

const readMarkdownPreviewTopState = (page: Page, targetText: string) =>
  page.evaluate(
    (needle) => ({
      badges: document.querySelectorAll('.orca-markdown-chat-rail .orca-inline-chat-glyph-badge')
        .length,
      hasTop: document.querySelector('.markdown-body')?.textContent?.includes(needle)
    }),
    targetText
  )

const seedWorkingTreeChat = (
  page: Page,
  params: {
    worktree: string
    filePath: string
    line: number
    rawText: string
    clientMessageId: string
    prompt: string
    visibleText?: string
  }
) =>
  page.evaluate(async (p) => {
    await window.__store?.getState().createInlineChat(
      {
        worktree: p.worktree,
        filePath: p.filePath,
        viewTarget: { kind: 'working-tree', headSha: null },
        range: { startLine: p.line, startCol: 1, endLine: p.line, endCol: p.rawText.length + 1 },
        selectedRawText: p.rawText,
        ...(p.visibleText ? { selectedVisibleText: p.visibleText } : {}),
        agent: 'opencode2',
        firstMessage: {
          clientMessageId: p.clientMessageId,
          body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: p.prompt }] }
        }
      },
      { hostId: 'local' }
    )
  }, params)

const installChimeSpy = (page: Page) =>
  page.evaluate(() => {
    const bump = (): void => {
      document.documentElement.dataset.icChimeCount = String(
        Number(document.documentElement.dataset.icChimeCount ?? '0') + 1
      )
    }
    document.documentElement.dataset.icChimeCount = '0'
    window.api.notifications.onPlayRequested(bump)
    const origPlay = HTMLMediaElement.prototype.play
    HTMLMediaElement.prototype.play = function patchedPlay(this: HTMLMediaElement) {
      bump()
      return origPlay.call(this)
    }
  })

multiWindowTest(
  '@golden inline chat anchor lifecycle, isolation, subscriber probe, nested Esc, cross-worktree survival, and mid-turn kill anti-resurrection',
  async ({ registerPostElectronShutdownCleanup }, testInfo) => {
    // Full two-launch Electron flow with ACP stub turns, git mutations, worktree deletion, hard kill, and relaunch.
    multiWindowTest.setTimeout(240_000)

    const repo = createInlineChatFixtureRepo()
    const stubPaths = createInlineChatStubPaths()
    registerPostElectronShutdownCleanup(async () => {
      repo.cleanup()
      rmSync(stubPaths.rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
    })
    const session = createMultiWindowRestartSession(testInfo)
    let currentApp: ElectronApplication | undefined

    try {
      const firstLaunch = await session.launch({ extraArgs: ['--force-device-scale-factor=1'] })
      currentApp = firstLaunch.app
      const page = firstLaunch.page

      await waitForSessionReady(page)
      await dismissSetupScriptPrompts(page)
      await setViewportAndTheme(page, 'light')
      await configureOpenCode2Stub(page, stubPaths)
      await installChimeSpy(page)

      const wtA = await attachAndActivateWorktree(page, repo.repoPath, repo.worktreeAPath)
      await dismissSetupScriptPrompts(page)
      const initialNonEditorTabs = await page.evaluate(
        (wtId) =>
          (window.__store?.getState().unifiedTabsByWorktree[wtId] ?? []).filter(
            (t) => t.contentType !== 'editor' && t.contentType !== 'diff'
          ).length,
        wtA.worktreeId
      )

      // 1. Core anchor creation & ACP stub ledger verification + zero leakage.
      const targetFileId = await openWorkspaceFileInStore(
        page,
        wtA.worktreeId,
        repo.worktreeAPath,
        ANCHOR_TARGET_PATH,
        'typescript'
      )
      await selectMonacoLines(page, '.monaco-editor', 6, 8)
      const created = await submitInlineChatFromSelection(page, 'Explain anchor alpha-gamma', {
        waitForReplyText: 'context=present'
      })

      await expect
        .poll(() => readPromptLedgerEntries(stubPaths.logFile).length, { timeout: 15_000 })
        .toBeGreaterThanOrEqual(1)
      const firstPrompt = readPromptLedgerEntries(stubPaths.logFile)[0]
      expect(firstPrompt.hasInlineChatContext).toBe(true)
      expect(firstPrompt.hasInlineChatSelection).toBe(true)
      expect(firstPrompt.inlineChatFile).toBe(ANCHOR_TARGET_PATH)
      expect(firstPrompt.inlineChatRange).toMatch(/^L6:1-L8:\d+$/)
      expect(firstPrompt.selectionPreview).toContain('ANCHOR_ALPHA_LINE')
      expect(firstPrompt.selectionPreview).toContain('ANCHOR_BETA_LINE')
      expect(firstPrompt.text).toContain('ANCHOR_GAMMA_LINE')

      await assertZeroInlineChatLeakage(
        page,
        created.sessionId,
        wtA.worktreeId,
        initialNonEditorTabs
      )

      // 2. Main-process --mode e2e subscriber probe: >0 when open, ===0 on close and tab switch.
      await expect
        .poll(() => readMainSessionSubscriberCount(currentApp!, created.sessionId), {
          timeout: 10_000
        })
        .toBeGreaterThan(0)
      await page.screenshot({ path: testInfo.outputPath('inline-chat-lifecycle-light.png') })

      // 3. Nested Esc layering: open switcher child Popover -> Esc closes ONLY popover.
      const floatingWindow = page.locator('[data-slot="inline-chat-floating-window"]')
      await floatingWindow.locator('[data-inline-chat-switcher-trigger="true"]').click()
      const nestedOverlay = page.locator('[data-inline-chat-nested-overlay="true"]')
      await expect(nestedOverlay).toBeVisible({ timeout: 10_000 })
      await page.keyboard.press('Escape')
      await expect(nestedOverlay).toBeHidden({ timeout: 10_000 })
      await expect(floatingWindow).toBeVisible()

      await setViewportAndTheme(page, 'dark')
      await page.screenshot({ path: testInfo.outputPath('inline-chat-lifecycle-dark.png') })

      await closeFloatingWindow(page)
      await expect(floatingWindow).toHaveCount(0)
      await expect
        .poll(() => readMainSessionSubscriberCount(currentApp!, created.sessionId), {
          timeout: 10_000,
          message: 'Subscriber count did not drop to 0 after closing InlineChatFloatingWindow'
        })
        .toBe(0)

      // Reopen via Monaco glyph badge, verify >0, then switch tab to README.md and verify ===0.
      const badgeLine6 = page.locator('.orca-inline-chat-glyph-badge[data-inline-chat-line="6"]')
      await expect(badgeLine6).toBeVisible({ timeout: 15_000 })
      expect(await page.locator('.inline-chat-anchor-highlight').count()).toBeGreaterThan(0)
      await badgeLine6.click()
      await expect(floatingWindow).toBeVisible({ timeout: 10_000 })
      await expect
        .poll(() => readMainSessionSubscriberCount(currentApp!, created.sessionId), {
          timeout: 10_000
        })
        .toBeGreaterThan(0)

      const readmeId = await openWorkspaceFileInStore(
        page,
        wtA.worktreeId,
        repo.worktreeAPath,
        'README.md',
        'markdown'
      )
      await expect
        .poll(() => readMainSessionSubscriberCount(currentApp!, created.sessionId), {
          timeout: 10_000,
          message: 'Subscriber count did not drop to 0 after switching away to README.md'
        })
        .toBe(0)
      await closeFileTabInStore(page, readmeId)
      await closeFileTabInStore(page, targetFileId)

      // 4. Commit unrelated lines above anchor -> reopen -> verify badge shifted 6 -> 9.
      commitLinesAboveAnchor(
        repo.worktreeAPath,
        ANCHOR_TARGET_PATH,
        ['// Inserted line 1', '// Inserted line 2', '// Inserted line 3'],
        'chore(inline-chat): prepend three lines above anchor'
      )
      const shiftedFileId = await openWorkspaceFileInStore(
        page,
        wtA.worktreeId,
        repo.worktreeAPath,
        ANCHOR_TARGET_PATH,
        'typescript'
      )
      await expect(
        page.locator('.orca-inline-chat-glyph-badge[data-inline-chat-line="9"]')
      ).toBeVisible({ timeout: 20_000 })
      await expect(
        page.locator('.orca-inline-chat-glyph-badge[data-inline-chat-line="6"]')
      ).toHaveCount(0)
      expect(await page.locator('.inline-chat-anchor-highlight').count()).toBeGreaterThan(0)
      await closeFileTabInStore(page, shiftedFileId)

      // 5. Modify anchored line & commit -> reopen -> verify anchor moved into unanchored drawer section.
      const unanchorCommitSubject =
        'chore(inline-chat): modify anchored line to trigger unanchoring'
      const wtAHeadSha = modifyAnchoredLineAndCommit(
        repo.worktreeAPath,
        ANCHOR_TARGET_PATH,
        ANCHOR_LINE_A,
        'export const inlineChatAnchorAlpha = "ANCHOR_ALPHA_MODIFIED"',
        unanchorCommitSubject
      )
      const unanchoredFileId = await openWorkspaceFileInStore(
        page,
        wtA.worktreeId,
        repo.worktreeAPath,
        ANCHOR_TARGET_PATH,
        'typescript'
      )
      const drawerTrigger = page.locator('[data-slot="inline-chat-drawer-trigger"]').first()
      await expect(drawerTrigger).toHaveAttribute('data-inline-chat-count', '1', {
        timeout: 20_000
      })
      await drawerTrigger.click()
      const unanchoredSection = page.locator('[data-inline-chat-drawer-section="unanchored"]')
      await expect(unanchoredSection).toBeVisible({ timeout: 10_000 })
      await expect(unanchoredSection.locator('[data-slot="inline-chat-drawer-card"]')).toHaveCount(
        1
      )
      await page.keyboard.press('Escape')
      await closeFileTabInStore(page, unanchoredFileId)

      // 6. Cross-worktree deletion protection: Worktree A committed chat -> delete Worktree A -> Worktree B.
      const wtADiffFileId = await openWorkspaceFileInStore(
        page,
        wtA.worktreeId,
        repo.worktreeAPath,
        DIFF_CASE_PATH,
        'typescript'
      )
      await selectMonacoLines(page, '.monaco-editor', 2, 2)
      await submitInlineChatFromSelection(page, 'Cross-worktree survival check', {
        waitForReplyText: 'Cross-worktree survival check'
      })
      await closeFloatingWindow(page)
      await closeFileTabInStore(page, wtADiffFileId)

      const wtB = await attachAndActivateWorktree(page, repo.repoPath, repo.worktreeBPath)
      await removeWorktreeViaStore(page, wtA.worktreeId)

      const wtBDiffFileId = await openWorkspaceFileInStore(
        page,
        wtB.worktreeId,
        repo.worktreeBPath,
        DIFF_CASE_PATH,
        'typescript'
      )
      const wtBDiffBadge = page.locator('.orca-inline-chat-glyph-badge[data-inline-chat-line="2"]')
      await expect(wtBDiffBadge).toBeVisible({ timeout: 20_000 })
      await wtBDiffBadge.click()
      await expect(floatingWindow).toContainText('Cross-worktree survival check', {
        timeout: 20_000
      })
      await expect(
        floatingWindow.locator('[data-inline-chat-origin-commit-pill="true"]')
      ).toContainText(wtAHeadSha.slice(0, 7))
      await closeFloatingWindow(page)
      await page.locator('[data-slot="inline-chat-drawer-trigger"]').first().click()
      await expect(page.locator('[data-slot="inline-chat-drawer-card"]').first()).toContainText(
        unanchorCommitSubject
      )
      await page.keyboard.press('Escape')
      await closeFileTabInStore(page, wtBDiffFileId)

      // 7. P0-1 Mid-turn [STUB_BLOCK] hard kill -> relaunch on same userDataDir -> 0 resurrected tabs/prompts.
      await openWorkspaceFileInStore(
        page,
        wtB.worktreeId,
        repo.worktreeBPath,
        ANCHOR_TARGET_PATH,
        'typescript'
      )
      await selectMonacoLines(page, '.monaco-editor', 6, 7)
      const blockedThread = await submitInlineChatFromSelection(
        page,
        `${ACP_STUB_TRIGGERS.BLOCK} Mid-turn kill check`
      )
      await expect
        .poll(() => blockReadyFileExists(stubPaths.blockReadyFile), {
          timeout: 30_000,
          message: 'ACP stub did not write ORCA_ACP_STUB_BLOCK_READY_FILE during [STUB_BLOCK]'
        })
        .toBe(true)

      session.assertClean(currentApp)
      hardKillElectronProcess(currentApp)
      currentApp = undefined

      const secondLaunch = await session.launch({ extraArgs: ['--force-device-scale-factor=1'] })
      currentApp = secondLaunch.app
      const restoredPage = secondLaunch.page
      await waitForSessionReady(restoredPage)
      await setViewportAndTheme(restoredPage, 'dark')

      const postKillState = await restoredPage.evaluate(async (killedSessionId) => {
        const state = window.__store?.getState()
        const allAgentSessionTabs = Object.values(state?.unifiedTabsByWorktree ?? {})
          .flat()
          .filter((tab) => tab.contentType === 'agent-session')
        const vault = await window.api.aiVault.listSessions({})
        const leakedVault = (vault?.sessions ?? []).filter(
          (row) => row.sessionId === killedSessionId || row.id === killedSessionId
        )
        return {
          agentSessionTabCount: allAgentSessionTabs.length,
          toastCount: document.querySelectorAll('[data-sonner-toast], [data-toast-card]').length,
          dialogCount: document.querySelectorAll('[role="dialog"], [role="alertdialog"]').length,
          leakedStatusCount: Array.from(state?.agentStatusByPaneKey.keys() ?? []).filter((k) =>
            k.includes(killedSessionId)
          ).length,
          leakedVaultCount: leakedVault.length
        }
      }, blockedThread.sessionId)
      expect(postKillState).toEqual({
        agentSessionTabCount: 0,
        toastCount: 0,
        dialogCount: 0,
        leakedStatusCount: 0,
        leakedVaultCount: 0
      })
      session.assertClean(currentApp)
    } finally {
      await session.dispose(currentApp)
    }
  }
)

multiWindowTest(
  '@golden inline chat diff 4-states, geometry non-collision, markdown 4-views with virtualized remount and export hide, and multi-window sync',
  async (
    { electronApp, multiWindowTrap, primaryPage, registerPostElectronShutdownCleanup },
    testInfo
  ) => {
    // Covers 4-state diffs, large diff fallback, 4 markdown views + 600KB virtualized remount, and dual-window sync.
    multiWindowTest.setTimeout(240_000)

    const repo = createInlineChatFixtureRepo()
    const stubPaths = createInlineChatStubPaths()
    registerPostElectronShutdownCleanup(async () => {
      repo.cleanup()
      rmSync(stubPaths.rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
    })
    seedFourStateDiffs(repo.worktreeAPath)

    await waitForSessionReady(primaryPage)
    await dismissSetupScriptPrompts(primaryPage)
    await setViewportAndTheme(primaryPage, 'light')
    await configureOpenCode2Stub(primaryPage, stubPaths)

    const wtA = await attachAndActivateWorktree(primaryPage, repo.repoPath, repo.worktreeAPath)
    await dismissSetupScriptPrompts(primaryPage)
    await primaryPage.evaluate(async () => {
      window.__store?.getState().setRightSidebarOpen(false)
      await window.__store?.getState().updateSettings({
        diffDefaultView: 'side-by-side',
        diffCollapseUnchangedRegions: false
      })
    })

    // 1. Diff views: unstaged side-by-side (original + modified + hidden-middle line 79) & geometry non-collision.
    await openDiffTab(primaryPage, wtA.worktreeId, repo.worktreeAPath, DIFF_CASE_PATH, false)
    await expect(primaryPage.locator('.monaco-diff-editor.side-by-side')).toBeVisible({
      timeout: 20_000
    })

    await selectMonacoLines(primaryPage, '.original-in-monaco-diff-editor', 3, 3)
    await submitInlineChatFromSelection(primaryPage, 'Diff original side question', {
      waitForReplyText: 'context=present'
    })
    await closeFloatingWindow(primaryPage)

    await selectMonacoLines(primaryPage, '.modified-in-monaco-diff-editor', 3, 3)
    await submitInlineChatFromSelection(primaryPage, 'Diff modified side question', {
      waitForReplyText: 'context=present'
    })
    await closeFloatingWindow(primaryPage)

    await seedWorkingTreeChat(primaryPage, {
      worktree: wtA.worktreeId,
      filePath: DIFF_CASE_PATH,
      line: 79,
      rawText: 'export const diffHiddenMiddleTarget = "HIDDEN_MIDDLE_ANCHOR_TARGET"',
      clientMessageId: 'e2e-diff-hidden-middle-79',
      prompt: 'Middle unchanged region anchor'
    })

    // Assert glyphBadgeRect ∩ reviewPlusButtonRect = ∅ in BOTH light & dark themes at 1440x900.
    await assertGlyphBadgeDisjointFromReviewPlus(primaryPage, '.modified-in-monaco-diff-editor', 3)
    await primaryPage.screenshot({ path: testInfo.outputPath('inline-chat-diff-light.png') })
    await setViewportAndTheme(primaryPage, 'dark')
    await assertGlyphBadgeDisjointFromReviewPlus(primaryPage, '.modified-in-monaco-diff-editor', 3)
    await primaryPage.screenshot({ path: testInfo.outputPath('inline-chat-diff-dark.png') })

    // Unified diff: original-side anchor routes into drawer's original-deleted section.
    await primaryPage.evaluate(async () => {
      await window.__store?.getState().updateSettings({ diffDefaultView: 'inline' })
    })
    await expect(primaryPage.locator('.monaco-diff-editor.side-by-side')).toHaveCount(0, {
      timeout: 10_000
    })
    await primaryPage.locator('[data-slot="inline-chat-drawer-trigger"]').first().click()
    await expect(
      primaryPage.locator('[data-inline-chat-drawer-section="original-deleted"]')
    ).toBeVisible({ timeout: 15_000 })
    await primaryPage.keyboard.press('Escape')

    // hideUnchangedRegions fold/expand reveal on line 79.
    await primaryPage.evaluate(async () => {
      await window.__store?.getState().updateSettings({
        diffDefaultView: 'side-by-side',
        diffCollapseUnchangedRegions: true
      })
    })
    await expect(primaryPage.locator('.monaco-diff-editor.side-by-side')).toBeVisible({
      timeout: 15_000
    })
    const line79Badge = primaryPage.locator(
      '.modified-in-monaco-diff-editor .orca-inline-chat-glyph-badge[data-inline-chat-line="79"]'
    )
    await expect(line79Badge).toHaveCount(0, { timeout: 10_000 })
    await primaryPage.locator('[data-slot="inline-chat-drawer-trigger"]').first().click()
    const line79Card = primaryPage
      .locator('[data-slot="inline-chat-drawer-card"]')
      .filter({ hasText: 'L79' })
      .first()
    await expect(line79Card).toBeVisible({ timeout: 15_000 })
    await line79Card.getByRole('button', { name: /Open/i }).click()
    await expect(line79Badge).toBeVisible({ timeout: 15_000 })
    await closeFloatingWindow(primaryPage)
    await primaryPage.evaluate(async () => {
      await window.__store?.getState().updateSettings({ diffCollapseUnchangedRegions: false })
    })
    multiWindowTrap.assertClean()

    // Staged diff (index viewTarget).
    await openDiffTab(primaryPage, wtA.worktreeId, repo.worktreeAPath, STAGED_CASE_PATH, true)
    await expect(primaryPage.locator('.monaco-diff-editor')).toBeVisible({ timeout: 20_000 })
    await selectMonacoLines(primaryPage, '.modified-in-monaco-diff-editor', 1, 1)
    await submitInlineChatFromSelection(primaryPage, 'Staged diff anchor check', {
      waitForReplyText: STAGED_CASE_PATH
    })
    await closeFloatingWindow(primaryPage)
    multiWindowTrap.assertClean()

    // Committed diff (commit viewTarget).
    await primaryPage.evaluate(
      ({ wtId, wtPath, relPath, parentSha, commitSha, subject }) => {
        window.__store?.getState().openCommitDiff(
          wtId,
          wtPath,
          { path: relPath, status: 'modified', added: 2, removed: 2 },
          {
            commitOid: commitSha,
            parentOid: parentSha,
            compareRef: commitSha,
            baseRef: parentSha,
            subject
          },
          'typescript'
        )
      },
      {
        wtId: wtA.worktreeId,
        wtPath: repo.worktreeAPath,
        relPath: DIFF_CASE_PATH,
        parentSha: repo.initialCommitSha,
        commitSha: repo.seededCommitSha,
        subject: COMMIT_SEED_SUBJECT
      }
    )
    await expect(primaryPage.locator('.monaco-diff-editor')).toBeVisible({ timeout: 20_000 })
    await expect(
      primaryPage.locator('[data-slot="inline-chat-drawer-trigger"]').first()
    ).toHaveAttribute('data-inline-chat-count', /[1-9]/, { timeout: 15_000 })
    multiWindowTrap.assertClean()

    // Truncated large diff: new inline chat disabled while drawer remains accessible with large-diff banner.
    await openDiffTab(primaryPage, wtA.worktreeId, repo.worktreeAPath, LARGE_DIFF_PATH, false)
    await expect(primaryPage.locator('[data-agent-selection-action="inline-chat"]')).toHaveCount(0)
    const largeDrawerTrigger = primaryPage
      .locator('[data-slot="inline-chat-drawer-trigger"]')
      .first()
    await expect(largeDrawerTrigger).toBeVisible({ timeout: 15_000 })
    await largeDrawerTrigger.click()
    await expect(primaryPage.locator('[data-inline-chat-drawer-banner="large-diff"]')).toBeVisible({
      timeout: 15_000
    })
    await primaryPage.keyboard.press('Escape')
    multiWindowTrap.assertClean()

    // 2. Markdown 4-views (Source / Rich / Preview / Dedicated Split Preview) + Export hide + Virtualized remount.
    const richMdId = await openWorkspaceFileInStore(
      primaryPage,
      wtA.worktreeId,
      repo.worktreeAPath,
      RICH_MARKDOWN_PATH,
      'markdown'
    )
    await primaryPage.evaluate((fid) => {
      window.__store?.getState().setMarkdownViewMode(fid, 'source')
    }, richMdId)
    await expect(primaryPage.locator('.monaco-editor .view-lines')).toBeVisible({ timeout: 20_000 })

    const mdLines = await primaryPage.evaluate(
      async ({ wtPath, relPath }) => {
        const raw = await window.api.fs.readFile({ filePath: `${wtPath}/${relPath}` })
        return ('content' in raw ? raw.content : '').split(/\r?\n/)
      },
      { wtPath: repo.worktreeAPath, relPath: RICH_MARKDOWN_PATH }
    )
    for (const [id, needle, msg] of [
      ['e2e-md-prose', MD_PROSE_TARGET, 'Markdown prose anchor'],
      ['e2e-md-callout', MD_CALLOUT_TARGET, 'Markdown callout anchor'],
      ['e2e-md-katex', 'E = mc^2', 'Markdown KaTeX block anchor']
    ] as const) {
      const idx = mdLines.findIndex((l) => l.includes(needle))
      await seedWorkingTreeChat(primaryPage, {
        worktree: wtA.worktreeId,
        filePath: RICH_MARKDOWN_PATH,
        line: idx + 1,
        rawText: mdLines[idx],
        clientMessageId: id,
        prompt: msg,
        visibleText: needle
      })
    }
    await expect(primaryPage.locator('.orca-inline-chat-glyph-badge')).toHaveCount(3, {
      timeout: 20_000
    })

    // Rich view (ProseMirror): verify prose + callout + KaTeX anchors render without drift.
    await primaryPage.evaluate((fid) => {
      window.__store?.getState().setMarkdownViewMode(fid, 'rich')
    }, richMdId)
    await expect(primaryPage.locator('.rich-markdown-editor')).toBeVisible({ timeout: 20_000 })
    await expect
      .poll(
        () =>
          primaryPage.evaluate(
            ({ prose, callout }) => {
              const hlNodes = Array.from(
                document.querySelectorAll('.rich-markdown-editor .inline-chat-anchor-highlight')
              )
              const text = hlNodes.map((n) => n.textContent ?? '').join(' ')
              return {
                hasHighlights: hlNodes.length >= 2,
                railBadges: document.querySelectorAll(
                  '.orca-markdown-chat-rail .orca-inline-chat-glyph-badge'
                ).length,
                hasProse: text.includes(prose),
                hasCallout: text.includes(callout)
              }
            },
            { prose: MD_PROSE_TARGET, callout: MD_CALLOUT_TARGET }
          ),
        { timeout: 15_000, message: 'Rich markdown view highlights or rail badges did not settle' }
      )
      .toEqual({ hasHighlights: true, railBadges: 3, hasProse: true, hasCallout: true })

    // Preview view (dedicated MarkdownPreview tab) + KaTeX/Mermaid + export hide check in dark & light.
    const richPreviewId = `markdown-preview::${richMdId}`
    await openMarkdownPreviewTab(
      primaryPage,
      wtA.worktreeId,
      repo.worktreeAPath,
      RICH_MARKDOWN_PATH,
      richMdId
    )
    await expect(primaryPage.locator('.markdown-body')).toBeVisible({ timeout: 20_000 })
    await expect
      .poll(
        () =>
          primaryPage.evaluate(() => {
            const body = document.querySelector('.markdown-body')
            const clone = body?.cloneNode(true)
            if (clone instanceof HTMLElement) {
              clone.querySelectorAll('[data-orca-export-hide]').forEach((el) => el.remove())
            }
            return {
              railExportHide:
                document
                  .querySelector('.orca-markdown-chat-rail')
                  ?.getAttribute('data-orca-export-hide') ?? null,
              hasCssHighlights: (CSS.highlights?.get('orca-inline-chat')?.size ?? 0) >= 2,
              railBadges: document.querySelectorAll(
                '.orca-markdown-chat-rail .orca-inline-chat-glyph-badge[data-orca-export-hide="true"]'
              ).length,
              hasKatex: Boolean(body?.querySelector('.katex')),
              hasMermaidSvg: Boolean(body?.querySelector('svg')),
              exportRailCount:
                clone instanceof HTMLElement
                  ? clone.querySelectorAll(
                      '.orca-markdown-chat-rail, .orca-inline-chat-glyph-badge'
                    ).length
                  : -1
            }
          }),
        {
          timeout: 15_000,
          message: 'Markdown preview highlights, rail badges, or export hide failed'
        }
      )
      .toEqual({
        railExportHide: 'true',
        hasCssHighlights: true,
        railBadges: 3,
        hasKatex: true,
        hasMermaidSvg: true,
        exportRailCount: 0
      })
    await primaryPage.screenshot({
      path: testInfo.outputPath('inline-chat-markdown-preview-dark.png')
    })
    await setViewportAndTheme(primaryPage, 'light')
    await primaryPage.screenshot({
      path: testInfo.outputPath('inline-chat-markdown-preview-light.png')
    })
    await setViewportAndTheme(primaryPage, 'dark')

    // 4th view: split Markdown Preview beside Source/Rich editor.
    await closeFileTabInStore(primaryPage, richPreviewId)
    await openMarkdownPreviewTab(
      primaryPage,
      wtA.worktreeId,
      repo.worktreeAPath,
      RICH_MARKDOWN_PATH,
      richMdId,
      true
    )
    await expect(primaryPage.locator('.rich-markdown-editor')).toBeVisible({ timeout: 15_000 })
    await expect(primaryPage.locator('.markdown-body')).toBeVisible({ timeout: 15_000 })
    await expect
      .poll(() => primaryPage.evaluate(() => CSS.highlights?.get('orca-inline-chat')?.size ?? 0), {
        timeout: 15_000
      })
      .toBeGreaterThanOrEqual(1)
    await closeFileTabInStore(primaryPage, richPreviewId)
    await closeFileTabInStore(primaryPage, richMdId)

    // Virtualized long Markdown (> 600KB) in MarkdownPreview: scroll away to unmount, then reveal/remount.
    const virtualMdId = await openWorkspaceFileInStore(
      primaryPage,
      wtA.worktreeId,
      repo.worktreeAPath,
      VIRTUALIZED_MARKDOWN_PATH,
      'markdown'
    )
    const virtualPreviewId = `markdown-preview::${virtualMdId}`
    await seedWorkingTreeChat(primaryPage, {
      worktree: wtA.worktreeId,
      filePath: VIRTUALIZED_MARKDOWN_PATH,
      line: 7,
      rawText: MD_VIRTUAL_TOP_TARGET,
      clientMessageId: 'e2e-md-virtual-top',
      prompt: 'Virtualized top anchor',
      visibleText: MD_VIRTUAL_TOP_TARGET
    })
    await openMarkdownPreviewTab(
      primaryPage,
      wtA.worktreeId,
      repo.worktreeAPath,
      VIRTUALIZED_MARKDOWN_PATH,
      virtualMdId
    )
    await expect(primaryPage.locator('[data-preview-block-index]').first()).toBeVisible({
      timeout: 25_000
    })
    await expect
      .poll(() => readMarkdownPreviewTopState(primaryPage, MD_VIRTUAL_TOP_TARGET), {
        timeout: 20_000
      })
      .toEqual({ badges: 1, hasTop: true })

    await primaryPage.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('.markdown-body')?.parentElement
      if (scroller) {
        scroller.scrollTop = scroller.scrollHeight
      }
    })
    await expect
      .poll(
        () =>
          primaryPage.evaluate(
            (targetText) =>
              document.querySelector('.markdown-body')?.textContent?.includes(targetText) ?? false,
            MD_VIRTUAL_TOP_TARGET
          ),
        {
          timeout: 15_000,
          message: 'Top virtualized markdown block did not unmount on bottom scroll'
        }
      )
      .toBe(false)

    await primaryPage.locator('[data-slot="inline-chat-drawer-trigger"]').first().click()
    await primaryPage
      .locator('[data-slot="inline-chat-drawer-card"]')
      .first()
      .getByRole('button', { name: /Open/i })
      .click()
    await expect
      .poll(() => readMarkdownPreviewTopState(primaryPage, MD_VIRTUAL_TOP_TARGET), {
        timeout: 20_000,
        message: 'Top virtualized markdown block did not remount with badge'
      })
      .toEqual({ badges: 1, hasTop: true })
    await closeFloatingWindow(primaryPage)
    await closeFileTabInStore(primaryPage, virtualPreviewId)
    await closeFileTabInStore(primaryPage, virtualMdId)
    multiWindowTrap.assertClean()

    // 3. Multi-window live sync between primary window and AuxiliaryWorkbenchRoot.
    await openWorkspaceFileInStore(
      primaryPage,
      wtA.worktreeId,
      repo.worktreeAPath,
      ANCHOR_TARGET_PATH,
      'typescript'
    )
    await primaryPage.evaluate(() => {
      window.__store?.getState().setRightSidebarTab('explorer')
      window.__store?.getState().setRightSidebarOpen(true)
    })
    await primaryPage.getByTestId('detach-right-sidebar-button').click()
    const auxPage = await waitForAuxiliaryPage(electronApp, {
      slot: 'right-sidebar',
      trap: multiWindowTrap
    })
    await auxPage.setViewportSize(INLINE_CHAT_VIEWPORT)

    await openWorkspaceFileInStore(
      auxPage,
      wtA.worktreeId,
      repo.worktreeAPath,
      ANCHOR_TARGET_PATH,
      'typescript'
    )
    const primaryDrawerTrigger = primaryPage
      .locator('[data-slot="inline-chat-drawer-trigger"]')
      .first()
    await expect(primaryDrawerTrigger).toHaveAttribute('data-inline-chat-count', '0', {
      timeout: 15_000
    })

    await selectMonacoLines(auxPage, '[data-testid="auxiliary-editor-deck"] .monaco-editor', 6, 7)
    await submitInlineChatFromSelection(auxPage, 'Auxiliary multi-window live sync test', {
      waitForReplyText: 'context=present'
    })
    await expect(primaryDrawerTrigger).toHaveAttribute('data-inline-chat-count', '1', {
      timeout: 15_000
    })
    await expect(
      primaryPage.locator('.orca-inline-chat-glyph-badge[data-inline-chat-line="6"]')
    ).toBeVisible({ timeout: 15_000 })
    await auxPage.screenshot({ path: testInfo.outputPath('inline-chat-auxiliary-window.png') })
    multiWindowTrap.assertClean()
  }
)
