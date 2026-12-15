import type { Message } from '../shared/types.js';

export type Dedupe = {
  get(key: string): Message | undefined;
  set(key: string, message: Message): void;
};

// remembers sent messages by `userId:tempId` so a resend returns the original
export function createDedupe(
  { ttlMs, max }: { ttlMs: number; max: number },
  now: () => number = Date.now,
): Dedupe {
  // insertion order is age order, oldest first
  const entries = new Map<string, { message: Message; at: number }>();
  const expired = (at: number) => now() - at >= ttlMs;
  return {
    get(key) {
      const e = entries.get(key);
      if (!e) return undefined;
      if (expired(e.at)) {
        entries.delete(key);
        return undefined;
      }
      return e.message;
    },
    set(key, message) {
      entries.delete(key);
      for (const [k, e] of entries) {
        if (!expired(e.at)) break;
        entries.delete(k);
      }
      entries.set(key, { message, at: now() });
      while (entries.size > max) entries.delete(entries.keys().next().value!);
    },
  };
}
