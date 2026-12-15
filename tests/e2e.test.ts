import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';

import { createChatClient } from '../src/client/chat-client.js';
import type { ChatClient } from '../src/client/chat-client.js';
import type { RoomHandle } from '../src/client/room.js';
import { createServerCore } from '../src/server/chat-server.js';
import type { ChatServer, ServerContext } from '../src/server/chat-server.js';
import { createHandlers } from '../src/server/handlers.js';
import { memoryStorage } from '../src/server/storage/memory.js';
import { sqliteStorage } from '../src/server/storage/sqlite.js';
import type { ChatStorage } from '../src/server/storage/types.js';
import type { ChatUser } from '../src/shared/types.js';

const people: Record<string, ChatUser> = {};
const person = (id: string, teams?: string[]): ChatUser => {
  const u: ChatUser = { id, name: id };
  if (teams) u.teams = teams;
  return (people[`t-${id}`] = u);
};
person('buyer');
person('seller');
person('customer');
person('agent1', ['support']);
person('agent2', ['support']);
for (let i = 0; i < 20; i++) person(`u${i}`);

async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((r) => setImmediate(r));
  }
}

// confirmed messages only; optimistic pending ones carry a tempId
const texts = (h: RoomHandle) =>
  h.messages.filter((m) => !('tempId' in m)).map((m) => m.text);

describe.each(['memory', 'sqlite'] as const)('e2e (%s storage)', (kind) => {
  let dir: string;
  let file: string;
  let storage: ChatStorage;
  let server: ChatServer;
  let ctx: ServerContext;
  let clients: ChatClient[];

  const makeStorage = () =>
    kind === 'memory' ? memoryStorage() : sqliteStorage({ file });

  async function start(): Promise<void> {
    const core = createServerCore(
      {
        port: 0,
        authenticate: (t) => people[t] ?? null,
        storage,
        teams: { support: { name: 'Support' } },
      },
      createHandlers(),
    );
    ({ server, ctx } = core);
    await server.listening();
  }

  // raw message frames per text, counted before the room handle dedupes
  function countFrames(c: ChatClient): Map<string, number> {
    const counts = new Map<string, number>();
    c.onFrame((f) => {
      if (f.type !== 'message') return;
      const { text } = (f as unknown as { message: { text: string } }).message;
      counts.set(text, (counts.get(text) ?? 0) + 1);
    });
    return counts;
  }

  async function client(userId: string, delayMs = 10): Promise<ChatClient> {
    const c = createChatClient({
      url: `ws://127.0.0.1:${server.address()!.port}/chat`,
      token: `t-${userId}`,
      WebSocket: WebSocket as unknown as typeof globalThis.WebSocket,
      reconnect: { minDelayMs: delayMs, maxDelayMs: delayMs },
    });
    clients.push(c);
    await c.connect();
    return c;
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'chat-e2e-'));
    file = join(dir, 'chat.db');
    clients = [];
    storage = makeStorage();
    await start();
  });

  afterEach(async () => {
    clients.forEach((c) => c.close());
    await server.close();
    await storage.close?.();
    rmSync(dir, { recursive: true, force: true });
  });

  it('a max-length message of escaped characters sends without a reconnect', async () => {
    await server.createRoom({ id: 'lobby', kind: 'open' });
    const c = await client('buyer');
    const statuses: string[] = [];
    c.on('status', (s) => statuses.push(s));
    const h = await c.openRoom('lobby');
    const text = '\u0001'.repeat(4000);
    h.send(text);
    await waitFor(() => texts(h).length === 1);
    expect(texts(h)).toEqual([text]);
    // an oversized frame is answered with an error, the socket stays up
    await expect(
      c.request({
        type: 'send',
        roomId: 'lobby',
        text: 'x'.repeat(40000),
        tempId: 'z',
      }),
    ).rejects.toMatchObject({ code: 'too_long' });
    expect(c.status).toBe('open');
    expect(statuses).toEqual([]);
  });

  it('marketplace conversation with read state', async () => {
    const { room } = await server.createRoom({
      kind: 'private',
      members: ['buyer', 'seller'],
    });
    const buyer = await client('buyer');
    const seller = await client('seller');
    const b = await buyer.openRoom(room.id);
    const s = await seller.openRoom(room.id);

    b.send('is it available?');
    await waitFor(() => texts(s).length === 1);
    s.send('yes');
    await waitFor(() => texts(b).length === 2);
    b.send('great, buying');
    await waitFor(() => texts(s).length === 3 && texts(b).length === 3);

    const order = ['is it available?', 'yes', 'great, buying'];
    expect(texts(b)).toEqual(order);
    expect(texts(s)).toEqual(order);
    expect(b.messages.map((m) => m.id)).toEqual(s.messages.map((m) => m.id));
    expect(b.messages).toHaveLength(3);

    const before = await seller.listRooms();
    expect(before.rooms[0]!.unread).toBe(2);

    s.markRead();
    await waitFor(() => s.unread() === 0);
    await waitFor(() => b.reads.some((r) => r.readerKey === 'seller'));
    const after = await seller.listRooms();
    expect(after.rooms[0]!.unread).toBe(0);
    expect(b.reads.find((r) => r.readerKey === 'seller')!.messageId).toBe(
      b.messages[2]!.id,
    );
  });

  it('support room: team inbox and seen-by', async () => {
    const { room } = await server.createRoom({
      kind: 'private',
      members: ['customer'],
      team: 'support',
    });
    const customer = await client('customer');
    const a1 = await client('agent1');
    const a2 = await client('agent2');

    expect((await a1.listRooms()).rooms.map((r) => r.room.id)).toContain(room.id);
    expect((await a1.listRooms()).rooms[0]!.room.teamName).toBe('Support');

    const c = await customer.openRoom(room.id);
    const h1 = await a1.openRoom(room.id);
    const h2 = await a2.openRoom(room.id);

    c.send('help me');
    await waitFor(() => texts(h1).length === 1 && texts(h2).length === 1);
    expect((await a2.listRooms()).rooms[0]!.unread).toBe(1);

    h1.markRead();
    await waitFor(() => h2.reads.some((r) => r.readerKey === 'team:support'));
    await waitFor(() => c.reads.some((r) => r.readerKey === 'team:support'));
    expect(h2.unread()).toBe(0);
    expect(h2.reads.find((r) => r.readerKey === 'team:support')!.messageId).toBe(
      h2.messages[0]!.id,
    );
    expect((await a2.listRooms()).rooms[0]!.unread).toBe(0);

    h2.send('on it');
    await waitFor(() => texts(c).length === 2 && texts(h1).length === 2);
    expect(texts(c)).toEqual(['help me', 'on it']);
  });

  it('open room with 20 clients delivers exactly once to the others', async () => {
    const { room } = await server.createRoom({ kind: 'open' });
    const handles: RoomHandle[] = [];
    const frames: Array<Map<string, number>> = [];
    for (let i = 0; i < 20; i++) {
      const c = await client(`u${i}`);
      frames.push(countFrames(c));
      handles.push(await c.openRoom(room.id));
    }
    handles[0]!.send('hello everyone');
    await waitFor(() => handles.every((h) => texts(h).length === 1));
    // per-socket ordering: a duplicate of the first would arrive before the probe
    handles[1]!.send('probe');
    await waitFor(() => handles.every((h) => texts(h).length === 2));
    frames.forEach((f, i) => {
      expect(f.get('hello everyone') ?? 0).toBe(i === 0 ? 0 : 1);
      expect(f.get('probe') ?? 0).toBe(i === 1 ? 0 : 1);
    });
    for (const h of handles) expect(texts(h)).toEqual(['hello everyone', 'probe']);
  });

  it('sends made while disconnected arrive once, in order, after reconnect', async () => {
    const { room } = await server.createRoom({
      kind: 'private',
      members: ['buyer', 'seller'],
    });
    const buyer = await client('buyer', 300);
    const seller = await client('seller');
    const sellerFrames = countFrames(seller);
    const b = await buyer.openRoom(room.id);
    const s = await seller.openRoom(room.id);

    b.send('one');
    await waitFor(() => texts(s).length === 1);

    const statuses: string[] = [];
    buyer.on('status', (st) => statuses.push(st));
    const live = [...(ctx.connections.get('buyer') ?? [])];
    expect(live.length).toBeGreaterThan(0);
    live.forEach((conn) => conn.ws.terminate());
    await waitFor(() => statuses.includes('reconnecting'));

    expect(buyer.status).not.toBe('open');
    const offline = b.send('offline from buyer');
    expect(offline.status).toBe('sending');
    s.send('from seller meanwhile');

    await waitFor(() => texts(b).length === 3 && texts(s).length === 3);
    expect(texts(b).sort()).toEqual(
      ['from seller meanwhile', 'offline from buyer', 'one'].sort(),
    );
    expect(texts(b)).toEqual(texts(s));
    expect(sellerFrames.get('offline from buyer')).toBe(1);
    const ids = b.messages.map((m) => m.id);
    expect(ids).toEqual([...ids].sort());
    expect(new Set(ids).size).toBe(3);
    expect(b.messages).toHaveLength(3);
    expect(s.messages).toHaveLength(3);
  });

  if (kind === 'sqlite') {
    it('history survives a server restart on the same file', async () => {
      const { room } = await server.createRoom({
        id: 'persist',
        kind: 'private',
        members: ['buyer', 'seller'],
      });
      const buyer = await client('buyer');
      const b = await buyer.openRoom(room.id);
      b.send('remember me');
      await waitFor(() => b.messages.length === 1 && !('tempId' in b.messages[0]!));
      clients.splice(0).forEach((c) => c.close());
      await server.close();
      await storage.close?.();

      storage = makeStorage();
      await start();
      const seller = await client('seller');
      const s = await seller.openRoom('persist');
      expect(texts(s)).toEqual(['remember me']);
      expect((await seller.listRooms()).rooms[0]!.unread).toBe(1);
    });
  }
});
