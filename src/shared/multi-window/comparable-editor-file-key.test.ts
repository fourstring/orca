import { expect, it } from 'vitest'
import { buildComparableEditorFileKey } from './comparable-editor-file-key'

it('normalizes win32 slashes, trailing separators, and casing into an identical key', () => {
  const fromBackslashes = buildComparableEditorFileKey({
    filePath: 'C:\\Repo\\Src\\A.ts',
    platform: 'win32'
  })
  const fromForwardSlashes = buildComparableEditorFileKey({
    filePath: 'c:/repo/src/a.ts',
    platform: 'win32'
  })

  expect(fromBackslashes).toBe('local::c:/repo/src/a.ts')
  expect(fromForwardSlashes).toBe('local::c:/repo/src/a.ts')
  expect(
    buildComparableEditorFileKey({
      filePath: 'C:\\\\Repo\\\\Src\\\\',
      platform: 'win32'
    })
  ).toBe('local::c:/repo/src')
  expect(
    buildComparableEditorFileKey({
      filePath: 'C:\\',
      platform: 'win32'
    })
  ).toBe('local::c:/')
  expect(
    buildComparableEditorFileKey({
      filePath: '\\\\Server\\Share\\\\Dir\\',
      platform: 'win32'
    })
  ).toBe('local:://server/share/dir')
})

it('preserves case on linux POSIX paths while collapsing slashes and stripping trailing slash', () => {
  const upper = buildComparableEditorFileKey({
    filePath: '/repo/Src/A.ts',
    platform: 'linux'
  })
  const lower = buildComparableEditorFileKey({
    filePath: '/repo/src/a.ts',
    platform: 'linux'
  })

  expect(upper).toBe('local::/repo/Src/A.ts')
  expect(lower).toBe('local::/repo/src/a.ts')
  expect(upper).not.toBe(lower)
  expect(
    buildComparableEditorFileKey({
      filePath: '///repo//Src///',
      platform: 'linux'
    })
  ).toBe('local::/repo/Src')
  expect(
    buildComparableEditorFileKey({
      filePath: '/',
      platform: 'linux'
    })
  ).toBe('local::/')
})

it('isolates keys by hostId and environmentId scope prefixes', () => {
  const byHost = buildComparableEditorFileKey({
    hostId: 'ssh:box1',
    filePath: '/srv/Repo/App.ts',
    platform: 'linux'
  })
  const byEnvironment = buildComparableEditorFileKey({
    environmentId: 'env_1',
    filePath: '/srv/Repo/App.ts',
    platform: 'linux'
  })
  const bothScopes = buildComparableEditorFileKey({
    environmentId: 'env_1',
    hostId: 'ssh:box1',
    filePath: '/srv/Repo/App.ts',
    platform: 'linux'
  })

  expect(byHost).toBe('ssh:box1::/srv/Repo/App.ts')
  expect(byEnvironment).toBe('env_1::/srv/Repo/App.ts')
  expect(bothScopes).toBe('env_1::/srv/Repo/App.ts')
  expect(byHost).not.toBe(byEnvironment)
})
