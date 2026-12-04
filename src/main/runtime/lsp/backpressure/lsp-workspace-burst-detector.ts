export type LspWorkspaceBurstDetectorOptions = {
  readonly observationWindowMs?: number
  readonly burstThresholdEvents?: number
  readonly heavyBurstThresholdEvents?: number
  readonly burstCooldownMs?: number
  readonly baseWindowMs?: number
  readonly moderateBurstWindowMs?: number
  readonly maxBurstWindowMs?: number
  readonly now?: () => number
}

type BurstSample = {
  readonly at: number
  readonly count: number
}

export class LspWorkspaceBurstDetector {
  private readonly observationWindowMs: number
  private readonly burstThresholdEvents: number
  private readonly heavyBurstThresholdEvents: number
  private readonly burstCooldownMs: number
  private readonly baseWindowMs: number
  private readonly moderateBurstWindowMs: number
  private readonly maxBurstWindowMs: number
  private readonly now: () => number
  private readonly samples: BurstSample[] = []
  private burstLevel: 'none' | 'moderate' | 'heavy' = 'none'
  private burstExpiresAt = 0

  constructor(options: LspWorkspaceBurstDetectorOptions = {}) {
    this.observationWindowMs = Math.max(50, options.observationWindowMs ?? 1_000)
    this.burstThresholdEvents = Math.max(2, options.burstThresholdEvents ?? 24)
    this.heavyBurstThresholdEvents = Math.max(
      this.burstThresholdEvents,
      options.heavyBurstThresholdEvents ?? 80
    )
    this.burstCooldownMs = Math.max(50, options.burstCooldownMs ?? 1_500)
    this.baseWindowMs = Math.max(0, options.baseWindowMs ?? 50)
    this.moderateBurstWindowMs = Math.max(this.baseWindowMs, options.moderateBurstWindowMs ?? 350)
    this.maxBurstWindowMs = Math.max(this.moderateBurstWindowMs, options.maxBurstWindowMs ?? 500)
    this.now = options.now ?? (() => Date.now())
  }

  recordEvents(eventCount: number): void {
    if (eventCount <= 0) {
      return
    }
    const currentNow = this.now()
    this.pruneSamples(currentNow)
    this.samples.push({ at: currentNow, count: eventCount })
    let recentTotal = 0
    for (const sample of this.samples) {
      recentTotal += sample.count
    }
    if (recentTotal >= this.heavyBurstThresholdEvents) {
      this.burstLevel = 'heavy'
      this.burstExpiresAt = currentNow + this.burstCooldownMs
    } else if (recentTotal >= this.burstThresholdEvents) {
      if (this.burstLevel !== 'heavy' || currentNow >= this.burstExpiresAt) {
        this.burstLevel = 'moderate'
      }
      this.burstExpiresAt = Math.max(this.burstExpiresAt, currentNow + this.burstCooldownMs)
    }
  }

  isBurstActive(): boolean {
    const currentNow = this.now()
    if (currentNow >= this.burstExpiresAt) {
      this.burstLevel = 'none'
      return false
    }
    return this.burstLevel !== 'none'
  }

  resolveCoalesceWindowMs(overrideBaseWindowMs?: number): number {
    const base = Math.max(0, overrideBaseWindowMs ?? this.baseWindowMs)
    if (!this.isBurstActive()) {
      return base
    }
    const burstTarget =
      this.burstLevel === 'heavy' ? this.maxBurstWindowMs : this.moderateBurstWindowMs
    return Math.max(base, burstTarget)
  }

  reset(): void {
    this.samples.length = 0
    this.burstLevel = 'none'
    this.burstExpiresAt = 0
  }

  private pruneSamples(currentNow: number): void {
    const cutoff = currentNow - this.observationWindowMs
    while (this.samples.length > 0 && this.samples[0].at < cutoff) {
      this.samples.shift()
    }
  }
}
