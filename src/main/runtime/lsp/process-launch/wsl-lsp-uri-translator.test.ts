import { describe, expect, it } from 'vitest'
import {
  createWslLspUriTranslator,
  fileUriToHostPath,
  hostPathToFileUri,
  isShadowDocumentUriOrPath,
  parseWslExecutionHostDistro,
  parseWslUncLocation,
  resolveWslLspBoundary
} from './wsl-lsp-uri-translator'

describe('wsl-lsp-uri-translator', () => {
  it('detects and parses wsl.localhost and wsl$ UNC paths in both slash forms and execution hosts', () => {
    expect(parseWslUncLocation('\\\\wsl.localhost\\Ubuntu-22.04\\home\\dev\\repo\\a.ts')).toEqual({
      distro: 'Ubuntu-22.04',
      linuxPath: '/home/dev/repo/a.ts',
      authority: 'wsl.localhost'
    })
    expect(parseWslUncLocation('//wsl.localhost/Ubuntu/home/dev')).toEqual({
      distro: 'Ubuntu',
      linuxPath: '/home/dev',
      authority: 'wsl.localhost'
    })
    expect(parseWslUncLocation('\\\\wsl$\\Debian\\var\\project\\main.rs')).toEqual({
      distro: 'Debian',
      linuxPath: '/var/project/main.rs',
      authority: 'wsl$'
    })
    expect(parseWslUncLocation('//WSL$/Arch/home/user/.__orca_lsp_rev_9ab3__.cpp')).toEqual({
      distro: 'Arch',
      linuxPath: '/home/user/.__orca_lsp_rev_9ab3__.cpp',
      authority: 'wsl$'
    })
    expect(parseWslUncLocation('C:\\Users\\dev\\repo')).toBeNull()
    expect(parseWslUncLocation('/home/dev/repo')).toBeNull()

    expect(parseWslExecutionHostDistro('wsl:Ubuntu-22.04')).toBe('Ubuntu-22.04')
    expect(parseWslExecutionHostDistro('wsl%3ADebian')).toBe('Debian')
    expect(parseWslExecutionHostDistro('runtime:wsl:Ubuntu')).toBe('Ubuntu')
    expect(parseWslExecutionHostDistro('runtime:wsl%3AUbuntu-24.04')).toBe('Ubuntu-24.04')
    expect(parseWslExecutionHostDistro('local')).toBeNull()
    expect(parseWslExecutionHostDistro('ssh:prod-box')).toBeNull()
  })

  it('round-trips Windows drive letters, percent-encoding, spaces, POSIX paths, UNC spellings, and shadow sibling URIs losslessly', () => {
    const windowsCases = [
      {
        input: 'C:\\Users\\alice\\My Project\\src\\index.ts',
        expectedUri: 'file:///c:/Users/alice/My%20Project/src/index.ts',
        canonicalPath: 'C:\\Users\\alice\\My Project\\src\\index.ts'
      },
      {
        input: 'd:/work/100% [draft] #1/café?.ts',
        expectedUri: 'file:///d:/work/100%25%20%5Bdraft%5D%20%231/caf%C3%A9%3F.ts',
        canonicalPath: 'D:\\work\\100% [draft] #1\\café?.ts'
      },
      {
        input: 'C:\\repo\\src\\.__orca_lsp_rev_deadbeef01__.tsx',
        expectedUri: 'file:///c:/repo/src/.__orca_lsp_rev_deadbeef01__.tsx',
        canonicalPath: 'C:\\repo\\src\\.__orca_lsp_rev_deadbeef01__.tsx'
      }
    ]
    for (const item of windowsCases) {
      const uri = hostPathToFileUri(item.input)
      expect(uri).toBe(item.expectedUri)
      expect(fileUriToHostPath(uri)).toBe(item.canonicalPath)
      expect(hostPathToFileUri(fileUriToHostPath(uri))).toBe(item.expectedUri)
    }

    expect(fileUriToHostPath('file:///C%3A/Users/alice/My%20Project/a.ts')).toBe(
      'C:\\Users\\alice\\My Project\\a.ts'
    )

    const posixAndUncCases = [
      '/home/alice/my project/src/lib.rs',
      '/home/alice/repo/100% #hash/.__orca_lsp_rev_42af90__.py',
      '\\\\wsl.localhost\\Ubuntu\\home\\alice\\my proj\\src\\a.ts',
      '\\\\wsl.localhost\\Ubuntu\\home\\alice\\my proj\\src\\.__orca_lsp_rev_77cc11__.ts',
      '\\\\wsl$\\Ubuntu-22.04\\home\\alice\\space dir\\.__orca_lsp_rev_88dd22__.cpp'
    ]
    for (const originalPath of posixAndUncCases) {
      const uri = hostPathToFileUri(originalPath)
      expect(fileUriToHostPath(uri)).toBe(originalPath)
    }

    expect(fileUriToHostPath('file://wsl%24/Ubuntu-22.04/home/alice/space%20dir/main.cpp')).toBe(
      '\\\\wsl$\\Ubuntu-22.04\\home\\alice\\space dir\\main.cpp'
    )

    expect(isShadowDocumentUriOrPath('file:///home/u/p/.__orca_lsp_rev_a1b2c3__.ts')).toBe(true)
    expect(isShadowDocumentUriOrPath('\\\\wsl.localhost\\Ubuntu\\p\\.__orca_lsp_rev_12__.rs')).toBe(
      true
    )
    expect(isShadowDocumentUriOrPath('/home/u/p/normal.ts')).toBe(false)
  })

  it('deep-rewrites inbound and outbound JSON-RPC URI fields across Windows <-> WSL guest boundaries without mutating document text', () => {
    const boundary = resolveWslLspBoundary({
      executionHostId: 'local',
      projectRoot: '\\\\wsl$\\Ubuntu\\home\\user\\my proj',
      hostPlatform: 'win32'
    })
    expect(boundary).not.toBeNull()
    expect(boundary?.distro).toBe('Ubuntu')
    expect(boundary?.authority).toBe('wsl$')
    expect(boundary?.linuxProjectRoot).toBe('/home/user/my proj')

    // Path A (orcad running inside Linux/WSL) needs no Windows WSL boundary bridge.
    expect(
      resolveWslLspBoundary({
        executionHostId: 'local',
        projectRoot: '/home/user/my proj',
        hostPlatform: 'linux'
      })
    ).toBeNull()

    const translator = createWslLspUriTranslator({
      distro: 'Ubuntu',
      authority: 'wsl.localhost',
      hostWorkspaceRoot: '\\\\wsl.localhost\\Ubuntu\\home\\user\\proj'
    })

    const hostOutbound = {
      rootPath: '\\\\wsl.localhost\\Ubuntu\\home\\user\\proj',
      rootUri: 'file://wsl.localhost/Ubuntu/home/user/proj',
      workspaceFolders: [{ uri: 'file://wsl.localhost/Ubuntu/home/user/proj', name: 'proj' }],
      textDocument: {
        uri: 'file://wsl.localhost/Ubuntu/home/user/proj/src/.__orca_lsp_rev_ab12__.ts',
        text: 'const literal = "file://wsl.localhost/Ubuntu/home/user/proj/untouched.ts"'
      },
      watched: {
        changes: [{ uri: 'file://wsl.localhost/Ubuntu/home/user/proj/tsconfig.json', type: 2 }]
      }
    }

    const guestOutbound = translator.rewriteHostToGuestPayload(hostOutbound)
    expect(guestOutbound).toEqual({
      rootPath: '/home/user/proj',
      rootUri: 'file:///home/user/proj',
      workspaceFolders: [{ uri: 'file:///home/user/proj', name: 'proj' }],
      textDocument: {
        uri: 'file:///home/user/proj/src/.__orca_lsp_rev_ab12__.ts',
        text: 'const literal = "file://wsl.localhost/Ubuntu/home/user/proj/untouched.ts"'
      },
      watched: {
        changes: [{ uri: 'file:///home/user/proj/tsconfig.json', type: 2 }]
      }
    })
    expect(translator.rewriteGuestToHostPayload(guestOutbound)).toEqual(hostOutbound)

    const guestInbound = {
      uri: 'file:///home/user/proj/src/a.ts',
      diagnostics: [
        {
          message: 'Type mismatch',
          codeDescription: { href: 'https://typescript.tv/errors/#TS2322' },
          relatedInformation: [
            {
              location: {
                uri: 'file:///usr/include/stdio.h',
                range: { start: { line: 1, character: 0 }, end: { line: 1, character: 5 } }
              },
              message: 'Declared here'
            }
          ]
        }
      ],
      definitions: [
        {
          targetUri: 'file:///mnt/c/Users/alice/shared/types.d.ts',
          targetRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 10 } },
          targetSelectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }
        }
      ],
      edit: {
        changes: {
          'file:///home/user/proj/src/a.ts': [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
              newText: 'let'
            }
          ]
        },
        documentChanges: [
          {
            textDocument: { uri: 'file:///home/user/proj/src/b.ts', version: 2 },
            edits: []
          },
          { kind: 'create', uri: 'file:///home/user/proj/src/new.ts' },
          {
            kind: 'rename',
            oldUri: 'file:///home/user/proj/src/old.ts',
            newUri: 'file:///home/user/proj/src/renamed.ts'
          },
          { kind: 'delete', uri: 'file:///home/user/proj/src/dead.ts' }
        ]
      }
    }

    const hostInbound = translator.rewriteGuestToHostPayload(guestInbound)
    expect(hostInbound.uri).toBe('file://wsl.localhost/Ubuntu/home/user/proj/src/a.ts')
    expect(hostInbound.diagnostics[0].codeDescription.href).toBe(
      'https://typescript.tv/errors/#TS2322'
    )
    expect(hostInbound.diagnostics[0].relatedInformation[0].location.uri).toBe(
      'file://wsl.localhost/Ubuntu/usr/include/stdio.h'
    )
    expect(hostInbound.definitions[0].targetUri).toBe('file:///c:/Users/alice/shared/types.d.ts')
    expect(Object.keys(hostInbound.edit.changes)).toEqual([
      'file://wsl.localhost/Ubuntu/home/user/proj/src/a.ts'
    ])
    expect(hostInbound.edit.documentChanges).toEqual([
      {
        textDocument: { uri: 'file://wsl.localhost/Ubuntu/home/user/proj/src/b.ts', version: 2 },
        edits: []
      },
      { kind: 'create', uri: 'file://wsl.localhost/Ubuntu/home/user/proj/src/new.ts' },
      {
        kind: 'rename',
        oldUri: 'file://wsl.localhost/Ubuntu/home/user/proj/src/old.ts',
        newUri: 'file://wsl.localhost/Ubuntu/home/user/proj/src/renamed.ts'
      },
      { kind: 'delete', uri: 'file://wsl.localhost/Ubuntu/home/user/proj/src/dead.ts' }
    ])
    expect(translator.rewriteHostToGuestPayload(hostInbound)).toEqual(guestInbound)
  })
})
