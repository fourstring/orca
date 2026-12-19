import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { LspServerPushEvent } from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { LspDescriptorRegistry } from '../descriptor-registry/lsp-descriptor-registry'
import { JsonRpcRemoteError } from '../jsonrpc-framing/jsonrpc-channel-protocol'
import { isPlainObjectRecord } from '../process-launch/lsp-file-uri-codec'
import { LspHostProcessSpawner } from '../process-launch/lsp-host-process-spawner'
import { LspSessionSupervisor } from './lsp-session-supervisor'
import { createInMemoryLspHarness, TS_DESCRIPTOR } from './lsp-session-test-harness'

describe('LspSessionSupervisor protocol bridging & workspace discovery', () => {
  it('bridges server->client requests (refresh, showDocument, -32601), WSL URIs, watched-file globs, and external allowances', async () => {
    let fakeNow = 50_000
    const harness = createInMemoryLspHarness({ useWslTranslatorForDistro: 'Ubuntu' })
    harness.setRequestHandler((_instance, method) => {
      if (method === 'textDocument/definition') {
        return [
          {
            uri: 'file:///home/user/proj/src/internal.ts',
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }
          },
          {
            uri: 'file:///usr/include/external.d.ts',
            range: { start: { line: 2, character: 0 }, end: { line: 2, character: 8 } }
          }
        ]
      }
      return null
    })

    const events: LspServerPushEvent[] = []
    const watchedEvents: { globs: readonly string[] }[] = []
    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: { exists: async () => false, readDirNames: async () => [] },
      externalDefinitionAllowanceTtlMs: 10_000,
      now: () => fakeNow
    })

    // Throwing subscriber must be isolated so subsequent subscribers still receive every push event.
    supervisor.subscribeEvents(() => {
      throw new Error('faulty subscriber')
    })
    supervisor.subscribeEvents((event) => events.push(event))
    supervisor.onWatchedFilesRegistrationChanged((ev) => watchedEvents.push({ globs: ev.globs }))

    const wslRoot = '\\\\wsl.localhost\\Ubuntu\\home\\user\\proj'
    await supervisor.syncDocument({
      executionHostId: 'local',
      worktree: wslRoot,
      filePath: `${wslRoot}\\src\\.__orca_lsp_rev_1122__.ts`,
      documentUri: 'file://wsl.localhost/Ubuntu/home/user/proj/src/.__orca_lsp_rev_1122__.ts',
      languageId: 'typescript',
      syncKind: 'open',
      version: 1,
      text: 'import {} from "./internal";',
      isShadowDocument: true
    })

    const server = harness.instances[0]
    const initReq = server.receivedRequests.find((r) => r.method === 'initialize')
    const initParams = isPlainObjectRecord(initReq?.params) ? initReq.params : null
    expect(initParams?.rootUri).toBe('file:///home/user/proj')
    expect(initParams?.processId).toBeNull()

    // Progress lifecycle transitions ready -> indexing -> ready.
    await server.serverChannel.sendRequest('window/workDoneProgress/create', { token: 'idx-1' })
    server.serverChannel.sendNotification('$/progress', {
      token: 'idx-1',
      value: { kind: 'begin', title: 'Indexing project', percentage: 25 }
    })
    expect((await supervisor.statusList({ executionHostId: 'local' })).sessions[0].state).toBe(
      'indexing'
    )
    server.serverChannel.sendNotification('$/progress', {
      token: 'idx-1',
      value: { kind: 'end', message: 'Done' }
    })
    expect((await supervisor.statusList({ executionHostId: 'local' })).sessions[0].state).toBe(
      'ready'
    )

    // Dynamic watched-files capability registration + glob-filtered delivery.
    await server.serverChannel.sendRequest('client/registerCapability', {
      registrations: [
        {
          id: 'watch-1',
          method: 'workspace/didChangeWatchedFiles',
          registerOptions: { watchers: [{ globPattern: '**/*.ts' }] }
        }
      ]
    })
    expect(watchedEvents).toEqual([{ globs: ['**/*.ts'] }])

    const deliveredCount = await supervisor.notifyWatchedFilesChanged({
      executionHostId: 'local',
      changes: [
        { filePath: `${wslRoot}\\README.md`, type: 2 },
        { filePath: `\\\\wsl$\\Ubuntu\\home\\user\\proj\\src\\changed.ts`, type: 2 }
      ]
    })
    expect(deliveredCount).toBe(1)
    const watchedNotif = server.receivedNotifications.find(
      (n) => n.method === 'workspace/didChangeWatchedFiles'
    )
    expect(watchedNotif?.params).toEqual({
      changes: [{ uri: 'file:///home/user/proj/src/changed.ts', type: 2 }]
    })

    // Server -> client refresh, showDocument, configuration, and -32601 for unknown method.
    await server.serverChannel.sendRequest('workspace/semanticTokens/refresh', null)
    expect(events.find((e) => e.type === 'refresh')).toMatchObject({
      type: 'refresh',
      serverId: 'vtsls',
      target: 'semanticTokens'
    })

    const showDocResp = await server.serverChannel.sendRequest('window/showDocument', {
      uri: 'file:///home/user/proj/src/internal.ts'
    })
    expect(showDocResp).toEqual({ success: false })

    await expect(server.serverChannel.sendRequest('orca/unknownServerCall', {})).rejects.toSatisfy(
      (err: unknown) => err instanceof JsonRpcRemoteError && err.code === -32601
    )

    const configResp = await server.serverChannel.sendRequest('workspace/configuration', {
      items: [{ section: 'typescript.inlayHints' }, { section: 'unknown.section' }]
    })
    expect(configResp).toEqual([{ parameterNames: { enabled: 'all' } }, null])

    // Diagnostics translation + shadow flag preservation.
    server.serverChannel.sendNotification('textDocument/publishDiagnostics', {
      uri: 'file:///home/user/proj/src/.__orca_lsp_rev_1122__.ts',
      version: 1,
      diagnostics: [
        {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
          severity: 1,
          message: 'Unused import'
        }
      ]
    })
    expect(events.find((e) => e.type === 'diagnostics')).toMatchObject({
      type: 'diagnostics',
      filePath: '\\\\wsl.localhost\\Ubuntu\\home\\user\\proj\\src\\.__orca_lsp_rev_1122__.ts',
      isShadowDocument: true
    })

    // External definition allowance minted ONLY outside workspace root and scoped to host + TTL.
    const defResult = await supervisor.request({
      executionHostId: 'local',
      worktree: wslRoot,
      filePath: `${wslRoot}\\src\\a.ts`,
      languageId: 'typescript',
      method: 'textDocument/definition',
      lspParams: {
        textDocument: { uri: 'file://wsl.localhost/Ubuntu/home/user/proj/src/a.ts' },
        position: { line: 0, character: 0 }
      }
    })
    const allowances = defResult.responses[0].externalDefinitions ?? []
    expect(allowances).toHaveLength(1)
    expect(allowances[0].filePath).toBe('\\\\wsl.localhost\\Ubuntu\\usr\\include\\external.d.ts')
    expect(
      supervisor.verifyExternalDefinitionAllowance({
        token: allowances[0].token,
        executionHostId: 'local',
        filePath: allowances[0].filePath
      })
    ).toBe(true)
    fakeNow += 15_000
    expect(
      supervisor.verifyExternalDefinitionAllowance({
        token: allowances[0].token,
        executionHostId: 'local',
        filePath: allowances[0].filePath
      })
    ).toBe(false)

    // Normal window/showMessage errors keep the session healthy, while fatal crash notices clear stuck progress and mark error.
    server.serverChannel.sendNotification('window/showMessage', {
      type: 1,
      message: 'Find file references failed.'
    })
    expect((await supervisor.statusList({ executionHostId: 'local' })).sessions[0].state).toBe(
      'ready'
    )

    await server.serverChannel.sendRequest('window/workDoneProgress/create', { token: 'idx-crash' })
    server.serverChannel.sendNotification('$/progress', {
      token: 'idx-crash',
      value: { kind: 'begin', title: 'Initializing', message: "Initializing 'tsconfig.node.json'" }
    })
    await server.serverChannel.sendRequest('window/showMessageRequest', {
      type: 1,
      message:
        'The JS/TS language service immediately crashed 5 times. The service will not be restarted.'
    })
    const crashedSnap = (await supervisor.statusList({ executionHostId: 'local' })).sessions[0]
    expect(crashedSnap.state).toBe('error')
    expect(crashedSnap.progress).toBeNull()
    expect(crashedSnap.errorMessage).toContain('crashed 5 times')

    await supervisor.dispose()
  })

  it('bounds Folder Workspace / unscoped ancestor walks, preserves workspace custom candidate source, and gates stopped WSL distros', async () => {
    const registry = new LspDescriptorRegistry([TS_DESCRIPTOR])
    const existingPaths = new Set(['/folder-ws/packages/app/tsconfig.json'])
    const resolvedRoot = await registry.resolveProjectRoot({
      filePath: '/folder-ws/packages/app/src/view.tsx',
      workspaceRoot: '/folder-ws',
      descriptor: TS_DESCRIPTOR,
      probeFs: { exists: async (p) => existingPaths.has(p), readDirNames: async () => [] }
    })
    expect(resolvedRoot).toBe('/folder-ws/packages/app')

    // Unscoped walk stops before $HOME even if $HOME contains a stray package.json!
    const homeDir = os.homedir()
    const homePkg = path.join(homeDir, 'package.json')
    const strayFile = path.join(homeDir, 'scratch-dir', 'script.ts')
    const unscopedRoot = await registry.resolveProjectRoot({
      filePath: strayFile,
      workspaceRoot: null,
      descriptor: TS_DESCRIPTOR,
      probeFs: { exists: async (p) => p === homePkg, readDirNames: async () => [] }
    })
    expect(unscopedRoot).toBe(path.join(homeDir, 'scratch-dir'))

    // Repo-scoped custom server config marks candidate source='workspace' and requiresWorkspaceTrust=true.
    registry.setWorkspaceCustomServerConfigs('/repo-a', [
      { id: 'repo-lsp', languageIds: ['typescript'], command: './node_modules/.bin/custom-lsp' }
    ])
    const repoScoped = registry.getDescriptor('repo-lsp', '/repo-a')
    expect(repoScoped?.commandCandidates[0]).toMatchObject({
      source: 'workspace',
      requiresWorkspaceTrust: true
    })
    expect(registry.getDescriptor('repo-lsp', '/other-repo')).toBeUndefined()

    // Stopped WSL distro is refused before any runProcess/spawnProcess call!
    let spawned = false
    const stoppedSpawner = new LspHostProcessSpawner({
      hostPlatform: 'win32',
      assertWslDistroRunning: async () => {
        throw new Error('WSL distro "Ubuntu" is stopped')
      },
      runProcessImpl: async () => {
        spawned = true
        return { code: 0, signal: null, stdout: '', stderr: '', timedOut: false }
      },
      spawnProcessImpl: () => {
        spawned = true
        throw new Error('should not spawn')
      }
    })
    await expect(
      stoppedSpawner.spawnServerProcess({
        executionHostId: 'local',
        projectRoot: '\\\\wsl.localhost\\Ubuntu\\home\\user\\proj',
        descriptor: TS_DESCRIPTOR,
        trustedWorkspace: true
      })
    ).rejects.toThrow('WSL distro "Ubuntu" is stopped')
    expect(spawned).toBe(false)
  })
})
