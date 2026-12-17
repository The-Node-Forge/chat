export type RateLimiter = {
  // true if the key may act now; a rejected take uses nothing
  take(key: string): boolean;
  forget(key: string): void;
  size(): number;
};

// sliding window: at most `messages` takes within any `perMs` span
export function createRateLimiter(
  { messages, perMs }: { messages: number; perMs: number },
  now: () => number = Date.now,
): RateLimiter {
  const hits = new Map<string, number[]>();
  let lastSweep = now();
  // drop keys with no hit inside the window so idle users don't pile up
  const sweep = (t: number): void => {
    if (t - lastSweep < perMs) return;
    lastSweep = t;
    for (const [k, list] of hits) {
      if (t - list[list.length - 1]! >= perMs) hits.delete(k);
    }
  };
  return {
    take(key) {
      const t = now();
      sweep(t);
      const recent = (hits.get(key) ?? []).filter((h) => t - h < perMs);
      if (recent.length >= messages) {
        hits.set(key, recent);
        return false;
      }
      recent.push(t);
      hits.set(key, recent);
      return true;
    },
    forget(key) {
      hits.delete(key);
    },
    size: () => hits.size,
  };
}
