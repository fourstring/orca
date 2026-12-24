import { createHash } from 'node:crypto'
import type {
  WindowReceipt,
  WindowRequest,
  WindowUnknown
} from '../../../shared/window-ownership/window-request'
import { joinWindowRequest } from './window-request-lifetime'

type Entry = {
  fingerprint: string
  until: number
  receipt?: WindowReceipt | 'navigated'
}

const expired: WindowUnknown = { status: 'unknown', stage: 'expired', reason: 'unconfirmed' }

export class WindowRequestLedger {
  private readonly inFlight = new Map<number, Promise<WindowReceipt>>()
  private readonly entries = new Map<number, Entry>()
  private latest = 0

  dispatch(request: WindowRequest, start: () => Promise<WindowReceipt>): Promise<WindowReceipt> {
    const { id } = request
    const fingerprint = createHash('sha256').update(JSON.stringify(request)).digest('hex')
    const now = Date.now()
    for (const [key, entry] of this.entries) {
      if (entry.until <= now) {
        this.entries.delete(key)
      }
    }
    const previous = this.entries.get(id)
    if (previous) {
      if (previous.fingerprint !== fingerprint) {
        return Promise.resolve({ status: 'notExecuted', reason: 'id_conflict' })
      }
      if (!this.inFlight.has(id)) {
        if (previous.receipt === 'navigated') {
          if (request.op !== 'openFile' || request.action.kind !== 'navigate') {
            return Promise.resolve(expired)
          }
          return Promise.resolve({
            status: 'completed',
            stage: 'navigated',
            windowKey: request.windowKey,
            tabId: request.action.view.tabId
          })
        }
        return Promise.resolve(previous.receipt ?? expired)
      }
      return joinWindowRequest(this.inFlight, id, start)
    }
    if (id <= this.latest) {
      return Promise.resolve(expired)
    }
    if (this.inFlight.size >= 8) {
      return Promise.resolve({ status: 'notExecuted', reason: 'busy' })
    }
    this.latest = id
    if (this.entries.size >= 64) {
      for (const key of this.entries.keys()) {
        if (!this.inFlight.has(key)) {
          this.entries.delete(key)
          break
        }
      }
    }
    const entry: Entry = { fingerprint, until: Infinity }
    this.entries.set(id, entry)
    return joinWindowRequest(this.inFlight, id, async () => {
      const receipt = await start()
      entry.until = Date.now() + 30000
      if (receipt.status === 'completed' && receipt.stage === 'navigated') {
        entry.receipt = 'navigated'
      } else if (receipt.status !== 'targets' && receipt.status !== 'placement') {
        entry.receipt = receipt
      }
      return receipt
    })
  }
}
