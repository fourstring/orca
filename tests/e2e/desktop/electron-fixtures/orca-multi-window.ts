import {
  _electron as electron,
  expect as playwrightExpect,
  type ElectronApplication,
  type Page,
  type TestInfo
} from '@stablyai/playwright-test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type {
  WindowBootstrapSnapshot,
  WindowSlotKey
} from '../../../../src/shared/multi-window/window-descriptor-types'
import { getE2ECompletedOnboardingProfile } from './e2e-completed-onboarding-profile'
import {
  assertElectronResolvedIsolatedHome,
  createElectronHomeIsolation
} from './electron-home-isolation'
import { getOrcaElectronLaunchArgs } from './electron-launch-args'
import { retryTransientMainEvaluate } from './electron-main-evaluate-retry'
import { closeElectronAppForE2E } from './electron-process-shutdown'
import { startHiddenRendererFrameCapture } from './hidden-renderer-frame-capture'
import { forwardElectronProcessLogs, test as orcaAppTest } from './orca-app'
import { seedE2ETestPlugin, type SeededE2ETestPlugin } from './seed-e2e-test-plugin'

const TRUST_REJECTION_RE =
  /\b(PRIMARY_OWNER_REQUIRED|AUXILIARY_SLOT_OWNERSHIP_REQUIRED|MAIN_FRAME_REQUIRED)\b/

export type MultiWindowErrorTrap = {
  readonly violations: readonly string[]
  assertClean: () => void
  dispose: () => void
}

const activeFrameCapturesByApp = new WeakMap<ElectronApplication, Set<() => Promise<void>>>()
const frameCaptureByPage = new WeakMap<Page, Promise<() => Promise<void>>>()

export function installMultiWindowErrorTrap(app: ElectronApplication): MultiWindowErrorTrap {
  const violations: string[] = []
  const attachedPages = new WeakSet<Page>()
  let pendingStderrLine = ''

  const inspectStderrLine = (line: string): void => {
    const match = TRUST_REJECTION_RE.exec(line)
    if (match) {
      violations.push(`[stderr:${match[1]}] ${line.trim()}`)
    }
  }
  const onStderrData = (chunk: Buffer): void => {
    pendingStderrLine += chunk.toString('utf8')
    const lines = pendingStderrLine.split(/\r?\n/)
    pendingStderrLine = lines.pop() ?? ''
    lines.forEach(inspectStderrLine)
  }
  const attachPage = (page: Page): void => {
    if (attachedPages.has(page)) {
      return
    }
    attachedPages.add(page)
    page.on('pageerror', (error: Error) => {
      violations.push(`[pageerror:${page.url() || 'about:blank'}] ${error.stack ?? error.message}`)
    })
  }

  const stderr = app.process().stderr
  stderr?.on('data', onStderrData)
  app.windows().forEach(attachPage)
  app.on('window', attachPage)

  return {
    violations,
    assertClean: () => {
      if (pendingStderrLine.length > 0 && TRUST_REJECTION_RE.test(pendingStderrLine)) {
        inspectStderrLine(pendingStderrLine)
        pendingStderrLine = ''
      }
      if (violations.length > 0) {
        throw new Error(`Multi-window trust or pageerror violation(s):\n${violations.join('\n')}`)
      }
    },
    dispose: () => {
      stderr?.off('data', onStderrData)
      app.off('window', attachPage)
    }
  }
}

export async function ensureHiddenFrameCaptureForWindow(
  app: ElectronApplication,
  page: Page
): Promise<void> {
  if (page.isClosed()) {
    return
  }
  let existing = frameCaptureByPage.get(page)
  if (!existing) {
    existing = startHiddenRendererFrameCapture(page).then((stop) => {
      const stops = activeFrameCapturesByApp.get(app) ?? new Set<() => Promise<void>>()
      activeFrameCapturesByApp.set(app, stops)
      stops.add(stop)
      page.once('close', () => stops.delete(stop))
      return stop
    })
    frameCaptureByPage.set(page, existing)
  }
  await existing
}

export async function stopHiddenFrameCapturesForApp(app: ElectronApplication): Promise<void> {
  const stops = activeFrameCapturesByApp.get(app)
  if (stops && stops.size > 0) {
    activeFrameCapturesByApp.delete(app)
    await Promise.allSettled(Array.from(stops, (stop) => stop()))
  }
}

export async function readWindowBootstrap(page: Page): Promise<WindowBootstrapSnapshot | null> {
  if (page.isClosed()) {
    return null
  }
  try {
    return await page.evaluate(() => window.api?.windows?.bootstrap ?? null)
  } catch {
    return null
  }
}

async function pollForWindowByBootstrap(
  app: ElectronApplication,
  predicate: (bootstrap: WindowBootstrapSnapshot) => boolean,
  timeout: number,
  message: string,
  trap?: MultiWindowErrorTrap
): Promise<Page> {
  let matched: Page | null = null
  await playwrightExpect
    .poll(
      async () => {
        trap?.assertClean()
        for (const candidate of app.windows()) {
          const bootstrap = await readWindowBootstrap(candidate)
          if (bootstrap && predicate(bootstrap)) {
            matched = candidate
            return true
          }
        }
        return false
      },
      { timeout, message }
    )
    .toBe(true)
  if (!matched) {
    throw new Error(message)
  }
  return matched
}

export async function getPrimaryPage(
  app: ElectronApplication,
  options: { timeoutMs?: number; trap?: MultiWindowErrorTrap } = {}
): Promise<Page> {
  const timeout = options.timeoutMs ?? 120_000
  await app.firstWindow({ timeout })
  const primaryPage = await pollForWindowByBootstrap(
    app,
    (b) => b.role === 'primary',
    timeout,
    'Timed out locating primary Orca BrowserWindow page',
    options.trap
  )
  await primaryPage.waitForLoadState('domcontentloaded')
  await primaryPage.waitForFunction(() => Boolean(window.__store), null, { timeout: 30_000 })
  await ensureHiddenFrameCaptureForWindow(app, primaryPage)
  options.trap?.assertClean()
  return primaryPage
}

export async function waitForAuxiliaryPage(
  app: ElectronApplication,
  options: { slot: WindowSlotKey; timeoutMs?: number; trap?: MultiWindowErrorTrap }
): Promise<Page> {
  const auxPage = await pollForWindowByBootstrap(
    app,
    (b) => b.role === 'auxiliary-workbench' && b.slotKey === options.slot,
    options.timeoutMs ?? 45_000,
    `Timed out waiting for auxiliary window on slot "${options.slot}"`,
    options.trap
  )
  await auxPage.waitForLoadState('domcontentloaded')
  await auxPage.waitForFunction(
    () =>
      Boolean(
        window.__store?.getState().persistedUIReady &&
        window.__store.getState().workspaceSessionReady
      ),
    null,
    { timeout: 30_000 }
  )
  await ensureHiddenFrameCaptureForWindow(app, auxPage)
  options.trap?.assertClean()
  return auxPage
}

function shouldLaunchHeadful(testInfo: TestInfo): boolean {
  return (
    process.env.ORCA_E2E_FORCE_HEADFUL === '1' || testInfo.project.metadata.orcaHeadful === true
  )
}

type MultiWindowFixtures = {
  seedTestPlugin: boolean
  multiWindowUserDataDir: string
  seededTestPlugin: SeededE2ETestPlugin | null
  multiWindowTrap: MultiWindowErrorTrap
  primaryPage: Page
}

const trapsByApp = new WeakMap<ElectronApplication, MultiWindowErrorTrap>()

export const test = orcaAppTest.extend<MultiWindowFixtures>({
  seedTestPlugin: [false, { option: true }],

  // oxlint-disable-next-line no-empty-pattern -- Playwright fixture callbacks require object destructuring.
  multiWindowUserDataDir: async ({}, provideFixture) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'orca-e2e-multiwin-'))
    try {
      await provideFixture(dir)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
    }
  },

  seededTestPlugin: async (
    { dismissOnboarding, multiWindowUserDataDir, seedTestPlugin },
    provideFixture
  ) => {
    if (dismissOnboarding) {
      writeFileSync(
        path.join(multiWindowUserDataDir, 'orca-data.json'),
        `${JSON.stringify(getE2ECompletedOnboardingProfile(), null, 2)}\n`
      )
    }
    await provideFixture(seedTestPlugin ? await seedE2ETestPlugin(multiWindowUserDataDir) : null)
  },

  electronApp: async (
    {
      launchEnv,
      multiWindowUserDataDir,
      orcaAppExtraArgs,
      orcaAppExtraEnv,
      registerPostElectronShutdownCleanup,
      seededTestPlugin
    },
    provideFixture,
    testInfo
  ) => {
    void registerPostElectronShutdownCleanup
    void seededTestPlugin
    const mainPath = path.join(process.cwd(), 'out', 'main', 'index.js')
    const headful = shouldLaunchHeadful(testInfo)
    const { ELECTRON_RUN_AS_NODE: _unused, ...cleanEnv } = process.env
    void _unused
    const homeIsolation = createElectronHomeIsolation({
      inheritedEnv: cleanEnv,
      launchEnv,
      extraEnv: orcaAppExtraEnv,
      userDataDir: multiWindowUserDataDir
    })
    const recordVideoDir = process.env.ORCA_E2E_RECORD_VIDEO === '1' ? testInfo.outputDir : null
    if (recordVideoDir) {
      mkdirSync(recordVideoDir, { recursive: true })
    }
    const app = await electron.launch({
      args: [...orcaAppExtraArgs, ...getOrcaElectronLaunchArgs(mainPath, headful)],
      ...(recordVideoDir ? { recordVideo: { dir: recordVideoDir } } : {}),
      env: {
        ...homeIsolation.env,
        NODE_ENV: 'development',
        ...(headful ? { ORCA_E2E_HEADFUL: '1' } : { ORCA_E2E_HEADLESS: '1' })
      }
    })
    const trap = installMultiWindowErrorTrap(app)
    trapsByApp.set(app, trap)
    forwardElectronProcessLogs(app, testInfo)
    let testError: unknown = null
    try {
      const resolvedHome = await retryTransientMainEvaluate(() =>
        app.evaluate(({ app: electronMain }) => electronMain.getPath('home'))
      )
      assertElectronResolvedIsolatedHome(resolvedHome, homeIsolation)
      await provideFixture(app)
    } catch (error) {
      testError = error
      throw error
    } finally {
      await stopHiddenFrameCapturesForApp(app)
      await closeElectronAppForE2E(app, { cleanupDaemonsForUserDataDir: multiWindowUserDataDir })
      trap.dispose()
      if (!testError) {
        trap.assertClean()
      }
    }
  },

  multiWindowTrap: async ({ electronApp }, provideFixture) => {
    const trap = trapsByApp.get(electronApp)
    if (!trap) {
      throw new Error('MultiWindowErrorTrap was not registered on electronApp')
    }
    await provideFixture(trap)
  },

  primaryPage: async ({ electronApp, multiWindowTrap, orcaPage }, provideFixture) => {
    void orcaPage
    await provideFixture(await getPrimaryPage(electronApp, { trap: multiWindowTrap }))
  }
})
