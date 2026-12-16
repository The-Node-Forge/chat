export type RateLimiter = {
  // true if the key may act now; a rejected take uses nothing
  take(key: string): boolean;
  forget(key: string): void;
};

// sliding window: at most `messages` takes within any `perMs` span
export function createRateLimiter(
  { messages, perMs }: { messages: number; perMs: number },
  now: () => number = Date.now,
): RateLimiter {
  const hits = new Map<string, number[]>();
  return {
    take(key) {
      const t = now();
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
  };
}
