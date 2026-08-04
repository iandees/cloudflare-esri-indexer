import { describe, it, expect } from 'vitest';
import { mapWithConcurrency } from '../src/concurrency.js';

describe('mapWithConcurrency', () => {
  it('resolves all items and preserves input order regardless of completion order', async () => {
    const results = await mapWithConcurrency([30, 10, 20], 2, async (n) => {
      await new Promise((resolve) => setTimeout(resolve, n));
      return n * 2;
    });
    expect(results).toEqual([60, 20, 40]);
  });

  it('never runs more than `limit` tasks at once', async () => {
    let active = 0;
    let maxActive = 0;

    await mapWithConcurrency([1, 2, 3, 4, 5, 6], 2, async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
    });

    expect(maxActive).toBeLessThanOrEqual(2);
  });

  it('returns an empty array for empty input', async () => {
    const results = await mapWithConcurrency([], 3, async (n) => n);
    expect(results).toEqual([]);
  });

  it('propagates a thrown error from a worker', async () => {
    await expect(
      mapWithConcurrency([1, 2, 3], 2, async (n) => {
        if (n === 2) throw new Error('boom');
        return n;
      })
    ).rejects.toThrow('boom');
  });
});
