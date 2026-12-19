import { rmSync } from 'node:fs'
import path from 'node:path'
import { expect, type ElectronApplication, type Page } from '@stablyai/playwright-test'
import { forceQuitElectronAppForE2E } from '../desktop/electron-fixtures/electron-process-shutdown'
import { test } from '../desktop/electron-fixtures/orca-app'
import { createRestartSession } from '../desktop/electron-fixtures/orca-restart'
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
  selectDomTextInContainer,
  selectMonacoLines,
  setViewportAndTheme,
  submitInlineChatFromSelection
} from './golden-inline-chat-driver'
import {
  ANCHOR_LINE_A,
  ANCHOR_LINE_B,
  ANCHOR_LINE_C,
  ANCHOR_TARGET_PATH,
  blockReadyFileExists,
  COMMIT_SEED_SUBJECT,
  commitLinesAboveAnchor,
  createInlineChatFixtureRepo,
  createInlineChatStubPaths,
  DIFF_CASE_PATH,
  LARGE_DIFF_PATH,
  MD_CALLOUT_TARGET,
  MD_PROSE_TARGET,
  MD_VIRTUAL_TOP_TARGET,
  modifyAnchoredLineAndCommit,
  readMainSessionSubscriberCount,
  readMonacoDecoratedLines,
  readPromptLedgerEntries,
  RICH_MARKDOWN_PATH,
  seedFourStateDiffs,
  STAGED_CASE_PATH,
  VIRTUALIZED_MARKDOWN_PATH,
  waitForNextSelectionChange
} from './golden-inline-chat-fixture'

test.use({ orcaAppExtraArgs: ['--force-device-scale-factor=1'] })

const closeFileTabInStore = (page: Page, fileId: string) =>
  page.evaluate((id) => window.__store?.getState().closeFile(id), fileId)

const setMdViewMode = (page: Page, fileId: string, mode: 'source' | 'rich') =>
  page.evaluate(({ fid, m }) => window.__store?.getState().setMarkdownViewMode(fid, m), {
    fid: fileId,
    m: mode
  })

const openFileForWt = (
  page: Page,
  wt: { worktreeId: string; path: string },
  rel: string,
  lang: string
) => openWorkspaceFileInStore(page, wt.worktreeId, wt.path, rel, lang)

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

test(
  '@golden inline chat anchor lifecycle, isolation, subscriber probe, nested Esc, cross-worktree survival, and mid-turn kill anti-resurrection',
  // oxlint-disable-next-line no-empty-pattern -- manages its own restart session and temp fixtures
  async ({}, testInfo) => {
    // Full two-launch Electron flow with ACP stub turns, git mutations, worktree deletion, hard kill, and relaunch.
    test.setTimeout(240_000)

    const repo = createInlineChatFixtureRepo()
    const stubPaths = createInlineChatStubPaths()
    const session = createRestartSession(testInfo)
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

      const wtA = {
        ...(await attachAndActivateWorktree(page, repo.repoPath, repo.worktreeAPath)),
        path: repo.worktreeAPath
      }
      await dismissSetupScriptPrompts(page)
      const initialNonEditorTabs = await page.evaluate(
        (wtId) =>
          (window.__store?.getState().unifiedTabsByWorktree[wtId] ?? []).filter(
            (t) => t.contentType !== 'editor' && t.contentType !== 'diff'
          ).length,
        wtA.worktreeId
      )

      // 1. Core anchor creation & ACP stub ledger verification + zero leakage.
      const targetFileId = await openFileForWt(page, wtA, ANCHOR_TARGET_PATH, 'typescript')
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
      await expect
        .poll(() => readMonacoDecoratedLines(page), {
          timeout: 10_000,
          message: 'Initial Monaco decoration did not cover exact lines 6-8'
        })
        .toEqual({ lines: [6, 7, 8], texts: [ANCHOR_LINE_A, ANCHOR_LINE_B, ANCHOR_LINE_C] })
      await badgeLine6.click()
      await expect(floatingWindow).toBeVisible({ timeout: 10_000 })
      await expect
        .poll(() => readMainSessionSubscriberCount(currentApp!, created.sessionId), {
          timeout: 10_000
        })
        .toBeGreaterThan(0)

      const readmeId = await openFileForWt(page, wtA, 'README.md', 'markdown')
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
      const shiftedFileId = await openFileForWt(page, wtA, ANCHOR_TARGET_PATH, 'typescript')
      await expect(
        page.locator('.orca-inline-chat-glyph-badge[data-inline-chat-line="9"]')
      ).toBeVisible({ timeout: 20_000 })
      await expect(
        page.locator('.orca-inline-chat-glyph-badge[data-inline-chat-line="6"]')
      ).toHaveCount(0)
      await expect
        .poll(() => readMonacoDecoratedLines(page), {
          timeout: 15_000,
          message: 'Shifted Monaco decoration did not move cleanly to lines 9-11'
        })
        .toEqual({ lines: [9, 10, 11], texts: [ANCHOR_LINE_A, ANCHOR_LINE_B, ANCHOR_LINE_C] })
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
      const unanchoredFileId = await openFileForWt(page, wtA, ANCHOR_TARGET_PATH, 'typescript')
      const drawerTrigger = page.locator('[data-slot="inline-chat-drawer-trigger"]').first()
      await expect(drawerTrigger).toHaveAttribute('data-inline-chat-count', '1', {
        timeout: 20_000
      })
      await expect(
        page.locator('.inline-chat-anchor-highlight, .inline-chat-anchor-highlight-active')
      ).toHaveCount(0)
      await expect(page.locator('.orca-inline-chat-glyph-badge')).toHaveCount(0)
      await drawerTrigger.click()
      const unanchoredSection = page.locator('[data-inline-chat-drawer-section="unanchored"]')
      await expect(unanchoredSection).toBeVisible({ timeout: 10_000 })
      await expect(unanchoredSection.locator('[data-slot="inline-chat-drawer-card"]')).toHaveCount(
        1
      )
      await page.keyboard.press('Escape')
      await closeFileTabInStore(page, unanchoredFileId)

      // 6. Cross-worktree deletion protection: Worktree A committed chat -> delete Worktree A -> Worktree B.
      const wtADiffFileId = await openFileForWt(page, wtA, DIFF_CASE_PATH, 'typescript')
      await selectMonacoLines(page, '.monaco-editor', 2, 2)
      await submitInlineChatFromSelection(page, 'Cross-worktree survival check', {
        waitForReplyText: 'Cross-worktree survival check'
      })
      await closeFloatingWindow(page)
      await closeFileTabInStore(page, wtADiffFileId)

      const wtB = {
        ...(await attachAndActivateWorktree(page, repo.repoPath, repo.worktreeBPath)),
        path: repo.worktreeBPath
      }
      await removeWorktreeViaStore(page, wtA.worktreeId)

      const wtBDiffFileId = await openFileForWt(page, wtB, DIFF_CASE_PATH, 'typescript')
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
      await openFileForWt(page, wtB, ANCHOR_TARGET_PATH, 'typescript')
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

      await forceQuitElectronAppForE2E(currentApp)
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
    } finally {
      await session.dispose(currentApp)
      repo.cleanup()
      rmSync(stubPaths.rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
    }
  }
)

test('@golden inline chat diff 4-states, geometry non-collision, and markdown 4-views with virtualized remount and export hide', async ({
  orcaPage: primaryPage,
  registerPostElectronShutdownCleanup
}, testInfo) => {
  // Covers 4-state diffs, large diff fallback, and 4 markdown views + 600KB virtualized remount.
  test.setTimeout(240_000)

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

  const wtA = {
    ...(await attachAndActivateWorktree(primaryPage, repo.repoPath, repo.worktreeAPath)),
    path: repo.worktreeAPath
  }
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

  // Staged diff (index viewTarget).
  await openDiffTab(primaryPage, wtA.worktreeId, repo.worktreeAPath, STAGED_CASE_PATH, true)
  await expect(primaryPage.locator('.monaco-diff-editor')).toBeVisible({ timeout: 20_000 })
  await selectMonacoLines(primaryPage, '.modified-in-monaco-diff-editor', 1, 1)
  await submitInlineChatFromSelection(primaryPage, 'Staged diff anchor check', {
    waitForReplyText: STAGED_CASE_PATH
  })
  await closeFloatingWindow(primaryPage)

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

  // Truncated large diff: new inline chat disabled while drawer remains accessible with large-diff banner.
  await openDiffTab(primaryPage, wtA.worktreeId, repo.worktreeAPath, LARGE_DIFF_PATH, false)
  await expect(primaryPage.locator('[data-agent-selection-action="inline-chat"]')).toHaveCount(0)
  const largeDrawerTrigger = primaryPage.locator('[data-slot="inline-chat-drawer-trigger"]').first()
  await expect(largeDrawerTrigger).toBeVisible({ timeout: 15_000 })
  await largeDrawerTrigger.click()
  await expect(primaryPage.locator('[data-inline-chat-drawer-banner="large-diff"]')).toBeVisible({
    timeout: 15_000
  })
  await primaryPage.keyboard.press('Escape')

  // 2. Markdown 4-views (Rich / Preview / Source / Split Preview) + Export hide + Virtualized remount.
  const richMdId = await openFileForWt(primaryPage, wtA, RICH_MARKDOWN_PATH, 'markdown')
  await setMdViewMode(primaryPage, richMdId, 'rich')
  const proseParagraph = primaryPage
    .locator('.rich-markdown-editor p', { hasText: MD_PROSE_TARGET })
    .first()
  await expect(proseParagraph).toBeVisible({ timeout: 20_000 })
  await proseParagraph.click({ position: { x: 4, y: 10 } })
  await primaryPage.keyboard.press('Home')
  await primaryPage.keyboard.down('Shift')
  const richSelectionCommitted = waitForNextSelectionChange(primaryPage)
  await primaryPage.keyboard.press('End')
  await richSelectionCommitted
  await primaryPage.keyboard.up('Shift')
  await submitInlineChatFromSelection(primaryPage, 'Markdown prose anchor', {
    waitForReplyText: 'context=present'
  })
  await closeFloatingWindow(primaryPage)

  const mdLines = await primaryPage.evaluate(
    async (filePath) => {
      const raw = await window.api.fs.readFile({ filePath })
      return ('content' in raw ? raw.content : '').split(/\r?\n/)
    },
    path.join(repo.worktreeAPath, RICH_MARKDOWN_PATH)
  )
  const katexIdx = mdLines.findIndex((l) => l.includes('E = mc^2'))
  await seedWorkingTreeChat(primaryPage, {
    worktree: wtA.worktreeId,
    filePath: RICH_MARKDOWN_PATH,
    line: katexIdx + 1,
    rawText: mdLines[katexIdx],
    clientMessageId: 'e2e-md-katex',
    prompt: 'Markdown KaTeX block anchor',
    visibleText: 'E = mc^2'
  })

  // Preview view (dedicated MarkdownPreview tab): real DOM selection on callout + KaTeX fallback + export hide.
  const richPreviewId = `markdown-preview::${richMdId}`
  const openPreview = (rel: string, srcId: string, split = false) =>
    openMarkdownPreviewTab(primaryPage, wtA.worktreeId, wtA.path, rel, srcId, split)
  await openPreview(RICH_MARKDOWN_PATH, richMdId)
  await expect(primaryPage.locator('.markdown-body')).toBeVisible({ timeout: 20_000 })
  await selectDomTextInContainer(primaryPage, '.markdown-body', MD_CALLOUT_TARGET)
  await submitInlineChatFromSelection(primaryPage, 'Markdown callout anchor', {
    waitForReplyText: 'context=present'
  })
  await closeFloatingWindow(primaryPage)

  await expect
    .poll(
      () =>
        primaryPage.evaluate(() => {
          const body = document.querySelector('.markdown-body')
          const clone = body?.cloneNode(true)
          if (clone instanceof HTMLElement) {
            clone.querySelectorAll('[data-orca-export-hide]').forEach((el) => el.remove())
          }
          const blocks = Array.from(
            body?.querySelectorAll('[data-inline-chat-block-anchor="anchored"]') ?? []
          )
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
            hasKatexBlockAnchor:
              blocks.length === 1 &&
              blocks.some(
                (el) => el.matches('.katex, .katex-display') || Boolean(el.querySelector('.katex'))
              ),
            hasMermaidSvg: Boolean(body?.querySelector('svg')),
            exportRailCount:
              clone instanceof HTMLElement
                ? clone.querySelectorAll('.orca-markdown-chat-rail, .orca-inline-chat-glyph-badge')
                    .length
                : -1
          }
        }),
      {
        timeout: 15_000,
        message: 'Markdown preview anchors, KaTeX fallback, or export hide failed'
      }
    )
    .toEqual({
      railExportHide: 'true',
      hasCssHighlights: true,
      railBadges: 3,
      hasKatex: true,
      hasKatexBlockAnchor: true,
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

  // Rich view (ProseMirror): verify prose + callout + KaTeX block-border fallback without drift.
  await closeFileTabInStore(primaryPage, richPreviewId)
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
            const blocks = Array.from(
              document.querySelectorAll(
                '.rich-markdown-editor [data-inline-chat-block-anchor="anchored"]'
              )
            )
            return {
              hasHighlights: hlNodes.length >= 2,
              railBadges: document.querySelectorAll(
                '.orca-markdown-chat-rail .orca-inline-chat-glyph-badge'
              ).length,
              hasProse: text.includes(prose),
              hasCallout: text.includes(callout),
              hasKatexBlockAnchor:
                blocks.length === 1 &&
                blocks.some(
                  (el) =>
                    el.matches('.katex, .katex-display') || Boolean(el.querySelector('.katex'))
                )
            }
          },
          { prose: MD_PROSE_TARGET, callout: MD_CALLOUT_TARGET }
        ),
      { timeout: 15_000, message: 'Rich markdown anchors, KaTeX fallback, or rail badges failed' }
    )
    .toEqual({
      hasHighlights: true,
      railBadges: 3,
      hasProse: true,
      hasCallout: true,
      hasKatexBlockAnchor: true
    })

  // Source view (Monaco): verify all 3 anchors (prose, callout, KaTeX) show badges, then split Preview.
  await setMdViewMode(primaryPage, richMdId, 'source')
  await expect(primaryPage.locator('.monaco-editor .view-lines')).toBeVisible({ timeout: 20_000 })
  await expect(primaryPage.locator('.orca-inline-chat-glyph-badge')).toHaveCount(3, {
    timeout: 20_000
  })

  // 4th view: split Markdown Preview beside Rich editor.
  await setMdViewMode(primaryPage, richMdId, 'rich')
  await openPreview(RICH_MARKDOWN_PATH, richMdId, true)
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
  const virtualMdId = await openFileForWt(primaryPage, wtA, VIRTUALIZED_MARKDOWN_PATH, 'markdown')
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
  await openPreview(VIRTUALIZED_MARKDOWN_PATH, virtualMdId)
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
})

test('@golden inline chat first-run turn completion stops spinning and closing immediately shows gutter badge', async ({
  orcaPage: page,
  registerPostElectronShutdownCleanup
}) => {
  test.setTimeout(120_000)

  const repo = createInlineChatFixtureRepo()
  const stubPaths = createInlineChatStubPaths()
  registerPostElectronShutdownCleanup(async () => {
    repo.cleanup()
    rmSync(stubPaths.rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
  })

  await waitForSessionReady(page)
  await dismissSetupScriptPrompts(page)
  await setViewportAndTheme(page, 'light')
  await configureOpenCode2Stub(page, stubPaths)

  const wtA = {
    ...(await attachAndActivateWorktree(page, repo.repoPath, repo.worktreeAPath)),
    path: repo.worktreeAPath
  }
  await dismissSetupScriptPrompts(page)

  // 1. Select code in an open Monaco editor and start the first Quick Chat with a delayed turn.
  const targetFileId = await openFileForWt(page, wtA, ANCHOR_TARGET_PATH, 'typescript')
  await selectMonacoLines(page, '.monaco-editor', 6, 8)
  await submitInlineChatFromSelection(
    page,
    `${ACP_STUB_TRIGGERS.blockForMs(1500)} Verify live status and gutter badge`,
    { waitForThreadMode: true }
  )

  const floatingWindow = page.locator('[data-slot="inline-chat-floating-window"]')
  const switcherTrigger = floatingWindow.locator('[data-inline-chat-switcher-trigger="true"]')

  // While the agent is running, the Quick Chat header status must show the working spinner.
  await expect(switcherTrigger.locator('.animate-spin')).toBeVisible({ timeout: 10_000 })

  // 2. Wait for the agent turn to finish and assert status transitions to idle WITHOUT reopening.
  await expect(floatingWindow).toContainText('context=present', { timeout: 25_000 })
  await expect(switcherTrigger.locator('.animate-spin')).toHaveCount(0, { timeout: 15_000 })
  await expect(switcherTrigger.locator('[role="img"][aria-label="Idle"]')).toBeVisible({
    timeout: 10_000
  })
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const win = window.__store?.getState().inlineChatFloatingWindow
          return win?.mode === 'thread' ? (win.anchorSnapshot?.threads[0]?.liveState ?? null) : null
        }),
      { timeout: 10_000, message: 'Quick Chat floating thread liveState did not settle to idle' }
    )
    .toBe('idle')

  // 3. Close Quick Chat and IMMEDIATELY assert the left gutter shows the 1 badge WITHOUT reopening.
  await closeFloatingWindow(page)
  await expect(floatingWindow).toHaveCount(0)

  const badgeLine6 = page.locator('.orca-inline-chat-glyph-badge[data-inline-chat-line="6"]')
  await expect(badgeLine6).toBeVisible({ timeout: 5_000 })
  await expect(badgeLine6).toHaveText('1')
  await expect(badgeLine6).toHaveAttribute('data-inline-chat-thread-count', '1')
  await expect(badgeLine6).not.toHaveAttribute('data-inline-chat-pending', /.+/)

  const drawerTrigger = page.locator('[data-slot="inline-chat-drawer-trigger"]').first()
  await expect(drawerTrigger).toHaveAttribute('data-inline-chat-count', '1', { timeout: 5_000 })
  await expect(drawerTrigger).toHaveAttribute('data-inline-chat-live-state', 'idle')
  await expect
    .poll(() => readMonacoDecoratedLines(page), {
      timeout: 5_000,
      message: 'Monaco anchor decoration did not cover lines 6-8 after closing Quick Chat'
    })
    .toEqual({ lines: [6, 7, 8], texts: [ANCHOR_LINE_A, ANCHOR_LINE_B, ANCHOR_LINE_C] })

  await closeFileTabInStore(page, targetFileId)
})
