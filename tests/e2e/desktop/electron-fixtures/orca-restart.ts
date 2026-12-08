// Retain one isolated user-data directory across launches; the ordinary per-test fixture deletes it on close.

import {
  _electron as electron,
  expect,
  type ElectronApplication,
  type Page,
  type TestInfo
} from '@stablyai/playwright-test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { runProcess } from '@orca/process-host'
import type { ProcessResult } from '@orca/process-host/process-spec'
import type { WindowSlotKey } from '../../../../src/shared/multi-window/window-descriptor-types'
import '../../browser/guest-lifecycle/browser-sidecar-launch'
import { getE2ECompletedOnboardingProfile } from './e2e-completed-onboarding-profile'
import {
  assertElectronResolvedIsolatedHome,
  createElectronHomeIsolation,
  type ElectronHomeIsolation
} from './electron-home-isolation'
import { getOrcaElectronLaunchArgs } from './electron-launch-args'
import { retryTransientMainEvaluate } from './electron-main-evaluate-retry'
import { cleanupE2EDaemons, closeElectronAppForE2E } from './electron-process-shutdown'
import {
  getPrimaryPage,
  installMultiWindowErrorTrap,
  stopHiddenFrameCapturesForApp,
  waitForAuxiliaryPage,
  type MultiWindowErrorTrap
} from './orca-multi-window'
import type { LaunchOptions } from './orca-restart-launch-options'

const MULTI_WINDOW_GRACEFUL_CLOSE_BUDGET_MS = 10_000

type LaunchedOrca = { app: ElectronApplication; page: Page }

type RestartSession = {
  userDataDir: string
  seedCodexResumeRollout: (sessionId: string, cwd: string) => string
  launch: (options?: LaunchOptions) => Promise<LaunchedOrca>
  launchUntilExit: (executablePath: string) => Promise<ProcessResult>
  getPrimaryPage: (app: ElectronApplication, timeoutMs?: number) => Promise<Page>
  waitForAuxiliaryPage: (
    app: ElectronApplication,
    options: { slot: WindowSlotKey; timeoutMs?: number }
  ) => Promise<Page>
  assertClean: (app: ElectronApplication) => void
  /** Gracefully close a launch, letting beforeunload flush session state. */
  close: (app: ElectronApplication) => Promise<void>
  /** Close the final launch and remove the shared userDataDir after the test is done. */
  dispose: (app?: ElectronApplication) => Promise<void>
}

async function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timeout = setTimeout<[]>(resolve, ms)
    timeout.unref?.()
  })
}

async function reserveRestartRuntimeWsPort(): Promise<number> {
  const server = createServer()
  return new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close()
        reject(new Error('Restart fixture could not reserve a runtime WebSocket port'))
        return
      }
      server.close((error) => (error ? reject(error) : resolve(address.port)))
    })
  })
}

async function removeProfileDir(userDataDir: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      rmSync(userDataDir, { recursive: true, force: true })
      return
    } catch (error) {
      if (attempt === 4) {
        throw error
      }
      // Windows taskkill may precede profile-handle release; retry deletion.
      await delay(250)
    }
  }
}

function shouldLaunchHeadful(testInfo: TestInfo): boolean {
  return testInfo.project.metadata.orcaHeadful === true
}

function createRestartLaunchIsolation(
  userDataDir: string,
  headful: boolean,
  extraEnv: NodeJS.ProcessEnv
): ElectronHomeIsolation {
  const { ELECTRON_RUN_AS_NODE: _unused, ...cleanEnv } = process.env
  void _unused
  return createElectronHomeIsolation({
    inheritedEnv: cleanEnv,
    launchEnv: {
      NODE_ENV: 'development',
      ...extraEnv,
      ...(headful ? { ORCA_E2E_HEADFUL: '1' } : { ORCA_E2E_HEADLESS: '1' })
    },
    extraEnv: {},
    userDataDir
  })
}

// Keep launch policy aligned with the ordinary app fixture to avoid false persistence differences.
export function createRestartSession(
  testInfo: TestInfo,
  extraEnv: NodeJS.ProcessEnv = {},
  sessionOptions: { strictMultiWindow?: boolean } = {}
): RestartSession {
  const mainPath = path.join(process.cwd(), 'out', 'main', 'index.js')
  const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'orca-e2e-restart-'))
  const headful = shouldLaunchHeadful(testInfo)
  const homeIsolation = createRestartLaunchIsolation(userDataDir, headful, extraEnv)
  const trapsByApp = new WeakMap<ElectronApplication, MultiWindowErrorTrap>()
  let runtimeWsPort: number | null = null

  // Seed completed onboarding on both launches so first-run overlays cannot obscure persistence failures.
  writeFileSync(
    path.join(userDataDir, 'orca-data.json'),
    `${JSON.stringify(getE2ECompletedOnboardingProfile(), null, 2)}\n`
  )

  const seedCodexResumeRollout = (sessionId: string, cwd: string): string => {
    const sessionsDir = path.join(
      homeIsolation.isolatedHome,
      '.codex',
      'sessions',
      '2026',
      '07',
      '28'
    )
    mkdirSync(sessionsDir, { recursive: true })
    const transcriptPath = path.join(sessionsDir, `rollout-2026-07-28T00-00-00-${sessionId}.jsonl`)
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({ timestamp: '2026-07-28T00:00:00.000Z', type: 'session_meta', payload: { id: sessionId, cwd } })}\n`
    )
    return transcriptPath
  }

  const launch = async (options?: LaunchOptions): Promise<LaunchedOrca> => {
    runtimeWsPort ??= await reserveRestartRuntimeWsPort()
    const app = await electron.launch({
      args: [...getOrcaElectronLaunchArgs(mainPath, headful), ...(options?.extraArgs ?? [])],
      env: {
        ...homeIsolation.env,
        ...options?.extraEnv,
        ORCA_E2E_RUNTIME_WS_PORT: String(runtimeWsPort)
      }
    })
    const trap = sessionOptions.strictMultiWindow ? installMultiWindowErrorTrap(app) : undefined
    if (trap) {
      trapsByApp.set(app, trap)
    }
    // Attach before firstWindow or daemon-guard/plugin startup logs may already be gone.
    if (options?.onStderr) {
      const onStderr = options.onStderr
      app.process().stderr?.on('data', (chunk: Buffer) => onStderr(chunk.toString()))
    }
    try {
      const resolvedHome = await retryTransientMainEvaluate(() =>
        app.evaluate(({ app }) => {
          // This fixture owns every launch; native relaunch leaves an unattached Playwright child.
          app.relaunch = () => {}
          return app.getPath('home')
        })
      )
      assertElectronResolvedIsolatedHome(resolvedHome, homeIsolation)
      await options?.beforeFirstWindow?.(app)
      if (sessionOptions.strictMultiWindow) {
        return { app, page: await getPrimaryPage(app, { trap }) }
      }
      const page = await app.firstWindow({ timeout: 120_000 })
      await page.waitForLoadState('domcontentloaded')
      await page.waitForFunction(() => Boolean(window.__store), null, { timeout: 30_000 })
      return { app, page }
    } catch (error) {
      await stopHiddenFrameCapturesForApp(app)
      trap?.dispose()
      await closeElectronAppForE2E(app)
      throw error
    }
  }

  const close = async (app: ElectronApplication): Promise<void> => {
    const trap = trapsByApp.get(app)
    const proc = app.process()
    const closeStartedAt = performance.now()
    let gracefulExitMs: number | null =
      proc.exitCode !== null || proc.signalCode !== null ? 0 : null
    const onProcExit = (): void => {
      gracefulExitMs ??= performance.now() - closeStartedAt
    }
    proc.once('exit', onProcExit)
    await stopHiddenFrameCapturesForApp(app)
    try {
      await closeElectronAppForE2E(app)
    } finally {
      proc.off('exit', onProcExit)
      trap?.dispose()
    }
    trap?.assertClean()
    if (sessionOptions.strictMultiWindow) {
      expect(
        gracefulExitMs ?? MULTI_WINDOW_GRACEFUL_CLOSE_BUDGET_MS,
        `Multi-window graceful close exceeded ${MULTI_WINDOW_GRACEFUL_CLOSE_BUDGET_MS}ms budget`
      ).toBeLessThan(MULTI_WINDOW_GRACEFUL_CLOSE_BUDGET_MS)
      expect(proc.exitCode).toBe(0)
    }
  }

  // Startup refusals exit before a renderer exists; capture their output from process creation.
  const launchUntilExit = async (executablePath: string): Promise<ProcessResult> => {
    runtimeWsPort ??= await reserveRestartRuntimeWsPort()
    return runProcess({
      program: executablePath,
      args: getOrcaElectronLaunchArgs(mainPath, false),
      env: {
        ...homeIsolation.env,
        ORCA_BACKGROUND_LAUNCH: '1',
        ORCA_E2E_HEADLESS: '1',
        ORCA_E2E_RUNTIME_WS_PORT: String(runtimeWsPort)
      },
      timeoutMs: 30_000,
      detached: process.platform !== 'win32',
      terminationBarrier: true
    })
  }

  const dispose = async (app?: ElectronApplication): Promise<void> => {
    const trap = app ? trapsByApp.get(app) : undefined
    if (app) {
      await stopHiddenFrameCapturesForApp(app)
    }
    try {
      await (app
        ? closeElectronAppForE2E(app, { cleanupDaemonsForUserDataDir: userDataDir })
        : cleanupE2EDaemons(userDataDir))
    } finally {
      trap?.dispose()
    }
    if (process.env.ORCA_E2E_PRESERVE_RESTART_PROFILE === '1') {
      console.log(`[e2e] Preserved restart profile at ${userDataDir}`)
      trap?.assertClean()
      return
    }
    if (existsSync(userDataDir)) {
      await removeProfileDir(userDataDir)
    }
    trap?.assertClean()
  }

  return {
    userDataDir,
    seedCodexResumeRollout,
    launch,
    launchUntilExit,
    getPrimaryPage: (app, timeoutMs) =>
      getPrimaryPage(app, { timeoutMs, trap: trapsByApp.get(app) }),
    waitForAuxiliaryPage: (app, options) =>
      waitForAuxiliaryPage(app, { ...options, trap: trapsByApp.get(app) }),
    assertClean: (app) => trapsByApp.get(app)?.assertClean(),
    close,
    dispose
  }
}

export function createMultiWindowRestartSession(
  testInfo: TestInfo,
  extraEnv: NodeJS.ProcessEnv = {}
): RestartSession {
  return createRestartSession(testInfo, extraEnv, { strictMultiWindow: true })
}

export { attachRepoAndOpenTerminal, readRestartRendererState } from './orca-restart-repo-attachment'
