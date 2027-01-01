import { afterEach, describe, expect, it } from 'vitest';

import {
  disposeResidentSessions,
  releaseResidentReservationForTest,
  reserveResidentCapacityForTest,
  residentPendingReservationCountForTest,
  residentPoolOccupancyForTest,
} from '../../src/application/native-partition-session.js';

describe('resident pool capacity reservation', () => {
  afterEach(async () => {
    await disposeResidentSessions();
    for (let index = 0; index < 16; index += 1) {
      releaseResidentReservationForTest(`test-pool-key-${index}`);
    }
  });

  it('atomically reserves pending opens so simultaneous waiters cannot exceed four slots', async () => {
    const keys = Array.from({ length: 8 }, (_, index) => `test-pool-key-${index}`);
    const reserved: string[] = [];
    let releaseWaiters!: () => void;
    const hold = new Promise<void>((resolve) => {
      releaseWaiters = resolve;
    });

    const tasks = keys.map(async (key) => {
      const outcome = await reserveResidentCapacityForTest(key);
      reserved.push(key);
      expect(outcome).toBe('reserved');
      expect(residentPoolOccupancyForTest()).toBeLessThanOrEqual(4);
      await hold;
      releaseResidentReservationForTest(key);
    });

    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (reserved.length >= 4) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(reserved).toHaveLength(4);
    expect(residentPendingReservationCountForTest()).toBe(4);
    expect(residentPoolOccupancyForTest()).toBe(4);

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reserved).toHaveLength(4);

    releaseWaiters();
    await Promise.all(tasks);
    expect(residentPoolOccupancyForTest()).toBe(0);
  });
});
