import type { LspReadExternalDefinitionResult } from '../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { isBinaryBuffer } from '../../../../../shared/file-preview/binary-buffer'
import {
  openLocalRegularFile,
  readLocalFileBounded
} from '../../../../filesystem/local-file-io/local-regular-file-read'
import { guardWslUncPathAccess } from '../../../../wsl/filesystem/wsl-unc-access-gate'
import { InvalidArgumentError } from '../../core'

const EXTERNAL_DEFINITION_MAX_BYTES = 5 * 1024 * 1024

export async function readAllowedExternalDefinitionFile(params: {
  filePath: string
  allowanceToken: string
  executionHostId: string
  verifyAllowance: (args: { token: string; executionHostId: string; filePath: string }) => boolean
}): Promise<LspReadExternalDefinitionResult> {
  const allowed = params.verifyAllowance({
    token: params.allowanceToken,
    executionHostId: params.executionHostId,
    filePath: params.filePath
  })
  if (!allowed) {
    throw new InvalidArgumentError('External definition allowance is invalid or expired')
  }

  return guardWslUncPathAccess(params.filePath, async () => {
    const { handle, stats } = await openLocalRegularFile(params.filePath)
    try {
      const bytes = await readLocalFileBounded(handle, EXTERNAL_DEFINITION_MAX_BYTES, stats.size)
      if (isBinaryBuffer(bytes)) {
        return {
          filePath: params.filePath,
          content: '',
          isBinary: true,
          readOnly: true
        }
      }
      return {
        filePath: params.filePath,
        content: bytes.toString('utf8'),
        isBinary: false,
        readOnly: true
      }
    } finally {
      await handle.close()
    }
  })
}
