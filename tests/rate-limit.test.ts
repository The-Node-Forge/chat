import { createRateLimiter } from '../src/server/rate-limit.js';

describe('createRateLimiter', () => {
  test('sliding window allows `messages` per `perMs`, per key', () => {
    let t = 1000;
    const rl = createRateLimiter({ messages: 2, perMs: 100 }, () => t);
    expect(rl.take('a')).toBe(true);
    t = 1050;
    expect(rl.take('a')).toBe(true);
    expect(rl.take('a')).toBe(false);
    expect(rl.take('b')).toBe(true);
    t = 1099;
    expect(rl.take('a')).toBe(false);
    // exactly perMs after the first take, that slot frees up
    t = 1100;
    expect(rl.take('a')).toBe(true);
    expect(rl.take('a')).toBe(false);
    t = 1150;
    expect(rl.take('a')).toBe(true);
  });

  test('rejected takes do not use up the window', () => {
    let t = 0;
    const rl = createRateLimiter({ messages: 1, perMs: 10 }, () => t);
    expect(rl.take('k')).toBe(true);
    t = 5;
    expect(rl.take('k')).toBe(false);
    t = 10;
    expect(rl.take('k')).toBe(true);
  });

  test('forget drops a key', () => {
    const rl = createRateLimiter({ messages: 1, perMs: 1000 }, () => 0);
    expect(rl.take('k')).toBe(true);
    expect(rl.take('k')).toBe(false);
    rl.forget('k');
    expect(rl.take('k')).toBe(true);
  });

  test('idle keys are swept after a window', () => {
    let t = 0;
    const rl = createRateLimiter({ messages: 1, perMs: 100 }, () => t);
    rl.take('a');
    rl.take('b');
    expect(rl.size()).toBe(2);
    t = 150;
    rl.take('c');
    expect(rl.size()).toBe(1);
  });

  test('defaults to Date.now', () => {
    const rl = createRateLimiter({ messages: 1, perMs: 60000 });
    expect(rl.take('k')).toBe(true);
    expect(rl.take('k')).toBe(false);
  });
});
