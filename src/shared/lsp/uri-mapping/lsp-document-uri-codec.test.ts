import { describe, expect, it } from 'vitest'
import {
  computeShadowRevisionHash,
  decodeManagedDiffModelUri,
  decodeShadowSiblingUri,
  encodeDiffViewerModelPathPrefix,
  encodeManagedDiffModelUri,
  encodeParsedLspDocumentUri,
  encodeShadowSiblingUri,
  filePathToLspUri,
  findOwnedDiffUriPrefix,
  isManagedDiffModelUri,
  isShadowSiblingUri,
  lspUriToFilePath,
  normalizeLspUriForMatch,
  parseLspDocumentUri
} from './lsp-document-uri-codec'

describe('lsp-document-uri-codec', () => {
  it('round-trips POSIX, Windows drive letters, percent-encoded spaces/#/?, and WSL UNC URIs', () => {
    expect(filePathToLspUri('/workspace/src/main.tsx')).toBe('file:///workspace/src/main.tsx')
    expect(lspUriToFilePath('file:///workspace/src/main.tsx')).toBe('/workspace/src/main.tsx')

    const specialPosix = '/workspace/my dir/100% #hash?query.py'
    expect(filePathToLspUri(specialPosix)).toBe(
      'file:///workspace/my%20dir/100%25%20%23hash%3Fquery.py'
    )
    expect(lspUriToFilePath('file:///workspace/my%20dir/100%25%20%23hash%3Fquery.py')).toBe(
      specialPosix
    )
    expect(lspUriToFilePath('file:///workspace/a (1)%23b%3Fc%d!.ts')).toBe(
      '/workspace/a (1)#b?c%d!.ts'
    )

    const winPath = 'C:\\Users\\Dev User\\orca\\src\\App.tsx'
    expect(filePathToLspUri(winPath)).toBe('file:///c:/Users/Dev%20User/orca/src/App.tsx')
    expect(lspUriToFilePath('file:///c:/Users/Dev%20User/orca/src/App.tsx')).toBe(winPath)
    expect(lspUriToFilePath('file:///C%3A/Users/Dev%20User/orca/src/App.tsx')).toBe(winPath)
    expect(normalizeLspUriForMatch('file:///C%3A/Users/Dev%20User/orca/src/App.tsx')).toBe(
      'c:/users/dev user/orca/src/app.tsx'
    )

    const wslLocalhost = '\\\\wsl.localhost\\Ubuntu-22.04\\home\\dev\\my repo\\src\\lib.rs'
    expect(filePathToLspUri(wslLocalhost)).toBe(
      'file://wsl.localhost/Ubuntu-22.04/home/dev/my%20repo/src/lib.rs'
    )
    expect(
      lspUriToFilePath('file://wsl.localhost/Ubuntu-22.04/home/dev/my%20repo/src/lib.rs')
    ).toBe(wslLocalhost)

    const wslDollar = '\\\\wsl$\\Debian\\home\\dev\\main.cpp'
    expect(filePathToLspUri(wslDollar)).toBe('file://wsl$/Debian/home/dev/main.cpp')
    expect(lspUriToFilePath('file://wsl$/Debian/home/dev/main.cpp')).toBe(wslDollar)
    expect(normalizeLspUriForMatch('file://wsl$/Debian/home/dev/main.cpp')).toBe(
      normalizeLspUriForMatch('file://wsl.localhost/debian/home/dev/main.cpp')
    )
  })

  it('decodes and round-trips Orca-owned and external vscode-remote URIs', () => {
    const orcaLocal = 'vscode-remote://a1b2c3d4e5f60718/c:/repo/src/index.ts'
    expect(lspUriToFilePath(orcaLocal)).toBe('C:\\repo\\src\\index.ts')
    expect(filePathToLspUri(orcaLocal)).toBe('file:///c:/repo/src/index.ts')
    expect(parseLspDocumentUri(orcaLocal)).toMatchObject({
      kind: 'vscode-remote',
      authority: 'a1b2c3d4e5f60718',
      filePath: 'C:\\repo\\src\\index.ts',
      isOrcaOwned: true
    })

    const orcaWslUnc = 'vscode-remote://a1b2c3d4e5f60718-unc/wsl.localhost/Ubuntu/home/u/mod.rs'
    expect(lspUriToFilePath(orcaWslUnc)).toBe('\\\\wsl.localhost\\Ubuntu\\home\\u\\mod.rs')
    expect(filePathToLspUri(orcaWslUnc)).toBe('file://wsl.localhost/Ubuntu/home/u/mod.rs')

    const sshRemote = 'vscode-remote://ssh-remote+prod-box/home/ubuntu/app/server.py'
    const parsedRemote = parseLspDocumentUri(sshRemote)
    expect(parsedRemote).toEqual({
      kind: 'vscode-remote',
      uri: sshRemote,
      authority: 'ssh-remote+prod-box',
      filePath: '/home/ubuntu/app/server.py',
      isOrcaOwned: false
    })
    expect(encodeParsedLspDocumentUri(parsedRemote)).toBe(sshRemote)
  })

  it('encodes and decodes shadow sibling URIs preserving directory, extension, and revision key', () => {
    const tsShadow = encodeShadowSiblingUri({
      filePath: '/workspace/packages/core/src/widget.tsx',
      revisionKey: 'head:9f8a1b2c'
    })
    expect(tsShadow).toEqual({
      directoryPath: '/workspace/packages/core/src',
      directoryUri: 'file:///workspace/packages/core/src',
      shadowFilePath: '/workspace/packages/core/src/.__orca_lsp_rev_head.3a9f8a1b2c__.tsx',
      shadowUri: 'file:///workspace/packages/core/src/.__orca_lsp_rev_head.3a9f8a1b2c__.tsx',
      extension: '.tsx',
      revisionHash: 'head.3a9f8a1b2c',
      revisionKey: 'head:9f8a1b2c'
    })
    expect(isShadowSiblingUri(tsShadow.shadowUri)).toBe(true)
    expect(decodeShadowSiblingUri(tsShadow.shadowUri)).toEqual(tsShadow)

    const dtsWinShadow = encodeShadowSiblingUri({
      filePath: 'C:\\Workspace\\types\\global.d.ts',
      revisionKey: computeShadowRevisionHash('C:\\Workspace\\types\\global.d.ts', 'orig-v1')
    })
    expect(dtsWinShadow.directoryPath).toBe('C:\\Workspace\\types')
    expect(dtsWinShadow.extension).toBe('.d.ts')
    expect(dtsWinShadow.shadowUri.endsWith('.d.ts')).toBe(true)
    expect(decodeShadowSiblingUri(dtsWinShadow.shadowUri)).toEqual(dtsWinShadow)

    const wslNoExtShadow = encodeShadowSiblingUri({
      filePath: '\\\\wsl.localhost\\Ubuntu\\home\\dev\\Makefile',
      revisionKey: 'staged_01'
    })
    expect(wslNoExtShadow.directoryPath).toBe('\\\\wsl.localhost\\Ubuntu\\home\\dev')
    expect(wslNoExtShadow.extension).toBe('')
    expect(decodeShadowSiblingUri(wslNoExtShadow.shadowUri)).toEqual(wslNoExtShadow)
    expect(isShadowSiblingUri('file:///workspace/src/regular.ts')).toBe(false)
  })

  it('preserves real directory hierarchy, extension, and owner-prefix disposal on managed Diff URIs', () => {
    const ownerA = 'FileTab_AbCd:1'
    const ownerB = 'FileTab_AbCd:10'
    const prefixOrigA = encodeDiffViewerModelPathPrefix('original', ownerA)
    const prefixModA = encodeDiffViewerModelPathPrefix('modified', ownerA)

    const origUri = encodeManagedDiffModelUri({
      side: 'original',
      ownerKey: ownerA,
      slotKey: 'wt-1:src/components/Editor.tsx:original:sig1',
      generationSuffix: ':large-diff-generation:2',
      filePath: 'C:\\Users\\as126\\orca\\src\\components\\Editor.tsx'
    })
    const modWslUri = encodeManagedDiffModelUri({
      side: 'modified',
      ownerKey: ownerA,
      slotKey: 'wt-1:src/lib.rs:modified',
      generationSuffix: '',
      filePath: '\\\\wsl.localhost\\Ubuntu\\home\\dev\\crate\\src\\lib.rs'
    })
    const otherOwnerUri = encodeManagedDiffModelUri({
      side: 'original',
      ownerKey: ownerB,
      slotKey: 'slot',
      filePath: '/repo/src/other.py'
    })

    expect(isManagedDiffModelUri(origUri)).toBe(true)
    expect(origUri.endsWith('/c:/Users/as126/orca/src/components/Editor.tsx')).toBe(true)
    expect(modWslUri.endsWith('/wsl.localhost/Ubuntu/home/dev/crate/src/lib.rs')).toBe(true)

    expect(decodeManagedDiffModelUri(origUri)).toEqual({
      side: 'original',
      ownerKey: ownerA,
      slotKey: 'wt-1:src/components/Editor.tsx:original:sig1',
      generationSuffix: ':large-diff-generation:2',
      pathKind: 'local',
      filePath: 'C:\\Users\\as126\\orca\\src\\components\\Editor.tsx'
    })
    expect(decodeManagedDiffModelUri(modWslUri)).toEqual({
      side: 'modified',
      ownerKey: ownerA,
      slotKey: 'wt-1:src/lib.rs:modified',
      generationSuffix: '',
      pathKind: 'unc',
      filePath: '\\\\wsl.localhost\\Ubuntu\\home\\dev\\crate\\src\\lib.rs'
    })

    const ownedSet = new Set([prefixOrigA, prefixModA])
    const bounds = {
      shortestPrefixLength: Math.min(prefixOrigA.length, prefixModA.length),
      longestPrefixLength: Math.max(prefixOrigA.length, prefixModA.length)
    }
    expect(findOwnedDiffUriPrefix(origUri, ownedSet, bounds)).toBe(prefixOrigA)
    expect(findOwnedDiffUriPrefix(modWslUri, ownedSet, bounds)).toBe(prefixModA)
    expect(findOwnedDiffUriPrefix(otherOwnerUri, ownedSet, bounds)).toBeUndefined()
  })

  it('folds macOS NFD and NFC URIs to the same comparison key while keeping POSIX case sensitivity', () => {
    const nfcPath = '/Users/dev/repo/src/caf\u00e9.rs'
    const nfdPath = '/Users/dev/repo/src/cafe\u0301.rs'
    expect(nfcPath).not.toBe(nfdPath)
    expect(normalizeLspUriForMatch(filePathToLspUri(nfdPath))).toBe(
      normalizeLspUriForMatch(filePathToLspUri(nfcPath))
    )
    expect(normalizeLspUriForMatch(nfdPath)).toBe(normalizeLspUriForMatch(nfcPath))
    expect(normalizeLspUriForMatch('/srv/repo/src/Foo.rs')).not.toBe(
      normalizeLspUriForMatch('/srv/repo/src/foo.rs')
    )
  })
})
