import { reconnectDelay } from '../src/client/backoff';

const opts = { minDelayMs: 500, maxDelayMs: 10000 };

describe('reconnectDelay', () => {
  it('stays within the first window at attempt 0', () => {
    expect(reconnectDelay(0, opts, () => 0)).toBe(0);
    expect(reconnectDelay(0, opts, () => 0.5)).toBe(250);
    expect(reconnectDelay(0, opts, () => 0.999)).toBeLessThan(500);
  });

  it('doubles per attempt', () => {
    expect(reconnectDelay(2, opts, () => 1)).toBe(2000);
  });

  it('caps at the max', () => {
    expect(reconnectDelay(10, opts, () => 1)).toBe(10000);
  });

  it('does not overflow on huge attempts', () => {
    const d = reconnectDelay(1e6, opts, () => 1);
    expect(Number.isFinite(d)).toBe(true);
    expect(d).toBe(10000);
  });

  it('treats negative attempts as zero', () => {
    expect(reconnectDelay(-3, opts, () => 1)).toBe(500);
  });

  it('defaults to Math.random', () => {
    const d = reconnectDelay(0, opts);
    expect(d).toBeGreaterThanOrEqual(0);
    expect(d).toBeLessThan(500);
  });
});
