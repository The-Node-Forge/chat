import { createHandlers } from '../src/server/handlers.js';
import type {
  ChatServer,
  ChatServerOptions,
  Conn,
} from '../src/server/chat-server.js';
import { memoryStorage } from '../src/server/storage/memory.js';
import { sqliteStorage } from '../src/server/storage/sqlite.js';
import type { ChatStorage } from '../src/server/storage/types.js';
import type { ServerFrame } from '../src/shared/protocol.js';
import type { ChatUser, Message, RoomSummary } from '../src/shared/types.js';
import { connect, startCore, startServer } from './helpers.js';
import type { TestSocket } from './helpers.js';

const USERS: Record<string, ChatUser> = {
  a: { id: 'a', name: 'Ann' },
  b: { id: 'b', name: 'Bob' },
  c: { id: 'c', name: 'Cy' },
  d: { id: 'd', avatarUrl: 'https://img/d.png' },
  cu: { id: 'cu', name: 'Cust' },
  g1: { id: 'g1', name: 'Agent One', teams: ['support'] },
  g2: { id: 'g2', name: 'Agent Two', teams: ['support'] },
};

const j = (o: unknown) => JSON.stringify(o);

type Frame<T extends ServerFrame['type']> = Extract<ServerFrame, { type: T }>;

let server: ChatServer | undefined;
let storage: ChatStorage;
let sockets: TestSocket[] = [];
let n = 0;

const base = (opts: Partial<ChatServerOptions>): Partial<ChatServerOptions> => {
  storage = opts.storage ?? memoryStorage();
  return {
    authenticate: (t) => USERS[t] ?? null,
    teams: { support: { name: 'Support' } },
    ...opts,
    storage,
  };
};
const start = async (opts: Partial<ChatServerOptions> = {}) => {
  server = await startServer(base(opts));
  await server.createRoom({ id: 'lobby', kind: 'open' });
  return server;
};

afterEach(async () => {
  sockets.forEach((s) => s.terminate());
  sockets = [];
  await server?.close();
  server = undefined;
});

// connect, authenticate and open the lobby so probes can reach this socket
const user = async (token: string): Promise<TestSocket> => {
  const ws = await connect(server!, token);
  sockets.push(ws);
  await ws.next('ready');
  await call(ws, { type: 'open', roomId: 'lobby' });
  return ws;
};

// send a request and wait for the reply (result or error) with the same reqId
const call = async (
  ws: TestSocket,
  frame: Record<string, unknown>,
): Promise<ServerFrame> => {
  const reqId = `q${++n}`;
  ws.send(j({ v: 1, ...frame, reqId }));
  return ws.nextWhere((f) => 'reqId' in f && f.reqId === reqId);
};
const ok = async <T extends ServerFrame['type']>(
  ws: TestSocket,
  frame: Record<string, unknown>,
  type: T,
): Promise<Frame<T>> => {
  const f = await call(ws, frame);
  if (f.type !== type) throw new Error(`expected ${type}, got ${j(f)}`);
  return f as Frame<T>;
};
const errorCode = async (ws: TestSocket, frame: Record<string, unknown>) => {
  const f = await call(ws, frame);
  return f.type === 'error' ? f.code : `no error: ${f.type}`;
};
const sendText = (ws: TestSocket, roomId: string, text: string, tempId?: string) =>
  ok(ws, { type: 'send', roomId, text, tempId: tempId ?? `t${++n}` }, 'send.result');
const listRooms = (ws: TestSocket, before?: unknown) =>
  ok(ws, before ? { type: 'rooms', before } : { type: 'rooms' }, 'rooms.result');
// true if no frame of this type is already queued; call after an ordering probe
const none = (ws: TestSocket, type: string) =>
  ws
    .nextWhere((f) => f.type === type, 0)
    .then(
      () => false,
      () => true,
    );
const nextMessage = async (ws: TestSocket) =>
  ((await ws.next('message')) as Frame<'message'>).message;

// sender posts to the lobby; each receiver's next `message` must be that probe,
// proving nothing else was delivered before it
const probe = async (sender: TestSocket, ...receivers: TestSocket[]) => {
  const text = `probe ${++n}`;
  await sendText(sender, 'lobby', text);
  for (const r of receivers) expect((await nextMessage(r)).text).toBe(text);
};

describe('marketplace room', () => {
  test('member receives without subscribing, outsider receives nothing', async () => {
    await start();
    await server!.createRoom({
      id: 'm1',
      kind: 'private',
      members: ['a', 'b'],
      meta: { listing: 'bike' },
    });
    const a = await user('a');
    const a2 = await user('a');
    const b = await user('b');
    const c = await user('c');
    const opened = await ok(a, { type: 'open', roomId: 'm1' }, 'open.result');
    expect(opened).toMatchObject({
      room: { id: 'm1', meta: { listing: 'bike' } },
      messages: [],
      reads: [],
      hasMore: false,
    });
    expect(opened.profiles).toEqual(
      expect.arrayContaining([
        { id: 'a', name: 'Ann' },
        { id: 'b', name: 'Bob' },
      ]),
    );

    const sent = await sendText(a, 'm1', '  hi there  ');
    expect(sent.message).toMatchObject({
      roomId: 'm1',
      userId: 'a',
      text: 'hi there',
    });
    const got = await b.next('message');
    expect(got).toEqual({
      v: 1,
      type: 'message',
      message: sent.message,
      profile: { id: 'a', name: 'Ann' },
    });
    // the sender's other tab gets it too
    expect(await nextMessage(a2)).toEqual(sent.message);
    // the sending conn and the outsider got nothing
    await probe(b, a, c);
  });
});

describe('support room', () => {
  test('team agents share unread and read state', async () => {
    await start();
    await server!.createRoom({
      id: 's1',
      kind: 'private',
      members: ['cu'],
      team: 'support',
    });
    const cu = await user('cu');
    const g1 = await user('g1');
    const g2 = await user('g2');
    const sent = await sendText(cu, 's1', 'help');
    // team agents receive it live without opening the room
    expect(await nextMessage(g1)).toEqual(sent.message);
    expect(await nextMessage(g2)).toEqual(sent.message);

    const l1 = await listRooms(g1);
    expect(l1.hasMore).toBe(false);
    expect(l1.rooms).toEqual<RoomSummary[]>([
      {
        room: expect.objectContaining({ id: 's1', teamName: 'Support' }),
        lastMessage: sent.message,
        unread: 1,
      },
    ]);
    expect(l1.profiles).toEqual([{ id: 'cu', name: 'Cust' }]);
    // own message never counts as unread
    expect((await listRooms(cu)).rooms[0]!.unread).toBe(0);

    await ok(
      g1,
      { type: 'read', roomId: 's1', messageId: sent.message.id },
      'read.result',
    );
    expect(await cu.next('read')).toEqual({
      v: 1,
      type: 'read',
      roomId: 's1',
      readerKey: 'team:support',
      messageId: sent.message.id,
    });
    expect(await g2.next('read')).toMatchObject({ readerKey: 'team:support' });
    expect((await listRooms(g2)).rooms[0]!.unread).toBe(0);

    // agent replies count as unread for the customer, not for the team
    const reply = await sendText(g2, 's1', 'on it');
    expect(await nextMessage(cu)).toEqual(reply.message);
    expect((await listRooms(cu)).rooms[0]!.unread).toBe(1);
    expect((await listRooms(g1)).rooms[0]!.unread).toBe(0);
    const opened = await ok(cu, { type: 'open', roomId: 's1' }, 'open.result');
    expect(opened.reads).toEqual([
      { roomId: 's1', readerKey: 'team:support', messageId: sent.message.id },
    ]);
  });

  test('listing skips rooms the authorize hook denies', async () => {
    await start({
      authorize: ({ room, allowed }) => allowed && room.id !== 'hidden',
    });
    await server!.createRoom({ id: 'shown', kind: 'private', members: ['a'] });
    await server!.createRoom({ id: 'hidden', kind: 'private', members: ['a'] });
    const a = await user('a');
    expect((await listRooms(a)).rooms.map((r) => r.room.id)).toEqual(['shown']);
  });

  test('listing pages by 30 with a cursor', async () => {
    await start();
    for (let i = 0; i < 35; i++) {
      await server!.createRoom({ id: `r${i}`, kind: 'private', members: ['a'] });
    }
    const a = await user('a');
    const first = await listRooms(a);
    expect(first.rooms).toHaveLength(30);
    expect(first.hasMore).toBe(true);
    const last = first.rooms[29]!.room;
    const second = await listRooms(a, { at: last.lastMessageAt, id: last.id });
    expect(second.rooms).toHaveLength(5);
    expect(second.hasMore).toBe(false);
    const ids = [...first.rooms, ...second.rooms].map((r) => r.room.id);
    expect(new Set(ids).size).toBe(35);
  });
});

describe('open room', () => {
  test('anyone can open and send; no read state; not listed', async () => {
    await start();
    const a = await user('a');
    const c = await user('c');
    const opened = await ok(c, { type: 'open', roomId: 'lobby' }, 'open.result');
    expect(opened.reads).toEqual([]);
    const sent = await sendText(c, 'lobby', 'hello all');
    expect(await nextMessage(a)).toEqual(sent.message);
    expect(
      await errorCode(c, {
        type: 'read',
        roomId: 'lobby',
        messageId: sent.message.id,
      }),
    ).toBe('invalid');
    expect((await listRooms(c)).rooms).toEqual([]);
  });

  test('sending to an open room needs an open subscription', async () => {
    await start({
      authorize: ({ user: u, room, action, allowed }) =>
        allowed && !(u.id === 'c' && room.id === 'o3' && action === 'join'),
    });
    await server!.createRoom({ id: 'o3', kind: 'open' });
    const a = await user('a');
    const c = await user('c');
    await ok(a, { type: 'open', roomId: 'o3' }, 'open.result');
    expect(await errorCode(c, { type: 'open', roomId: 'o3' })).toBe('forbidden');
    const raw = { type: 'send', roomId: 'o3', text: 'sneaky', tempId: 'sx' };
    expect(await errorCode(c, raw)).toBe('forbidden');
    // a lobby subscriber who never opened o3 is refused too
    const b = await user('b');
    expect(await errorCode(b, { ...raw, tempId: 'sy' })).toBe('forbidden');
    await probe(c, a);
    expect(await none(a, 'message')).toBe(true);
    expect(await storage.getMessages('o3', { limit: 10 })).toEqual([]);
  });

  test('close stops delivery; unknown close is ignored', async () => {
    await start();
    await server!.createRoom({ id: 'o2', kind: 'open' });
    const a = await user('a');
    const c = await user('c');
    await ok(a, { type: 'open', roomId: 'o2' }, 'open.result');
    await ok(c, { type: 'open', roomId: 'o2' }, 'open.result');
    c.send(j({ v: 1, type: 'close', roomId: 'o2' }));
    c.send(j({ v: 1, type: 'close', roomId: 'nope' }));
    // the probe reply proves both closes ran without an error
    await listRooms(c);
    await sendText(a, 'o2', 'gone');
    await probe(a, c);
    expect(await none(c, 'error')).toBe(true);
  });
});

describe('access leaks', () => {
  test('outsiders are forbidden everywhere, unknown rooms not_found', async () => {
    await start();
    await server!.createRoom({ id: 'p', kind: 'private', members: ['a', 'b'] });
    const a = await user('a');
    const c = await user('c');
    const sent = await sendText(a, 'p', 'secret');
    const { id } = sent.message;
    const frames = (roomId: string) => [
      { type: 'open', roomId },
      { type: 'history', roomId, before: id },
      { type: 'catchup', roomId, after: '0' },
      { type: 'send', roomId, text: 'x', tempId: 'z' },
      { type: 'read', roomId, messageId: id },
    ];
    for (const f of frames('p')) expect(await errorCode(c, f)).toBe('forbidden');
    for (const f of frames('nope')) expect(await errorCode(c, f)).toBe('not_found');
    // typing from an outsider goes nowhere
    const b = await user('b');
    await ok(b, { type: 'open', roomId: 'p' }, 'open.result');
    c.send(j({ v: 1, type: 'typing', roomId: 'p' }));
    await probe(c, a, b);
    expect(await none(b, 'typing')).toBe(true);
    expect(await storage.getMessages('p', { limit: 10 })).toHaveLength(1);
  });

  test('after removeMember the live conn stops receiving and is forbidden', async () => {
    await start();
    await server!.createRoom({ id: 'p', kind: 'private', members: ['a', 'b'] });
    const a = await user('a');
    const b = await user('b');
    await ok(b, { type: 'open', roomId: 'p' }, 'open.result');
    await server!.removeMember('p', 'b');
    await sendText(a, 'p', 'after');
    await probe(a, b);
    expect(
      await errorCode(b, { type: 'send', roomId: 'p', text: 'x', tempId: 'z' }),
    ).toBe('forbidden');
    expect(await errorCode(b, { type: 'history', roomId: 'p', before: 'z' })).toBe(
      'forbidden',
    );
    expect(await errorCode(b, { type: 'open', roomId: 'p' })).toBe('forbidden');
  });

  test('a stale subscription is not trusted', async () => {
    let denyB = false;
    await start({
      authorize: ({ user: u, room, allowed }) =>
        allowed && !(denyB && u.id === 'b' && room.id === 'p'),
    });
    await server!.createRoom({ id: 'p', kind: 'private', members: ['a', 'b'] });
    const a = await user('a');
    const b = await user('b');
    await ok(a, { type: 'open', roomId: 'p' }, 'open.result');
    await ok(b, { type: 'open', roomId: 'p' }, 'open.result');
    denyB = true;
    // b is still subscribed, but every access is rechecked
    await sendText(a, 'p', 'hidden');
    a.send(j({ v: 1, type: 'typing', roomId: 'p' }));
    b.send(j({ v: 1, type: 'typing', roomId: 'p' }));
    await probe(a, b);
    await probe(b, a);
    expect(await none(b, 'typing')).toBe(true);
    expect(await none(a, 'typing')).toBe(true);
    expect(await errorCode(b, { type: 'history', roomId: 'p', before: 'z' })).toBe(
      'forbidden',
    );
    expect(await errorCode(b, { type: 'catchup', roomId: 'p', after: '0' })).toBe(
      'forbidden',
    );
  });

  test('authorize can grant a non-member, and its errors fail closed', async () => {
    const onError = jest.fn();
    await start({
      hooks: { onError },
      authorize: ({ user: u, room, allowed }) => {
        if (u.id === 'b' && room.id === 'p') throw new Error('authz');
        return allowed || u.id === 'c';
      },
    });
    await server!.createRoom({ id: 'p', kind: 'private', members: ['a', 'b'] });
    const a = await user('a');
    const b = await user('b');
    const c = await user('c');
    await ok(c, { type: 'open', roomId: 'p' }, 'open.result');
    const sent = await sendText(a, 'p', 'hi');
    expect(await nextMessage(c)).toEqual(sent.message);
    await probe(a, b);
    expect(onError).toHaveBeenCalled();
    expect(await errorCode(b, { type: 'open', roomId: 'p' })).toBe('internal');
  });

  test('history without open is forbidden', async () => {
    await start();
    await server!.createRoom({ id: 'p', kind: 'private', members: ['a'] });
    const a = await user('a');
    expect(await errorCode(a, { type: 'history', roomId: 'p', before: 'z' })).toBe(
      'forbidden',
    );
    expect(await errorCode(a, { type: 'catchup', roomId: 'p', after: '0' })).toBe(
      'forbidden',
    );
  });
});

describe('send', () => {
  test('text rules', async () => {
    await start();
    const a = await user('a');
    const send = (text: string) =>
      errorCode(a, { type: 'send', roomId: 'lobby', text, tempId: `t${++n}` });
    expect(await send('  \n\t ')).toBe('empty');
    expect(await send('x'.repeat(4001))).toBe('too_long');
    expect(
      (await sendText(a, 'lobby', `  ${'x'.repeat(4000)}  `)).message.text,
    ).toBe('x'.repeat(4000));
  });

  test('a max-length message of control characters is accepted', async () => {
    await start();
    const a = await user('a');
    const text = '\u0001'.repeat(4000);
    const sent = await sendText(a, 'lobby', text);
    expect(sent.message.text).toBe(text);
    const stored = await storage.getMessages('lobby', { limit: 1 });
    expect(stored[0]!.text).toBe(text);
  });

  test('maxTextLength option applies after trimming', async () => {
    await start({ maxTextLength: 5 });
    const a = await user('a');
    expect(
      await errorCode(a, {
        type: 'send',
        roomId: 'lobby',
        text: '123456',
        tempId: 'x',
      }),
    ).toBe('too_long');
    expect((await sendText(a, 'lobby', ' 12345 ')).message.text).toBe('12345');
  });

  test('same tempId is stored and broadcast once, across reconnects', async () => {
    await start();
    const a = await user('a');
    const b = await user('b');
    const first = await sendText(a, 'lobby', 'once', 'dup');
    const again = await sendText(a, 'lobby', 'once', 'dup');
    expect(again.message).toEqual(first.message);
    a.terminate();
    const a2 = await user('a');
    expect((await sendText(a2, 'lobby', 'once', 'dup')).message).toEqual(
      first.message,
    );
    expect(await nextMessage(b)).toEqual(first.message);
    await probe(a2, b);
    const stored = await storage.getMessages('lobby', { limit: 10 });
    expect(stored.filter((m) => m.text === 'once')).toHaveLength(1);
  });

  test('concurrent sends with one tempId from two conns save once', async () => {
    // hold both sends at the send check until both have arrived, so they race
    let arrived = 0;
    let release!: () => void;
    const barrier = new Promise<void>((r) => (release = r));
    await start({
      authorize: async ({ room, action, allowed }) => {
        if (room.id === 'lobby' && action === 'send' && ++arrived <= 2) {
          if (arrived === 2) release();
          await barrier;
        }
        return allowed;
      },
    });
    const a1 = await user('a');
    const a2 = await user('a');
    const [x, y] = await Promise.all([
      sendText(a1, 'lobby', 'race', 'same'),
      sendText(a2, 'lobby', 'race', 'same'),
    ]);
    expect(x.message).toEqual(y.message);
    const stored = await storage.getMessages('lobby', { limit: 10 });
    expect(stored.filter((m) => m.text === 'race')).toHaveLength(1);
  });

  test('a failed save is not remembered, so a retry saves', async () => {
    const onError = jest.fn();
    const inner = memoryStorage();
    let fail = true;
    const flaky: ChatStorage = {
      ...inner,
      async saveMessage(m) {
        if (fail) {
          fail = false;
          throw new Error('disk');
        }
        return inner.saveMessage(m);
      },
    };
    await start({ storage: flaky, hooks: { onError } });
    const a = await user('a');
    expect(
      await errorCode(a, { type: 'send', roomId: 'lobby', text: 'x', tempId: 'k' }),
    ).toBe('internal');
    expect(onError).toHaveBeenCalledTimes(1);
    // connection stays usable and the retry goes through
    expect((await sendText(a, 'lobby', 'x', 'k')).message.text).toBe('x');
    expect(await inner.getMessages('lobby', { limit: 10 })).toHaveLength(1);
  });

  test('11th message within the window is rate limited', async () => {
    let t = 0;
    ({ server } = await startCore(base({}), createHandlers({ now: () => t })));
    await server.createRoom({ id: 'lobby', kind: 'open' });
    const a = await user('a');
    const a2 = await user('a');
    // user() did not send, so the full budget is left
    for (let i = 0; i < 10; i++) await sendText(a, 'lobby', `m${i}`);
    // limits are per user, so another tab shares the budget
    expect(
      await errorCode(a2, {
        type: 'send',
        roomId: 'lobby',
        text: 'x',
        tempId: 'tab',
      }),
    ).toBe('rate_limited');
    t = 9999;
    expect(
      await errorCode(a, {
        type: 'send',
        roomId: 'lobby',
        text: 'x',
        tempId: 'over',
      }),
    ).toBe('rate_limited');
    t = 10000;
    await sendText(a, 'lobby', 'again');
    await sendText(a2, 'lobby', 'other tab');
  });

  test('rateLimit option is used', async () => {
    await start({ rateLimit: { messages: 1, perMs: 60000 } });
    const a = await user('a');
    await sendText(a, 'lobby', 'one');
    expect(
      await errorCode(a, { type: 'send', roomId: 'lobby', text: 'x', tempId: 'y' }),
    ).toBe('rate_limited');
  });

  test('onMessage gets offline members; open rooms get none', async () => {
    const events: Array<{ message: Message; offlineUserIds: string[]; id: string }> =
      [];
    let resolve!: () => void;
    let done = new Promise<void>((r) => (resolve = r));
    await start({
      hooks: {
        onMessage: ({ message, room, offlineUserIds }) => {
          events.push({ message, offlineUserIds, id: room.id });
          resolve();
        },
      },
    });
    await server!.createRoom({ id: 'p', kind: 'private', members: ['a', 'b', 'c'] });
    const a = await user('a');
    await user('b');
    const sent = await sendText(a, 'p', 'hi');
    await done;
    expect(events).toEqual([
      { message: sent.message, offlineUserIds: ['c'], id: 'p' },
    ]);
    done = new Promise<void>((r) => (resolve = r));
    await sendText(a, 'lobby', 'hey');
    await done;
    expect(events[1]).toMatchObject({ offlineUserIds: [], id: 'lobby' });
  });

  test('a throwing onMessage does not affect the sender', async () => {
    let resolve!: () => void;
    const reported = new Promise<void>((r) => (resolve = r));
    const onError = jest.fn(() => resolve());
    await start({
      hooks: {
        onMessage: () => {
          throw new Error('hook');
        },
        onError,
      },
    });
    const a = await user('a');
    expect((await sendText(a, 'lobby', 'fine')).message.text).toBe('fine');
    await reported;
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'hook' }),
    );
  });
});

describe('history and catchup', () => {
  test('paging 120 messages returns all, no dupes; catchup is oldest-first', async () => {
    await start();
    await server!.createRoom({ id: 'p', kind: 'private', members: ['a'] });
    const all: Message[] = [];
    for (let i = 0; i < 120; i++)
      all.push(await server!.sendSystemMessage('p', `m${i}`));
    const a = await user('a');
    const opened = await ok(a, { type: 'open', roomId: 'p' }, 'open.result');
    expect(opened.messages).toHaveLength(50);
    expect(opened.hasMore).toBe(true);
    expect(opened.profiles).toEqual(
      expect.arrayContaining([{ id: 'system' }, { id: 'a', name: 'Ann' }]),
    );
    let got = opened.messages;
    let { hasMore } = opened;
    while (hasMore) {
      const page = await ok(
        a,
        { type: 'history', roomId: 'p', before: got[0]!.id },
        'history.result',
      );
      expect(page.messages.length).toBeLessThanOrEqual(50);
      got = [...page.messages, ...got];
      ({ hasMore } = page);
    }
    expect(got).toEqual(all);

    const caught = await ok(
      a,
      { type: 'catchup', roomId: 'p', after: all[99]!.id },
      'catchup.result',
    );
    expect(caught.messages).toEqual(all.slice(100));
    expect(caught.profiles).toEqual([{ id: 'system' }]);
    const capped = await ok(
      a,
      { type: 'catchup', roomId: 'p', after: all[0]!.id },
      'catchup.result',
    );
    expect(capped.messages).toEqual(all.slice(1, 51));
  });
});

describe('profiles', () => {
  test('message frames carry the sender profile, avatar included', async () => {
    await start();
    const a = await user('a');
    const d = await user('d');
    const sent = await sendText(d, 'lobby', 'hi');
    expect(await a.next('message')).toEqual({
      v: 1,
      type: 'message',
      message: sent.message,
      profile: { id: 'd', avatarUrl: 'https://img/d.png' },
    });
  });

  test('malformed resolveUsers results are ignored', async () => {
    let result: unknown = 'nope';
    await start({ resolveUsers: () => result as never });
    await server!.createRoom({ id: 'p', kind: 'private', members: ['a', 'ghost'] });
    const a = await user('a');
    const open = () => ok(a, { type: 'open', roomId: 'p' }, 'open.result');
    expect((await open()).profiles).toEqual([{ id: 'a', name: 'Ann' }]);
    result = [null, 'x', { id: 'ghost', name: 5, avatarUrl: 'u' }];
    expect((await open()).profiles).toEqual([
      { id: 'a', name: 'Ann' },
      { id: 'ghost', avatarUrl: 'u' },
    ]);
  });

  test('resolveUsers is asked only for unknown ids and results are saved', async () => {
    const resolveUsers = jest.fn(async (ids: string[]) =>
      ids.includes('ghost')
        ? [{ id: 'ghost', name: 'G' }, { id: 'stranger' }, { bogus: 1 } as never]
        : [],
    );
    await start({ resolveUsers });
    await server!.createRoom({
      id: 'p',
      kind: 'private',
      members: ['a', 'ghost', 'ghost2'],
    });
    const a = await user('a');
    const first = await ok(a, { type: 'open', roomId: 'p' }, 'open.result');
    expect(resolveUsers).toHaveBeenLastCalledWith(['ghost', 'ghost2']);
    expect(first.profiles).toEqual([
      { id: 'a', name: 'Ann' },
      { id: 'ghost', name: 'G' },
    ]);
    await ok(a, { type: 'open', roomId: 'p' }, 'open.result');
    expect(resolveUsers).toHaveBeenLastCalledWith(['ghost2']);
    expect(await storage.getProfiles(['ghost', 'stranger'])).toEqual([
      { id: 'ghost', name: 'G' },
    ]);
  });

  test('resolveUsers failure omits profiles and reports', async () => {
    const onError = jest.fn();
    await start({
      hooks: { onError },
      resolveUsers: () => {
        throw new Error('directory down');
      },
    });
    await server!.createRoom({ id: 'p', kind: 'private', members: ['a', 'ghost'] });
    const a = await user('a');
    const opened = await ok(a, { type: 'open', roomId: 'p' }, 'open.result');
    expect(opened.profiles).toEqual([{ id: 'a', name: 'Ann' }]);
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe('system messages', () => {
  test('reach members live and never count as unread', async () => {
    await start();
    await server!.createRoom({ id: 'p', kind: 'private', members: ['a', 'b'] });
    const b = await user('b');
    const m = await server!.sendSystemMessage('p', 'order shipped');
    expect(await b.next('message')).toEqual({
      v: 1,
      type: 'message',
      message: m,
      profile: { id: 'system' },
    });
    expect(m.userId).toBe('system');
    const listed = await listRooms(b);
    expect(listed.rooms[0]).toMatchObject({ lastMessage: m, unread: 0 });
    expect(listed.profiles).toEqual(
      expect.arrayContaining([{ id: 'system' }, { id: 'b', name: 'Bob' }]),
    );
  });
});

describe('typing', () => {
  test('goes to other subscribers only, at most once per second per conn', async () => {
    let t = 0;
    const core = await startCore(base({}), createHandlers({ now: () => t }));
    ({ server } = core);
    await server.createRoom({ id: 'lobby', kind: 'open' });
    await server.createRoom({ id: 'p', kind: 'private', members: ['a', 'b'] });
    const a = await user('a');
    const b = await user('b');
    const c = await user('c');
    const typing = (ws: TestSocket, roomId: string) =>
      ws.send(j({ v: 1, type: 'typing', roomId }));
    // frames on one conn run in order, so a reply means earlier typing frames ran
    const flush = (ws: TestSocket) => listRooms(ws);
    // not subscribed yet: dropped without using the budget
    typing(a, 'p');
    await ok(a, { type: 'open', roomId: 'p' }, 'open.result');
    await ok(b, { type: 'open', roomId: 'p' }, 'open.result');
    typing(a, 'p');
    typing(a, 'p');
    await flush(a);
    expect(await b.next('typing')).toEqual({
      v: 1,
      type: 'typing',
      roomId: 'p',
      userId: 'a',
    });
    t = 999;
    typing(a, 'p');
    await flush(a);
    t = 1000;
    typing(a, 'p');
    await flush(a);
    expect(await b.next('typing')).toMatchObject({ userId: 'a' });
    await probe(a, b, c);
    expect(await none(b, 'typing')).toBe(true);
    expect(await none(a, 'typing')).toBe(true);
    expect(await none(c, 'typing')).toBe(true);
    // a room that vanished under a subscription drops typing silently
    for (const conn of core.ctx.connections.get('a')!)
      conn.subscriptions.add('gone');
    t = 5000;
    typing(a, 'gone');
    await flush(a);
    expect(await none(a, 'error')).toBe(true);
  });
});

describe('read', () => {
  test('must target a message in that room; storage keeps the newest', async () => {
    await start();
    await server!.createRoom({ id: 'p', kind: 'private', members: ['a', 'b'] });
    await server!.createRoom({ id: 'q', kind: 'private', members: ['a', 'b'] });
    const a = await user('a');
    const b = await user('b');
    const m1 = await sendText(a, 'p', 'one');
    const m2 = await sendText(a, 'p', 'two');
    const other = await sendText(a, 'q', 'elsewhere');
    expect(
      await errorCode(b, { type: 'read', roomId: 'p', messageId: other.message.id }),
    ).toBe('not_found');
    expect(
      await errorCode(b, { type: 'read', roomId: 'p', messageId: 'zzzz' }),
    ).toBe('not_found');
    await ok(
      b,
      { type: 'read', roomId: 'p', messageId: m2.message.id },
      'read.result',
    );
    await ok(
      b,
      { type: 'read', roomId: 'p', messageId: m1.message.id },
      'read.result',
    );
    expect(await storage.getReads('p')).toEqual([
      { roomId: 'p', readerKey: 'b', messageId: m2.message.id },
    ]);
    expect(await a.next('read')).toMatchObject({
      readerKey: 'b',
      messageId: m2.message.id,
    });
  });

  test('works against sqlite storage', async () => {
    const sqlite = sqliteStorage();
    try {
      await start({ storage: sqlite });
      await server!.createRoom({ id: 'p', kind: 'private', members: ['a', 'b'] });
      const a = await user('a');
      const b = await user('b');
      const m = await sendText(a, 'p', 'one');
      await sendText(a, 'p', 'two');
      await ok(
        b,
        { type: 'read', roomId: 'p', messageId: m.message.id },
        'read.result',
      );
      expect(
        await errorCode(b, { type: 'read', roomId: 'p', messageId: 'zz' }),
      ).toBe('not_found');
      expect((await listRooms(b)).rooms[0]!.unread).toBe(1);
    } finally {
      await server?.close();
      server = undefined;
      await sqlite.close?.();
    }
  });
});

describe('closed connections', () => {
  test('an open finishing after disconnect does not subscribe the dead conn', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let seen: Conn | undefined;
    let finished!: () => void;
    const done = new Promise<void>((r) => (finished = r));
    let gone!: () => void;
    const disconnected = new Promise<void>((r) => (gone = r));
    let gated = false;
    ({ server } = await startCore(
      base({
        authorize: async ({ room, allowed }) => {
          if (room.id === 'slow' && !gated) {
            gated = true;
            await gate;
          }
          return allowed;
        },
      }),
      (ctx) => {
        const h = createHandlers()(ctx);
        return {
          onFrame: async (c, f) => {
            seen = c;
            await h.onFrame(c, f);
            finished();
          },
          onDisconnect: () => gone(),
        };
      },
    ));
    await server.createRoom({ id: 'slow', kind: 'private', members: ['a'] });
    const a = await connect(server, 'a');
    sockets.push(a);
    await a.next('ready');
    a.send(j({ v: 1, type: 'open', reqId: 'x', roomId: 'slow' }));
    while (!gated) await new Promise((r) => setImmediate(r));
    a.terminate();
    await disconnected;
    release();
    await done;
    expect(seen!.subscriptions.size).toBe(0);
  });
});
