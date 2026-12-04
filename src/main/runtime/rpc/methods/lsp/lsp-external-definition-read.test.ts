import { describe, expect, it } from 'vitest'
import { readAllowedExternalDefinitionFile } from './lsp-external-definition-read'

describe('readAllowedExternalDefinitionFile', () => {
  const sampleFilePath = import.meta.filename

  it('rejects invalid or expired allowance tokens before touching disk', async () => {
    await expect(
      readAllowedExternalDefinitionFile({
        filePath: sampleFilePath,
        allowanceToken: 'forged-token',
        executionHostId: 'local',
        verifyAllowance: () => false
      })
    ).rejects.toThrow('External definition allowance is invalid or expired')
  })

  it('serves a verified external definition file strictly read-only', async () => {
    const result = await readAllowedExternalDefinitionFile({
      filePath: sampleFilePath,
      allowanceToken: 'minted-token',
      executionHostId: 'local',
      verifyAllowance: ({ token, executionHostId, filePath }) =>
        token === 'minted-token' && executionHostId === 'local' && filePath === sampleFilePath
    })

    expect(result.readOnly).toBe(true)
    expect(result.isBinary).toBe(false)
    expect(result.filePath).toBe(sampleFilePath)
    expect(result.content).toContain('readAllowedExternalDefinitionFile')
  })
})
