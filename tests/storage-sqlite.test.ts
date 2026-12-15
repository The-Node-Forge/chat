import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { sqliteStorage, storageConformance } from '../src/server/index.js';
import type { Room } from '../src/server/index.js';

// node prints an experimental warning when sqlite first loads; keep test output clean
beforeAll(() => {
  const original = process.emitWarning;
  process.emitWarning = ((w: unknown, ...rest: unknown[]) => {
    if (String(w).includes('SQLite')) return;
    return (original as (...a: unknown[]) => void).call(process, w, ...rest);
  }) as typeof process.emitWarning;
  try {
    process.getBuiltinModule('node:sqlite');
  } finally {
    process.emitWarning = original;
  }
});

const room = (over: Partial<Room>): Room => ({
  id: 'r',
  kind: 'private',
  members: [],
  createdAt: 1,
  lastMessageAt: 1,
  ...over,
});

test.each(
  storageConformance(() => sqliteStorage()).map((c) => [c.name, c.run] as const),
)('%s', async (_n, run) => run());

describe('file database', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-sqlite-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('data survives close and reopen', async () => {
    const file = path.join(dir, 'chat.db');
    const a = sqliteStorage({ file });
    await a.createRoom(room({ id: 'r', members: ['u1', 'u2'] }));
    await a.saveMessage({
      id: 'm1',
      roomId: 'r',
      userId: 'u1',
      text: 'hi',
      createdAt: 5,
    });
    await a.saveProfiles([{ id: 'u1', name: 'One' }]);
    await a.setRead({ roomId: 'r', readerKey: 'u2', messageId: 'm1' });
    await a.close?.();

    const b = sqliteStorage({ file });
    expect((await b.getRoom('r'))?.members).toEqual(['u1', 'u2']);
    expect((await b.getRoom('r'))?.lastMessageAt).toBe(5);
    expect(await b.getMessages('r', { limit: 10 })).toHaveLength(1);
    expect(await b.getProfiles(['u1'])).toEqual([{ id: 'u1', name: 'One' }]);
    expect(await b.getReads('r')).toHaveLength(1);
    await b.close?.();
  });
});

test('meta with nested objects and unicode round-trips', async () => {
  const s = sqliteStorage();
  const meta = { a: { b: [1, 'two', { c: null }] }, name: 'héllo 🌍 日本語' };
  await s.createRoom(room({ id: 'r', meta }));
  expect((await s.getRoom('r'))?.meta).toEqual(meta);
  await s.createRoom(room({ id: 'plain' }));
  expect((await s.getRoom('plain'))?.meta).toBeUndefined();
  await s.close?.();
});

test("member ids with quotes and wildcards don't break queries", async () => {
  const s = sqliteStorage();
  const ids = ["o'brien", '100%', 'a_b', '"; DROP TABLE rooms; --'];
  await s.createRoom(room({ id: 'r', members: ids }));
  for (const userId of ids) {
    const got = await s.listRooms({ userId, teams: [], limit: 10 });
    expect(got.map((r) => r.id)).toEqual(['r']);
  }
  expect(await s.listRooms({ userId: '%', teams: [], limit: 10 })).toEqual([]);
  expect(await s.listRooms({ userId: 'a%b', teams: [], limit: 10 })).toEqual([]);
  expect((await s.getRoom('r'))?.members).toEqual(ids);
  await s.close?.();
});

test('throws a clear error when node:sqlite is unavailable', () => {
  const spy = jest.spyOn(process, 'getBuiltinModule').mockReturnValue(undefined);
  try {
    expect(() => sqliteStorage()).toThrow(
      'sqliteStorage requires Node 22.5 or newer',
    );
  } finally {
    spy.mockRestore();
  }
});
