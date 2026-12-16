export type BackoffOptions = { minDelayMs: number; maxDelayMs: number };

// full jitter: random() * min(max, min * 2 ** attempt)
export function reconnectDelay(
  attempt: number,
  opts: BackoffOptions,
  random: () => number = Math.random,
): number {
  const exp = opts.minDelayMs * 2 ** Math.min(Math.max(attempt, 0), 60);
  return random() * Math.min(opts.maxDelayMs, exp);
}
