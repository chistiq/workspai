import { describe, expect, it } from 'vitest';

import { ProviderStreamPullTelemetry } from '../../src/providers/provider-stream-pull-telemetry.js';

describe('ProviderStreamPullTelemetry', () => {
  it('attributes pull wall time to the dominant accumulated phase', async () => {
    const telemetry = new ProviderStreamPullTelemetry();
    telemetry.beginPullAccumulation();
    telemetry.setPhase('prepare');
    await new Promise((resolve) => setTimeout(resolve, 12));
    telemetry.setPhase('yield-batch');
    await new Promise((resolve) => setTimeout(resolve, 2));
    const dominant = telemetry.finishPullAccumulation();
    expect(dominant).toBe('prepare');
  });

  it('exposes exclusive phaseMs including fact-project and yield-batch slices', async () => {
    const telemetry = new ProviderStreamPullTelemetry();
    telemetry.beginPullAccumulation();
    telemetry.setPhase('fact-project');
    await new Promise((resolve) => setTimeout(resolve, 8));
    telemetry.setPhase('call-bind');
    await new Promise((resolve) => setTimeout(resolve, 8));
    telemetry.setPhase('yield-batch');
    await new Promise((resolve) => setTimeout(resolve, 2));
    telemetry.setPhase('call-bind');
    await new Promise((resolve) => setTimeout(resolve, 4));
    const dominant = telemetry.finishPullAccumulation();
    const phaseMs = telemetry.lastAccumulatedPhaseMs();
    expect(phaseMs['fact-project']).toBeGreaterThan(0);
    expect(phaseMs['call-bind']).toBeGreaterThan(0);
    expect(phaseMs['yield-batch']).toBeGreaterThan(0);
    expect(dominant === 'fact-project' || dominant === 'call-bind').toBe(true);
    const accounted =
      (phaseMs['fact-project'] ?? 0) + (phaseMs['call-bind'] ?? 0) + (phaseMs['yield-batch'] ?? 0);
    expect(accounted).toBeGreaterThan(15);
  });

  it('accumulates exclusive esm-* slices without overlapping batch-admit', async () => {
    const telemetry = new ProviderStreamPullTelemetry();
    telemetry.beginPullAccumulation();
    telemetry.setPhase('esm-read');
    await new Promise((resolve) => setTimeout(resolve, 4));
    telemetry.setPhase('esm-mask');
    await new Promise((resolve) => setTimeout(resolve, 4));
    telemetry.setPhase('esm-scan');
    await new Promise((resolve) => setTimeout(resolve, 4));
    telemetry.setPhase('esm-resolve');
    await new Promise((resolve) => setTimeout(resolve, 4));
    telemetry.setPhase('esm-project');
    await new Promise((resolve) => setTimeout(resolve, 4));
    telemetry.setPhase('batch-admit');
    await new Promise((resolve) => setTimeout(resolve, 4));
    telemetry.finishPullAccumulation();
    const phaseMs = telemetry.lastAccumulatedPhaseMs();
    expect(phaseMs['esm-read']).toBeGreaterThan(0);
    expect(phaseMs['esm-mask']).toBeGreaterThan(0);
    expect(phaseMs['esm-scan']).toBeGreaterThan(0);
    expect(phaseMs['esm-resolve']).toBeGreaterThan(0);
    expect(phaseMs['esm-project']).toBeGreaterThan(0);
    expect(phaseMs['batch-admit']).toBeGreaterThan(0);
  });

  it('attributes exclusive batch-admit sub-phases without overlap', async () => {
    const telemetry = new ProviderStreamPullTelemetry();
    telemetry.beginPullAccumulation();
    telemetry.setPhase('batch-admit-validate');
    await new Promise((resolve) => setTimeout(resolve, 6));
    telemetry.setPhase('batch-admit-snapshot-detach');
    await new Promise((resolve) => setTimeout(resolve, 4));
    telemetry.setPhase('batch-admit-snapshot-isolate');
    await new Promise((resolve) => setTimeout(resolve, 6));
    telemetry.setPhase('batch-admit-snapshot-adopt');
    await new Promise((resolve) => setTimeout(resolve, 2));
    telemetry.setPhase('batch-admit-rebind');
    await new Promise((resolve) => setTimeout(resolve, 4));
    telemetry.finishPullAccumulation();
    const phaseMs = telemetry.lastAccumulatedPhaseMs();
    expect(phaseMs['batch-admit-validate']).toBeGreaterThan(0);
    expect(phaseMs['batch-admit-snapshot-detach']).toBeGreaterThan(0);
    expect(phaseMs['batch-admit-snapshot-isolate']).toBeGreaterThan(0);
    expect(phaseMs['batch-admit-snapshot-adopt']).toBeGreaterThan(0);
    expect(phaseMs['batch-admit-rebind']).toBeGreaterThan(0);
    const accounted =
      (phaseMs['batch-admit-validate'] ?? 0) +
      (phaseMs['batch-admit-snapshot-detach'] ?? 0) +
      (phaseMs['batch-admit-snapshot-isolate'] ?? 0) +
      (phaseMs['batch-admit-snapshot-adopt'] ?? 0) +
      (phaseMs['batch-admit-rebind'] ?? 0);
    expect(accounted).toBeGreaterThan(16);
  });
});
