import path from 'node:path'
import { expect, type Page } from '@stablyai/playwright-test'
import { buildOpenCode2StubSettings } from '../fixtures/structured-acp-stub/acp-stub-contract'
import {
  type GeometryRect,
  INLINE_CHAT_VIEWPORT,
  type InlineChatStubPaths,
  rectsIntersect
} from './golden-inline-chat-fixture'
import { goldenWorktreePathsMatch } from './golden-source-control'

export async function setViewportAndTheme(page: Page, theme: 'light' | 'dark'): Promise<void> {
  await page.setViewportSize(INLINE_CHAT_VIEWPORT)
  await page.evaluate(async (t) => {
    await window.__store?.getState().updateSettings({ theme: t })
  }, theme)
  await expect
    .poll(
      () =>
        page.evaluate(() => ({
          isDark: document.documentElement.classList.contains('dark'),
          width: window.innerWidth,
          height: window.innerHeight,
          dpr: window.devicePixelRatio
        })),
      { timeout: 10_000, message: `Viewport 1440x900 DPR 1 or theme=${theme} did not settle` }
    )
    .toEqual({
      isDark: theme === 'dark',
      width: INLINE_CHAT_VIEWPORT.width,
      height: INLINE_CHAT_VIEWPORT.height,
      dpr: 1
    })
}

export async function configureOpenCode2Stub(
  page: Page,
  stubPaths: InlineChatStubPaths
): Promise<void> {
  const stubSettings = buildOpenCode2StubSettings(stubPaths)
  await page.evaluate(async (settings) => {
    const store = window.__store
    if (!store) {
      throw new Error('window.__store is not available')
    }
    await store.getState().updateSettings({
      defaultTuiAgent: 'opencode2',
      nativeChatProviders: { opencode2: true },
      customLspServers: [{ id: 'vtsls', enabled: false }],
      agentCmdOverrides: {
        ...store.getState().settings?.agentCmdOverrides,
        ...settings.agentCmdOverrides
      },
      agentDefaultEnv: {
        ...store.getState().settings?.agentDefaultEnv,
        ...settings.agentDefaultEnv
      }
    })
  }, stubSettings)
}

export async function attachAndActivateWorktree(
  page: Page,
  repoPath: string,
  worktreePath: string
): Promise<{ repoId: string; worktreeId: string }> {
  await page.evaluate(async (targetRepoPath) => {
    const result = await window.api.repos.add({ path: targetRepoPath })
    if ('error' in result) {
      throw new Error(result.error)
    }
    await window.__store?.getState().fetchRepos({ runtimeEnvironmentId: null, throwOnError: true })
    await window.__store
      ?.getState()
      .updateRepo(result.repo.id, { externalWorktreeVisibility: 'show' })
  }, repoPath)

  let resolved: { repoId: string; worktreeId: string } | null = null
  await expect
    .poll(
      async () => {
        const listed = await page.evaluate(async () => {
          const store = window.__store
          if (!store) {
            return []
          }
          await store.getState().fetchRepos({ runtimeEnvironmentId: null, throwOnError: true })
          const out: { id: string; path: string; worktrees: { id: string; path: string }[] }[] = []
          for (const repo of store.getState().repos) {
            await store.getState().fetchWorktrees(repo.id)
            const wts = (store.getState().worktreesByRepo[repo.id] ?? []).map((wt) => ({
              id: wt.id,
              path: wt.path
            }))
            out.push({ id: repo.id, path: repo.path, worktrees: wts })
          }
          return out
        })
        const repo = listed.find((c) => goldenWorktreePathsMatch(c.path, repoPath))
        const wt = repo?.worktrees.find((c) => goldenWorktreePathsMatch(c.path, worktreePath))
        if (!repo || !wt) {
          return false
        }
        resolved = { repoId: repo.id, worktreeId: wt.id }
        await page.evaluate(({ repoId, worktreeId }) => {
          window.__store?.getState().setActiveRepo(repoId)
          window.__store?.getState().setActiveWorktree(worktreeId)
        }, resolved)
        return true
      },
      { timeout: 25_000, message: `Worktree did not become active: ${worktreePath}` }
    )
    .toBe(true)
  return resolved!
}

export async function openWorkspaceFileInStore(
  page: Page,
  worktreeId: string,
  worktreePath: string,
  relativePath: string,
  language: string
): Promise<string> {
  const filePath = path.join(worktreePath, relativePath)
  const fileId = await page.evaluate(
    ({ wtId, absPath, relPath, lang }) => {
      const store = window.__store
      if (!store) {
        throw new Error('window.__store is not available')
      }
      store.getState().setActiveWorktree(wtId)
      return store.getState().openFile({
        filePath: absPath,
        relativePath: relPath,
        worktreeId: wtId,
        language: lang,
        mode: 'edit'
      })
    },
    { wtId: worktreeId, absPath: filePath, relPath: relativePath, lang: language }
  )
  await expect(page.locator('.editor-header-path').first()).toContainText(
    path.basename(relativePath),
    { timeout: 20_000 }
  )
  return fileId
}

export async function selectMonacoLines(
  page: Page,
  editorSelector: string,
  startLine: number,
  endLine: number
): Promise<void> {
  const viewportSurface = page.locator(`${editorSelector} .editor-scrollable`).first()
  await expect(viewportSurface).toBeVisible({ timeout: 20_000 })
  await viewportSurface.click({ position: { x: 48, y: 28 } })
  await page.keyboard.press('ControlOrMeta+Home')
  for (let i = 1; i < startLine; i += 1) {
    await page.keyboard.press('ArrowDown')
  }
  for (let i = startLine; i < endLine; i += 1) {
    await page.keyboard.press('Shift+ArrowDown')
  }
  await page.keyboard.press('Shift+End')
}

export async function submitInlineChatFromSelection(
  page: Page,
  promptText: string,
  options: { waitForReplyText?: string; waitForThreadMode?: boolean } = {}
): Promise<{ sessionId: string; threadId: string; anchorId: string }> {
  const btn = page
    .locator('[data-slot="editor-selection-agent-bar"] [data-agent-selection-action="inline-chat"]')
    .first()
  await expect(btn).toBeVisible({ timeout: 15_000 })
  await btn.click()
  const win = page.locator('[data-slot="inline-chat-floating-window"]')
  await expect(win).toBeVisible({ timeout: 15_000 })
  const composer = win.locator('textarea[data-native-chat-prompt-editor="true"]')
  await expect(composer).toBeVisible({ timeout: 15_000 })
  await composer.fill(promptText)
  await composer.press('Enter')

  let threadInfo: { sessionId: string; threadId: string; anchorId: string } | null = null
  if (options.waitForThreadMode !== false) {
    await expect
      .poll(
        async () => {
          threadInfo = await page.evaluate(() => {
            const w = window.__store?.getState().inlineChatFloatingWindow
            return w && w.mode === 'thread'
              ? { sessionId: w.sessionId, threadId: w.threadId, anchorId: w.anchorId }
              : null
          })
          return threadInfo
        },
        { timeout: 30_000, message: 'Inline Chat did not transition from draft to thread mode' }
      )
      .not.toBeNull()
  }
  if (options.waitForReplyText) {
    await expect(win).toContainText(options.waitForReplyText, { timeout: 30_000 })
  }
  return threadInfo!
}

export async function assertZeroInlineChatLeakage(
  page: Page,
  sessionId: string,
  worktreeId: string,
  expectedNonEditorTabCount: number
): Promise<void> {
  const snapshot = await page.evaluate(
    async ({ sid, wtId }) => {
      const state = window.__store?.getState()
      const vault = await window.api.aiVault.listSessions({})
      const tabs = state?.unifiedTabsByWorktree[wtId] ?? []
      return {
        toastCount: document.querySelectorAll('[data-sonner-toast], [data-toast-card]').length,
        chimeCount: Number(document.documentElement.dataset.icChimeCount ?? '0'),
        leakedStatusKeys: Array.from(state?.agentStatusByPaneKey.keys() ?? []).filter((k) =>
          k.includes(sid)
        ),
        leakedVaultCount: (vault?.sessions ?? []).filter(
          (r) => r.sessionId === sid || r.id === sid || r.agent === 'opencode2'
        ).length,
        resumeDialogCount: document.querySelectorAll(
          '[role="dialog"][aria-label*="Resume"], [role="alertdialog"]'
        ).length,
        agentSessionTabCount: tabs.filter((t) => t.contentType === 'agent-session').length,
        nonEditorTabCount: tabs.filter(
          (t) => t.contentType !== 'editor' && t.contentType !== 'diff'
        ).length
      }
    },
    { sid: sessionId, wtId: worktreeId }
  )
  expect(snapshot).toEqual({
    toastCount: 0,
    chimeCount: 0,
    leakedStatusKeys: [],
    leakedVaultCount: 0,
    resumeDialogCount: 0,
    agentSessionTabCount: 0,
    nonEditorTabCount: expectedNonEditorTabCount
  })
}

export async function assertGlyphBadgeDisjointFromReviewPlus(
  page: Page,
  editorSelector: string,
  lineNumber: number
): Promise<void> {
  const editorRoot = page.locator(editorSelector).first()
  const badgeSel = `.orca-inline-chat-glyph-badge[data-inline-chat-line="${lineNumber}"]`
  await expect(editorRoot.locator(badgeSel)).toBeVisible({ timeout: 15_000 })

  const hoverPoint = await editorRoot.evaluate((root, sel) => {
    const b = root.querySelector<HTMLElement>(sel)?.getBoundingClientRect()
    const g = root.querySelector<HTMLElement>('.margin-view-overlays')?.getBoundingClientRect()
    return b && g ? { x: g.left + 8, y: b.top + b.height / 2 } : null
  }, badgeSel)
  expect(hoverPoint).not.toBeNull()
  await page.mouse.move(hoverPoint!.x, hoverPoint!.y)

  let pair: { badgeRect: GeometryRect; plusRect: GeometryRect } | null = null
  await expect
    .poll(
      async () => {
        pair = await editorRoot.evaluate((root, sel) => {
          const badgeEl = root.querySelector<HTMLElement>(sel)
          const plusEl = root.querySelector<HTMLElement>('.orca-diff-comment-add-btn')
          if (!badgeEl || !plusEl) {
            return null
          }
          const st = window.getComputedStyle(plusEl)
          if (st.display === 'none' || st.visibility === 'hidden') {
            return null
          }
          const toRect = (r: DOMRect): GeometryRect => ({
            left: r.left,
            top: r.top,
            right: r.right,
            bottom: r.bottom,
            width: r.width,
            height: r.height
          })
          const b = badgeEl.getBoundingClientRect()
          const p = plusEl.getBoundingClientRect()
          return b.width > 0 && b.height > 0 && p.width > 0 && p.height > 0
            ? { badgeRect: toRect(b), plusRect: toRect(p) }
            : null
        }, badgeSel)
        return pair !== null
      },
      { timeout: 10_000, message: `Review "+" button did not appear on line ${lineNumber}` }
    )
    .toBe(true)
  expect(rectsIntersect(pair!.badgeRect, pair!.plusRect)).toBe(false)
}
