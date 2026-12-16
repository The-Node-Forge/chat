import { isDeepStrictEqual } from 'node:util';

import { createIdGenerator } from '../../shared/ids.js';
import { SYSTEM_USER_ID } from '../../shared/types.js';
import type { Message, Room } from '../../shared/types.js';
import type { ChatStorage } from './types.js';

type Case = { name: string; run: () => Promise<void> };
type Factory = () => Promise<ChatStorage> | ChatStorage;

const show = (v: unknown) => JSON.stringify(v);

// normalize so objects from another realm or with undefined keys compare structurally
const plain = (v: unknown): unknown =>
  v === undefined ? '[undefined]' : JSON.parse(JSON.stringify(v));

function expectEqual(label: string, expected: unknown, actual: unknown): void {
  if (!isDeepStrictEqual(plain(expected), plain(actual))) {
    throw new Error(`${label}: expected ${show(expected)} got ${show(actual)}`);
  }
}

const room = (over: Partial<Room> & { id: string }): Room => ({
  kind: 'private',
  members: [],
  createdAt: 1,
  lastMessageAt: 1,
  ...over,
});

// ids come from the real generator so ordering matches production use
function messageFactory(roomId: string) {
  const nextId = createIdGenerator(() => 1_000_000);
  let at = 1000;
  return (userId: string, text = 'hi'): Message => ({
    id: nextId(),
    roomId,
    userId,
    text,
    createdAt: at++,
  });
}

async function withStorage(
  create: Factory,
  body: (s: ChatStorage) => Promise<void>,
) {
  const s = await create();
  try {
    await body(s);
  } finally {
    await s.close?.();
  }
}

const ids = (list: { id: string }[]) => list.map((x) => x.id);

export function storageConformance(create: Factory): Case[] {
  const cases: Case[] = [];
  const add = (name: string, body: (s: ChatStorage) => Promise<void>) =>
    cases.push({ name, run: () => withStorage(create, body) });

  add('createRoom twice returns false and keeps the original', async (s) => {
    expectEqual(
      'createRoom first',
      true,
      await s.createRoom(room({ id: 'r', members: ['a'] })),
    );
    expectEqual(
      'createRoom second',
      false,
      await s.createRoom(room({ id: 'r', members: ['b'] })),
    );
    expectEqual(
      'getRoom members after duplicate',
      ['a'],
      (await s.getRoom('r'))?.members,
    );
  });

  add('getRoom unknown id returns null', async (s) => {
    expectEqual('getRoom unknown', null, await s.getRoom('nope'));
  });

  add('setMembers replaces the member list', async (s) => {
    await s.createRoom(room({ id: 'r', members: ['a', 'b'] }));
    await s.setMembers('r', ['c']);
    expectEqual('members after setMembers', ['c'], (await s.getRoom('r'))?.members);
  });

  add('listRooms returns private rooms for a member', async (s) => {
    await s.createRoom(room({ id: 'mine', members: ['a'] }));
    await s.createRoom(room({ id: 'theirs', members: ['b'] }));
    const got = await s.listRooms({ userId: 'a', teams: [], limit: 10 });
    expectEqual('listRooms by membership', ['mine'], ids(got));
  });

  add('listRooms returns private rooms for a team', async (s) => {
    await s.createRoom(room({ id: 'support', team: 'support' }));
    await s.createRoom(room({ id: 'sales', team: 'sales' }));
    const got = await s.listRooms({ userId: 'a', teams: ['support'], limit: 10 });
    expectEqual('listRooms by team', ['support'], ids(got));
  });

  add('listRooms excludes open rooms and non-members', async (s) => {
    await s.createRoom(room({ id: 'open', kind: 'open', members: ['a'] }));
    await s.createRoom(room({ id: 'other', members: ['b'] }));
    const got = await s.listRooms({ userId: 'a', teams: [], limit: 10 });
    expectEqual('listRooms exclusions', [], ids(got));
  });

  add('listRooms orders by lastMessageAt desc then id desc', async (s) => {
    await s.createRoom(room({ id: 'a', members: ['u'], lastMessageAt: 5 }));
    await s.createRoom(room({ id: 'b', members: ['u'], lastMessageAt: 9 }));
    await s.createRoom(room({ id: 'c', members: ['u'], lastMessageAt: 5 }));
    await s.createRoom(room({ id: 'd', members: ['u'], lastMessageAt: 1 }));
    const got = await s.listRooms({ userId: 'u', teams: [], limit: 10 });
    expectEqual('listRooms order', ['b', 'c', 'a', 'd'], ids(got));
  });

  add('listRooms cursor paging across ties returns every room once', async (s) => {
    const all = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    for (const id of all) {
      await s.createRoom(
        room({ id, members: ['u'], lastMessageAt: id < 'd' ? 5 : 7 }),
      );
    }
    const seen: string[] = [];
    const pages: string[][] = [];
    let before: { at: number; id: string } | undefined;
    for (let i = 0; i < 10; i++) {
      const page = await s.listRooms({ userId: 'u', teams: [], limit: 2, before });
      if (page.length === 0) break;
      if (page.length > 2) {
        throw new Error(`listRooms: limit 2 returned ${page.length} rooms`);
      }
      pages.push(ids(page));
      seen.push(...ids(page));
      const last = page[page.length - 1]!;
      before = { at: last.lastMessageAt, id: last.id };
    }
    expectEqual('listRooms paged', ['g', 'f', 'e', 'd', 'c', 'b', 'a'], seen);
    expectEqual(
      'listRooms pages',
      [['g', 'f'], ['e', 'd'], ['c', 'b'], ['a']],
      pages,
    );
  });

  add('saveMessage bumps lastMessageAt', async (s) => {
    await s.createRoom(room({ id: 'r', members: ['a'], lastMessageAt: 1 }));
    const msg = messageFactory('r')('a');
    await s.saveMessage(msg);
    expectEqual(
      'lastMessageAt',
      msg.createdAt,
      (await s.getRoom('r'))?.lastMessageAt,
    );
  });

  add('getMessages returns the newest page oldest-first', async (s) => {
    await s.createRoom(room({ id: 'r', members: ['a'] }));
    const make = messageFactory('r');
    const all = Array.from({ length: 10 }, () => make('a'));
    for (const m of all) await s.saveMessage(m);
    const got = await s.getMessages('r', { limit: 3 });
    expectEqual('newest page', ids(all.slice(7)), ids(got));
  });

  add(
    'getMessages before-paging walks every message without gaps or dupes',
    async (s) => {
      await s.createRoom(room({ id: 'r', members: ['a'] }));
      const make = messageFactory('r');
      const all = Array.from({ length: 250 }, () => make('a'));
      for (const m of all) await s.saveMessage(m);
      const collected: string[] = [];
      let before: string | undefined;
      for (let i = 0; i < 20; i++) {
        const page = await s.getMessages('r', { limit: 50, before });
        if (page.length === 0) break;
        const want = Math.min(50, 250 - collected.length);
        if (page.length !== want) {
          throw new Error(
            `getMessages: limit 50 page ${i} expected ${want} messages got ${page.length}`,
          );
        }
        collected.unshift(...ids(page));
        before = page[0]!.id;
      }
      expectEqual('walked ids', ids(all), collected);
    },
  );

  add(
    'getMessages after returns the oldest newer messages oldest-first',
    async (s) => {
      await s.createRoom(room({ id: 'r', members: ['a'] }));
      const make = messageFactory('r');
      const all = Array.from({ length: 10 }, () => make('a'));
      for (const m of all) await s.saveMessage(m);
      const got = await s.getMessages('r', { limit: 3, after: all[2]!.id });
      expectEqual('after page', ids(all.slice(3, 6)), ids(got));
    },
  );

  add('getMessages for an unknown room returns an empty list', async (s) => {
    expectEqual(
      'unknown room messages',
      [],
      await s.getMessages('nope', { limit: 5 }),
    );
  });

  const unreadFixture = async (s: ChatStorage) => {
    await s.createRoom(room({ id: 'r', members: ['a', 'b', 'c'] }));
    const make = messageFactory('r');
    const msgs = [make('a'), make('b'), make(SYSTEM_USER_ID), make('c'), make('b')];
    for (const m of msgs) await s.saveMessage(m);
    return msgs;
  };

  add('countUnread with no cursor counts everything but system', async (s) => {
    await unreadFixture(s);
    expectEqual('countUnread all', 4, await s.countUnread('r', {}));
  });

  add('countUnread excludes the given user', async (s) => {
    await unreadFixture(s);
    expectEqual(
      'countUnread excludeUserId',
      2,
      await s.countUnread('r', { excludeUserId: 'b' }),
    );
  });

  add('countUnread never counts system messages', async (s) => {
    await unreadFixture(s);
    const n = await s.countUnread('r', { onlyFromUserIds: [SYSTEM_USER_ID, 'c'] });
    expectEqual('countUnread system', 1, n);
  });

  add('countUnread honors after and onlyFromUserIds', async (s) => {
    const msgs = await unreadFixture(s);
    expectEqual(
      'countUnread after',
      2,
      await s.countUnread('r', { after: msgs[2]!.id }),
    );
    expectEqual(
      'countUnread onlyFrom',
      2,
      await s.countUnread('r', { onlyFromUserIds: ['b'] }),
    );
    expectEqual(
      'countUnread combined',
      1,
      await s.countUnread('r', { after: msgs[1]!.id, onlyFromUserIds: ['b', 'a'] }),
    );
  });

  add('setRead never moves backwards', async (s) => {
    await s.createRoom(room({ id: 'r', members: ['a'] }));
    const make = messageFactory('r');
    const [m1, m2] = [make('a'), make('a')];
    await s.setRead({ roomId: 'r', readerKey: 'a', messageId: m2.id });
    await s.setRead({ roomId: 'r', readerKey: 'a', messageId: m1.id });
    await s.setRead({ roomId: 'r', readerKey: 'team:x', messageId: m1.id });
    await s.setRead({ roomId: 'r', readerKey: 'b', messageId: m1.id });
    await s.setRead({ roomId: 'r', readerKey: 'b', messageId: m2.id });
    const reads = (await s.getReads('r')).sort((x, y) =>
      x.readerKey < y.readerKey ? -1 : 1,
    );
    expectEqual(
      'getReads',
      [
        { roomId: 'r', readerKey: 'a', messageId: m2.id },
        { roomId: 'r', readerKey: 'b', messageId: m2.id },
        { roomId: 'r', readerKey: 'team:x', messageId: m1.id },
      ],
      reads,
    );
  });

  add('getReads for a room with no reads is empty', async (s) => {
    expectEqual('getReads empty', [], await s.getReads('nope'));
  });

  add('getProfiles omits unknown ids and saveProfiles upserts', async (s) => {
    await s.saveProfiles([{ id: 'a', name: 'Ann' }, { id: 'b' }]);
    await s.saveProfiles([{ id: 'a', name: 'Anna', avatarUrl: 'u' }]);
    const got = (await s.getProfiles(['a', 'zzz', 'b'])).sort((x, y) =>
      x.id < y.id ? -1 : 1,
    );
    expectEqual(
      'getProfiles',
      [{ id: 'a', name: 'Anna', avatarUrl: 'u' }, { id: 'b' }],
      got,
    );
  });

  // identical createdAt, saved out of id order: id order must win
  const sameMs = async (s: ChatStorage) => {
    await s.createRoom(room({ id: 'r', members: ['a'] }));
    const nextId = createIdGenerator(() => 1_000_000);
    const all: Message[] = ['a', 'b', 'a', 'b', 'a', 'b'].map((userId) => ({
      id: nextId(),
      roomId: 'r',
      userId,
      text: 'hi',
      createdAt: 5000,
    }));
    for (const i of [3, 0, 5, 2, 4, 1]) await s.saveMessage(all[i]!);
    return all;
  };

  add('getMessages follows id order for identical createdAt', async (s) => {
    const all = await sameMs(s);
    expectEqual('no cursor', ids(all), ids(await s.getMessages('r', { limit: 10 })));
    expectEqual(
      'newest 2',
      ids(all.slice(4)),
      ids(await s.getMessages('r', { limit: 2 })),
    );
    expectEqual(
      'before',
      ids(all.slice(1, 3)),
      ids(await s.getMessages('r', { limit: 2, before: all[3]!.id })),
    );
    expectEqual(
      'after',
      ids(all.slice(3, 5)),
      ids(await s.getMessages('r', { limit: 2, after: all[2]!.id })),
    );
  });

  add('countUnread follows id order for identical createdAt', async (s) => {
    const all = await sameMs(s);
    expectEqual(
      'countUnread after',
      2,
      await s.countUnread('r', { after: all[3]!.id }),
    );
    expectEqual(
      'countUnread after + from b',
      2,
      await s.countUnread('r', { after: all[1]!.id, onlyFromUserIds: ['b'] }),
    );
  });

  add('getMessages after honors limit', async (s) => {
    await s.createRoom(room({ id: 'r', members: ['a'] }));
    const make = messageFactory('r');
    const all = Array.from({ length: 5 }, () => make('a'));
    for (const m of all) await s.saveMessage(m);
    const got = await s.getMessages('r', { limit: 2, after: all[0]!.id });
    expectEqual('after limit', ids(all.slice(1, 3)), ids(got));
  });

  add('saveMessage with an existing id is a no-op', async (s) => {
    await s.createRoom(room({ id: 'r', members: ['a'], lastMessageAt: 1 }));
    const msg = messageFactory('r')('a', 'first');
    await s.saveMessage(msg);
    await s.saveMessage({ ...msg, text: 'second', createdAt: msg.createdAt + 500 });
    const got = await s.getMessages('r', { limit: 10 });
    expectEqual('messages after duplicate', [msg], got);
    expectEqual(
      'lastMessageAt',
      msg.createdAt,
      (await s.getRoom('r'))?.lastMessageAt,
    );
  });

  add('unknown rooms are tolerated', async (s) => {
    await s.setMembers('nope', ['a']);
    expectEqual('getRoom after setMembers', null, await s.getRoom('nope'));
    expectEqual('countUnread unknown room', 0, await s.countUnread('nope', {}));
    expectEqual('getProfiles empty', [], await s.getProfiles([]));
  });

  return cases;
}
