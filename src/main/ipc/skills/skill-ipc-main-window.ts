import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import type { IpcHandleRegistrar } from '../lazy-ipc-handle-group'
import { requirePrimaryOwnerSender } from '../../window/registry/window-sender-trust-registry'

let activeRegistrar: IpcHandleRegistrar = ipcMain

export function withSkillIpcRegistrar(ipc: IpcHandleRegistrar, register: () => void): void {
  const previous = activeRegistrar
  activeRegistrar = ipc
  try {
    register()
  } finally {
    activeRegistrar = previous
  }
}

export function handleMainWindowSkillIpc<Args extends unknown[], Result>(
  channel: string,
  listener: (event: IpcMainInvokeEvent, ...args: Args) => Result
): void {
  activeRegistrar.handle(channel, (event: IpcMainInvokeEvent, ...args: Args) => {
    requirePrimaryOwnerSender(event, channel)
    return listener(event, ...args)
  })
}
