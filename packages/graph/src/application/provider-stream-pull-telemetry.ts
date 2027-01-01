import {
  PROVIDER_PULL_SLOW_PHASES,
  type ProviderPullSlowPhase,
  type ProviderPullPhaseMs,
} from '../contracts/provider-pull-telemetry.js';
export * from '../contracts/provider-pull-telemetry.js';
/** Request-scoped pull phase timing (not module-global). */
export class ProviderStreamPullTelemetry {
  private currentPhase: ProviderPullSlowPhase = 'other';
  private phaseStartedAt = 0;
  private pullPhaseMs = new Map<ProviderPullSlowPhase, number>();
  private accumulatingPull = false;
  private lastPhaseMs: ProviderPullPhaseMs = Object.freeze({});

  setPhase(phase: ProviderPullSlowPhase): void {
    if (this.accumulatingPull) {
      this.closePhaseSlice(performance.now());
    }
    this.currentPhase = phase;
    if (this.accumulatingPull) {
      this.phaseStartedAt = performance.now();
    }
  }

  beginPullAccumulation(): void {
    this.pullPhaseMs.clear();
    this.accumulatingPull = true;
    this.currentPhase = 'other';
    this.phaseStartedAt = performance.now();
  }

  finishPullAccumulation(): ProviderPullSlowPhase {
    if (!this.accumulatingPull) return this.currentPhase;
    this.closePhaseSlice(performance.now());
    this.accumulatingPull = false;
    this.lastPhaseMs = freezePhaseMs(this.pullPhaseMs);
    return this.dominantAccumulatedPhase();
  }

  /** Phase wall times for the most recently finished pull accumulation. */
  lastAccumulatedPhaseMs(): ProviderPullPhaseMs {
    return this.lastPhaseMs;
  }

  /** @deprecated Use begin/finish pull accumulation around iterator.next(). */
  phaseAtPull(): ProviderPullSlowPhase {
    return this.accumulatingPull ? this.dominantAccumulatedPhase() : this.currentPhase;
  }

  /** @deprecated Use beginPullAccumulation instead. */
  resetPhase(): void {
    if (!this.accumulatingPull) {
      this.currentPhase = 'other';
    }
  }

  private closePhaseSlice(now: number): void {
    const elapsed = Math.max(0, now - this.phaseStartedAt);
    if (elapsed <= 0) return;
    const prior = this.pullPhaseMs.get(this.currentPhase) ?? 0;
    this.pullPhaseMs.set(this.currentPhase, prior + elapsed);
  }

  private dominantAccumulatedPhase(): ProviderPullSlowPhase {
    let bestPhase: ProviderPullSlowPhase = 'other';
    let bestMs = 0;
    for (const phase of PROVIDER_PULL_SLOW_PHASES) {
      const ms = this.pullPhaseMs.get(phase) ?? 0;
      if (ms > bestMs) {
        bestMs = ms;
        bestPhase = phase;
      }
    }
    return bestMs > 0 ? bestPhase : this.currentPhase;
  }
}

function freezePhaseMs(source: ReadonlyMap<ProviderPullSlowPhase, number>): ProviderPullPhaseMs {
  const out: Partial<Record<ProviderPullSlowPhase, number>> = {};
  for (const phase of PROVIDER_PULL_SLOW_PHASES) {
    const ms = source.get(phase) ?? 0;
    if (ms > 0) out[phase] = Math.round(ms * 1000) / 1000;
  }
  return Object.freeze(out);
}
