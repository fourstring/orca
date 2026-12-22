import { FILE_TASK_FOLDER_ROOT_RUNTIME_CAPABILITY } from '../../../../../shared/file-access/files-runtime-capabilities'
import { FILE_REPLACE_WITH_UPLOAD_METHOD } from '../../../../../shared/file-write/file-bytes-write'
import {
  STAGED_FILE_SAVE_METHODS,
  STAGED_FILE_UPLOAD_METHODS
} from '../../../../../shared/file-write/staged-file-save'
import { MOBILE_TASK_FILE_METHODS } from '../../server/runtime-rpc-mobile-method-routing'

export const DESKTOP_TASK_FOLDER_FILE_METHODS: ReadonlySet<string> = new Set([
  'files.commitUpload',
  'files.copy',
  'files.createDir',
  'files.createDirNoClobber',
  'files.createFile',
  'files.delete',
  'files.formatText',
  'files.list',
  'files.listAll',
  'files.listMarkdownDocuments',
  'files.pathsExist',
  'files.read',
  'files.readChunk',
  'files.readDir',
  'files.readDocPreview',
  'files.readDocPreviewChunk',
  'files.readPreview',
  'files.rename',
  'files.resolveTerminalPath',
  'files.search',
  'files.searchPaths',
  'files.stat',
  'files.watch',
  'files.write',
  'files.writeBase64',
  'files.writeBase64Chunk',
  'files.writeIfUnchanged',
  FILE_REPLACE_WITH_UPLOAD_METHOD,
  STAGED_FILE_SAVE_METHODS.begin,
  STAGED_FILE_SAVE_METHODS.chunk,
  STAGED_FILE_SAVE_METHODS.commit,
  STAGED_FILE_SAVE_METHODS.abort,
  STAGED_FILE_UPLOAD_METHODS.begin,
  STAGED_FILE_UPLOAD_METHODS.commit
])

export function usesTaskFolderFileRoot(
  context: { clientKind?: string; clientCapabilities?: readonly string[] },
  methodName: string
): boolean {
  if (
    context.clientKind === 'mobile' &&
    context.clientCapabilities?.includes('mobile.task-folders.v1') === true &&
    MOBILE_TASK_FILE_METHODS.has(methodName)
  ) {
    return true
  }
  return (
    context.clientCapabilities?.includes(FILE_TASK_FOLDER_ROOT_RUNTIME_CAPABILITY) === true &&
    DESKTOP_TASK_FOLDER_FILE_METHODS.has(methodName)
  )
}
