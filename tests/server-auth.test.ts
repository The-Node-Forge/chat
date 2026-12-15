import http from 'node:http';
import WebSocket from 'ws';

import { ChatError, createChatServer } from '../src/server/chat-server.js';
import type {
  ChatServer,
  ChatServerOptions,
  HandlerFactory,
  ServerContext,
} from '../src/server/chat-server.js';
import { MAX_FRAME_BYTES, MAX_SOCKET_BYTES } from '../src/shared/protocol.js';
import { memoryStorage } from '../src/server/storage/memory.js';
import { connect, rawConnect, startCore, startServer } from './helpers.js';
import type { TestSocket } from './helpers.js';

const open = (ws: WebSocket) =>
  new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

const j = (o: unknown) => JSON.stringify(o);

let server: ChatServer | undefined;
let sockets: WebSocket[] = [];
const start = async (opts: Partial<ChatServerOptions> = {}) =>
  (server = await startServer(opts));
const conn = async (token: string, headers?: Record<string, string>) => {
  const ws = await connect(server!, token, headers);
  sockets.push(ws);
  return ws;
};
let ctx: ServerContext;
const startCtx = async (
  opts: Partial<ChatServerOptions> = {},
  factory?: HandlerFactory,
) => {
  ({ server, ctx } = await startCore(opts, factory));
};
const raw = async () => {
  const ws = rawConnect(server!);
  sockets.push(ws);
  await open(ws);
  return ws;
};

afterEach(async () => {
  sockets.forEach((s) => s.terminate());
  sockets = [];
  await server?.close();
  server = undefined;
});

describe('handshake', () => {
  test('valid token gets ready and profile is stored', async () => {
    const storage = memoryStorage();
    await start({ storage });
    const ws = await conn('ta');
    const f = await ws.next('ready');
    expect(f).toEqual({
      v: 1,
      type: 'ready',
      user: { id: 'a', name: 'Ann', teams: ['support'] },
    });
    expect(await storage.getProfiles(['a'])).toEqual([{ id: 'a', name: 'Ann' }]);
  });

  test('authenticate result is sanitized', async () => {
    await start({
      authenticate: () =>
        ({ id: 'z', name: 5, avatarUrl: 'u', teams: [1], extra: 'x' }) as never,
    });
    const ws = await conn('t');
    const f = await ws.next('ready');
    expect(f).toEqual({ v: 1, type: 'ready', user: { id: 'z', avatarUrl: 'u' } });
  });

  test.each([
    [null],
    ['str'],
    [{ id: '' }],
    [{ id: 5 }],
    [{ id: 'x'.repeat(201) }],
    [{ id: 'system' }],
    [{ id: 'team:support' }],
  ])('invalid authenticate result %p closes 4001', async (result) => {
    await start({ authenticate: () => result as never });
    const ws = await conn('t');
    expect(await ws.closed).toBe(4001);
  });

  test('null user closes 4001', async () => {
    await start();
    const ws = await conn('nope');
    expect(await ws.closed).toBe(4001);
  });

  test('empty token closes 4001 without calling authenticate', async () => {
    const authenticate = jest.fn();
    await start({ authenticate });
    const ws = await conn('');
    expect(await ws.closed).toBe(4001);
    expect(authenticate).not.toHaveBeenCalled();
  });

  test('authenticate throwing closes 4001, reports, server survives', async () => {
    const onError = jest.fn();
    let n = 0;
    await start({
      authenticate: (t) => {
        if (n++ === 0) throw new Error('boom');
        return { id: t };
      },
      hooks: { onError },
    });
    const bad = await conn('x');
    expect(await bad.closed).toBe(4001);
    expect(onError).toHaveBeenCalledTimes(1);
    const good = await conn('y');
    await good.next('ready');
  });

  test('a throwing onError is swallowed', async () => {
    await start({
      authenticate: () => {
        throw new Error('boom');
      },
      hooks: {
        onError: () => {
          throw new Error('again');
        },
      },
    });
    const ws = await conn('x');
    expect(await ws.closed).toBe(4001);
  });

  test('storage failure during auth closes 1011', async () => {
    const storage = memoryStorage();
    storage.saveProfiles = async () => {
      throw new Error('disk');
    };
    const onError = jest.fn();
    await start({ storage, hooks: { onError } });
    const ws = await conn('ta');
    expect(await ws.closed).toBe(1011);
    expect(onError).toHaveBeenCalled();
  });

  test('no auth frame closes 4002', async () => {
    await start({ authTimeoutMs: 50 });
    const ws = await raw();
    expect(await ws.closed).toBe(4002);
  });

  test('client closing during authenticate registers nothing', async () => {
    let release!: () => void;
    await startCtx({
      authenticate: () =>
        new Promise((resolve) => {
          release = () => resolve({ id: 'a' });
        }),
    });
    const ws = await conn('t');
    await new Promise((r) => setTimeout(r, 30));
    ws.close();
    await ws.closed;
    release();
    await new Promise((r) => setTimeout(r, 30));
    expect(ctx.connections.size).toBe(0);
  });

  test('successful auth cancels the auth timeout', async () => {
    await start({ authTimeoutMs: 50 });
    const ws = await conn('ta');
    await ws.next('ready');
    await new Promise((r) => setTimeout(r, 120));
    expect(ws.readyState).toBe(WebSocket.OPEN);
  });

  test.each([
    ['rooms frame', j({ v: 1, type: 'rooms', reqId: 'r' })],
    ['garbage', 'not json'],
    ['bad version', j({ v: 2, type: 'auth', token: 'ta' })],
  ])('%s before auth closes 4001', async (_n, frame) => {
    await start();
    const ws = await raw();
    ws.send(frame);
    expect(await ws.closed).toBe(4001);
  });

  test('binary frame before auth closes 4001', async () => {
    await start();
    const ws = await raw();
    ws.send(Buffer.from([1, 2, 3]));
    expect(await ws.closed).toBe(4001);
  });

  test('frame while authenticating closes 4001', async () => {
    await start({
      authenticate: () =>
        new Promise((resolve) => setTimeout(() => resolve({ id: 'a' }), 100)),
    });
    const ws = await raw();
    ws.send(j({ v: 1, type: 'auth', token: 't' }));
    ws.send(j({ v: 1, type: 'auth', token: 't' }));
    expect(await ws.closed).toBe(4001);
  });
});

describe('after auth', () => {
  test('second auth replies invalid', async () => {
    await start();
    const ws = await conn('ta');
    await ws.next('ready');
    ws.send(j({ v: 1, type: 'auth', token: 'ta' }));
    expect(await ws.next('error')).toMatchObject({ code: 'invalid' });
  });

  test('bad frames reply error with reqId and keep the connection open', async () => {
    await start();
    const ws = await conn('ta');
    await ws.next('ready');
    ws.send('nope');
    expect(await ws.next('error')).toMatchObject({ code: 'invalid' });
    ws.send(j({ v: 1, type: 'open', reqId: 'q1' }));
    expect(await ws.next('error')).toMatchObject({ code: 'invalid', reqId: 'q1' });
    ws.send(
      j({
        v: 1,
        type: 'send',
        reqId: 'q2',
        roomId: 'r',
        text: 'x'.repeat(4001),
        tempId: 't',
      }),
    );
    expect(await ws.next('error')).toMatchObject({ code: 'too_long', reqId: 'q2' });
    ws.send(Buffer.from([1]));
    expect(await ws.next('error')).toMatchObject({ code: 'invalid' });
  });

  test('core replies with whatever the handler factory sends', async () => {
    await startCtx();
    const ws = await conn('ta');
    await ws.next('ready');
    ws.send(j({ v: 1, type: 'rooms', reqId: 'q' }));
    expect(await ws.next('error')).toMatchObject({ code: 'invalid' });
    ws.send(j({ v: 1, type: 'typing', roomId: 'r' }));
    expect(await ws.next('error')).toMatchObject({ code: 'invalid' });
  });

  test('handler errors map to error frames and do not break the chain', async () => {
    const onError = jest.fn();
    await startCtx(
      { authenticate: () => ({ id: 'a' }), hooks: { onError } },
      () => ({
        async onFrame(_conn, frame) {
          if (frame.type === 'typing') throw new ChatError('forbidden', 'no');
          throw new Error('bug');
        },
      }),
    );
    const ws = await conn('t');
    await ws.next('ready');
    ws.send(j({ v: 1, type: 'typing', roomId: 'r' }));
    ws.send(j({ v: 1, type: 'rooms', reqId: 'q' }));
    expect(await ws.next('error')).toMatchObject({ code: 'forbidden' });
    expect(await ws.next('error')).toMatchObject({ code: 'internal', reqId: 'q' });
    expect(onError).toHaveBeenCalledTimes(1);
  });

  test('frames on one connection are processed in order', async () => {
    const seen: string[] = [];
    await startCtx({}, () => ({
      async onFrame(_conn, frame) {
        if (frame.type === 'open') {
          await new Promise((r) => setTimeout(r, 40));
        }
        seen.push(frame.type);
      },
    }));
    const ws = await conn('ta');
    await ws.next('ready');
    ws.send(j({ v: 1, type: 'open', reqId: 'q', roomId: 'r' }));
    ws.send(j({ v: 1, type: 'close', roomId: 'r' }));
    await new Promise((r) => setTimeout(r, 120));
    expect(seen).toEqual(['open', 'close']);
  });

  test('onDisconnect fires for authenticated connections only', async () => {
    const gone: string[] = [];
    const onError = jest.fn();
    let throwNext = false;
    await startCtx({ hooks: { onError } }, () => ({
      async onFrame() {},
      onDisconnect(c) {
        gone.push(c.user.id);
        if (throwNext) throw new Error('x');
      },
    }));
    const unauth = await raw();
    unauth.close();
    await unauth.closed;
    const ws = await conn('ta');
    await ws.next('ready');
    ws.close();
    await ws.closed;
    await new Promise((r) => setTimeout(r, 30));
    throwNext = true;
    const ws2 = await conn('tb');
    await ws2.next('ready');
    ws2.close();
    await ws2.closed;
    await new Promise((r) => setTimeout(r, 30));
    expect(gone).toEqual(['a', 'b']);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  test('a frame over the frame limit gets a too_long reply, not a close', async () => {
    await start();
    const ws = await conn('ta');
    await ws.next('ready');
    ws.send(
      j({ v: 1, type: 'rooms', reqId: 'r1', pad: 'x'.repeat(MAX_FRAME_BYTES) }),
    );
    const err = await ws.next('error');
    expect(err).toMatchObject({ code: 'too_long', reqId: 'r1' });
    ws.send(j({ v: 1, type: 'rooms', reqId: 'r2' }));
    await ws.next('rooms.result');
  });

  test('a frame over the socket limit closes 1009 and server stays up', async () => {
    await start();
    const big = await conn('ta');
    await big.next('ready');
    big.send('x'.repeat(MAX_SOCKET_BYTES + 10));
    expect(await big.closed).toBe(1009);
    const ok = await conn('tb');
    await ok.next('ready');
  });
});

describe('upgrade', () => {
  test('origins allow list', async () => {
    await start({ origins: ['https://a.com'] });
    await expect(conn('ta', { Origin: 'https://b.com' })).rejects.toThrow(
      'http 403',
    );
    const noOrigin = await conn('tb');
    await noOrigin.next('ready');
    const ok = await conn('ta', { Origin: 'https://a.com' });
    await ok.next('ready');
  });

  test('other paths are ignored in port mode', async () => {
    await start();
    const ws = new WebSocket(`ws://127.0.0.1:${server!.address()!.port}/other`);
    ws.on('error', () => undefined);
    const closed = new Promise((r) => ws.on('close', r));
    await closed;
  });

  test('custom path', async () => {
    await start({ path: '/ws' });
    const { port } = server!.address()!;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    sockets.push(ws);
    await open(ws);
  });

  test('server mode leaves other paths to the developer and close detaches', async () => {
    const http1 = http.createServer();
    const mine: string[] = [];
    http1.on('upgrade', (req, socket) => {
      if (req.url === '/mine') {
        mine.push(req.url);
        socket.destroy();
      }
    });
    await new Promise<void>((r) => http1.listen(0, r));
    const chat = createChatServer({
      server: http1,
      authenticate: (t) => ({ id: t }),
    });
    try {
      expect(chat.address()).not.toBeNull();
      const { port } = http1.address() as { port: number };
      const mineWs = new WebSocket(`ws://127.0.0.1:${port}/mine`);
      mineWs.on('error', () => undefined);
      await new Promise((r) => mineWs.on('close', r));
      expect(mine).toEqual(['/mine']);

      const ws = new WebSocket(`ws://127.0.0.1:${port}/chat`);
      await open(ws);
      ws.send(j({ v: 1, type: 'auth', token: 'u' }));
      await new Promise((r) => ws.once('message', r));
      expect(http1.listenerCount('upgrade')).toBe(2);
      // listen first: the close can land before chat.close() resolves
      const wsClosed = new Promise((r) => ws.once('close', r));
      await chat.close();
      await wsClosed;
      expect(http1.listenerCount('upgrade')).toBe(1);
      expect(http1.listening).toBe(true);
    } finally {
      http1.closeAllConnections();
      await new Promise((r) => http1.close(r));
    }
  });

  test('server mode drops other paths only when it is the sole upgrade listener', async () => {
    const http1 = http.createServer();
    await new Promise<void>((r) => http1.listen(0, r));
    const chat = createChatServer({ server: http1, authenticate: () => null });
    try {
      const { port } = http1.address() as { port: number };
      const ws = new WebSocket(`ws://127.0.0.1:${port}/other`);
      ws.on('error', () => undefined);
      await new Promise((r) => ws.on('close', r));
    } finally {
      await chat.close();
      http1.closeAllConnections();
      await new Promise((r) => http1.close(r));
    }
  });

  test('needs server or port', () => {
    expect(() => createChatServer({ authenticate: () => null })).toThrow(TypeError);
  });

  test('listen failure rejects listening and reports', async () => {
    await start();
    const onError = jest.fn();
    const clash = createChatServer({
      port: server!.address()!.port,
      authenticate: () => null,
      hooks: { onError },
    });
    await expect(clash.listening()).rejects.toThrow();
    expect(onError).toHaveBeenCalled();
    await clash.close();
  });
});

describe('close', () => {
  test('closes open sockets, idempotent, port mode stops listening', async () => {
    await start();
    const ws = await conn('ta');
    await ws.next('ready');
    const { port } = server!.address()!;
    const p = server!.close();
    expect(server!.close()).toBe(p);
    await p;
    expect(await ws.closed).toBe(1001);
    const late = new WebSocket(`ws://127.0.0.1:${port}/chat`);
    late.on('error', () => undefined);
    await new Promise((r) => late.on('close', r));
  });

  test('terminates a client that never answers the close', async () => {
    await start();
    const ws = await conn('ta');
    await ws.next('ready');
    ws.pong = () => undefined;
    (
      ws as unknown as { _receiver: { removeAllListeners(): void } }
    )._receiver.removeAllListeners();
    await server!.close();
  });
});

describe('room api', () => {
  test('createRoom generates ids, dedupes members, fires hook once', async () => {
    const onRoomCreated = jest.fn();
    await start({ hooks: { onRoomCreated } });
    const a = await server!.createRoom({
      kind: 'private',
      members: ['a', 'a', 'b'],
    });
    expect(a.created).toBe(true);
    expect(a.room.members).toEqual(['a', 'b']);
    expect(a.room.id).toBeTruthy();
    expect(await server!.getRoom(a.room.id)).toEqual(a.room);

    const x = await server!.createRoom({
      id: 'r1',
      kind: 'private',
      team: 'support',
    });
    const y = await server!.createRoom({ id: 'r1', kind: 'open', members: ['q'] });
    expect(x.created).toBe(true);
    expect(y).toEqual({ room: x.room, created: false });
    expect(onRoomCreated).toHaveBeenCalledTimes(2);
    expect(await server!.getRoom('nope')).toBeNull();
  });

  test('createRoom validation', async () => {
    await start();
    await expect(server!.createRoom({ kind: 'private' })).rejects.toMatchObject({
      code: 'invalid',
    });
    await expect(
      server!.createRoom({ kind: 'private', members: [] }),
    ).rejects.toBeInstanceOf(ChatError);
    await expect(server!.createRoom({ id: '', kind: 'open' })).rejects.toMatchObject(
      {
        code: 'invalid',
      },
    );
    for (const id of ['system', 'team:support', '', 5]) {
      await expect(
        server!.createRoom({ kind: 'private', members: ['a', id as string] }),
      ).rejects.toMatchObject({ code: 'invalid' });
    }
    const meta = await server!.createRoom({ kind: 'open', meta: { k: 1 } });
    expect(meta.room.meta).toEqual({ k: 1 });
  });

  test('hook errors go to onError, not the caller', async () => {
    const onError = jest.fn();
    await start({
      hooks: {
        onRoomCreated: () => {
          throw new Error('hook');
        },
        onError,
      },
    });
    const r = await server!.createRoom({ kind: 'open' });
    expect(r.created).toBe(true);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  test('addMember / removeMember', async () => {
    await start();
    const { room } = await server!.createRoom({ kind: 'private', members: ['a'] });
    await server!.addMember(room.id, 'b');
    await server!.addMember(room.id, 'b');
    expect((await server!.getRoom(room.id))!.members).toEqual(['a', 'b']);
    await server!.removeMember(room.id, 'a');
    expect((await server!.getRoom(room.id))!.members).toEqual(['b']);

    const open = await server!.createRoom({ kind: 'open' });
    await expect(server!.addMember(open.room.id, 'a')).rejects.toMatchObject({
      code: 'invalid',
    });
    await expect(server!.removeMember(open.room.id, 'a')).rejects.toMatchObject({
      code: 'invalid',
    });
    for (const id of ['system', 'team:support']) {
      await expect(server!.addMember(room.id, id)).rejects.toMatchObject({
        code: 'invalid',
      });
    }
    expect((await server!.getRoom(room.id))!.members).toEqual(['b']);
    await expect(server!.addMember('nope', 'a')).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(server!.removeMember('nope', 'a')).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  test('sendSystemMessage stores, broadcasts to subscribers, validates', async () => {
    const storage = memoryStorage();
    await startCtx({ storage, maxTextLength: 10 });
    const { room } = await server!.createRoom({ kind: 'private', members: ['a'] });
    const ws = await conn('ta');
    await ws.next('ready');
    const { connections } = ctx;
    for (const c of connections.get('a')!) c.subscriptions.add(room.id);
    const m = await server!.sendSystemMessage(room.id, '  hello  ');
    expect(m).toMatchObject({ roomId: room.id, userId: 'system', text: 'hello' });
    expect(await storage.getMessages(room.id, { limit: 10 })).toEqual([m]);
    expect(await ws.next('message')).toEqual({
      v: 1,
      type: 'message',
      message: m,
      profile: { id: 'system' },
    });
    await expect(server!.sendSystemMessage(room.id, '   ')).rejects.toMatchObject({
      code: 'empty',
    });
    await expect(
      server!.sendSystemMessage(room.id, 'x'.repeat(11)),
    ).rejects.toMatchObject({
      code: 'too_long',
    });
    await expect(server!.sendSystemMessage('nope', 'hi')).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  test('removeMember unsubscribes live connections unless team access remains', async () => {
    await startCtx();
    const { room } = await server!.createRoom({
      kind: 'private',
      members: ['a', 'b'],
      team: 'support',
    });
    const wa = await conn('ta'); // on the support team
    const wb = await conn('tb');
    await wa.next('ready');
    await wb.next('ready');
    const conns = ctx.connections;
    for (const u of ['a', 'b'])
      for (const c of conns.get(u)!) c.subscriptions.add(room.id);
    await server!.removeMember(room.id, 'a');
    await server!.removeMember(room.id, 'b');
    expect([...conns.get('a')!][0]!.subscriptions.has(room.id)).toBe(true);
    expect([...conns.get('b')!][0]!.subscriptions.has(room.id)).toBe(false);
  });

  test('removeMember uses the authorize hook and fails closed', async () => {
    let mode: 'deny' | 'throw' = 'deny';
    const onError = jest.fn();
    await startCtx({
      hooks: { onError },
      authorize: ({ user }) => {
        if (mode === 'throw') throw new Error('authz');
        return user.id !== 'a';
      },
    });
    const { room } = await server!.createRoom({
      kind: 'private',
      members: ['a', 'b'],
      team: 'support',
    });
    const wa = await conn('ta');
    const wb = await conn('tb');
    await wa.next('ready');
    await wb.next('ready');
    const subs = (u: string) => [...ctx.connections.get(u)!][0]!.subscriptions;
    subs('a').add(room.id);
    await server!.removeMember(room.id, 'a');
    expect(subs('a').has(room.id)).toBe(false);
    mode = 'throw';
    await server!.addMember(room.id, 'b');
    subs('b').add(room.id);
    await server!.removeMember(room.id, 'c');
    await server!.removeMember(room.id, 'b');
    expect(subs('b').has(room.id)).toBe(false);
    expect(onError).toHaveBeenCalled();
  });

  test('concurrent member changes are not lost', async () => {
    await start();
    const { room } = await server!.createRoom({ kind: 'private', members: ['a'] });
    await Promise.all([
      server!.addMember(room.id, 'x'),
      server!.addMember(room.id, 'y'),
      server!.addMember(room.id, 'x'),
    ]);
    expect((await server!.getRoom(room.id))!.members.sort()).toEqual([
      'a',
      'x',
      'y',
    ]);
    await Promise.all([
      server!.removeMember(room.id, 'x'),
      server!.addMember(room.id, 'z'),
      server!.removeMember(room.id, 'y'),
    ]);
    expect((await server!.getRoom(room.id))!.members.sort()).toEqual(['a', 'z']);
  });

  test('a failed member change does not block later ones', async () => {
    await start();
    const { room } = await server!.createRoom({ kind: 'private', members: ['a'] });
    const bad = server!.addMember('nope', 'x');
    const good = server!.addMember(room.id, 'x');
    await expect(bad).rejects.toMatchObject({ code: 'not_found' });
    await good;
    expect((await server!.getRoom(room.id))!.members).toEqual(['a', 'x']);
  });

  test('runtime validation of room api input', async () => {
    await start();
    const { room } = await server!.createRoom({ kind: 'private', members: ['a'] });
    await expect(
      server!.createRoom({ kind: 'weird' as never, members: ['a'] }),
    ).rejects.toMatchObject({ code: 'invalid' });
    await expect(
      server!.createRoom({ kind: 'open', team: '' }),
    ).rejects.toMatchObject({ code: 'invalid' });
    await expect(
      server!.createRoom({ kind: 'open', team: 5 as never }),
    ).rejects.toMatchObject({ code: 'invalid' });
    await expect(
      server!.createRoom({ id: 5 as never, kind: 'open' }),
    ).rejects.toMatchObject({ code: 'invalid' });
    for (const bad of ['', 'x'.repeat(201), 5 as never]) {
      await expect(server!.addMember(room.id, bad)).rejects.toMatchObject({
        code: 'invalid',
      });
      await expect(server!.removeMember(room.id, bad)).rejects.toMatchObject({
        code: 'invalid',
      });
    }
  });
});

test('context rooms carry teamName from options.teams', async () => {
  await startCtx({ teams: { support: { name: 'Support' } } });
  const ws = await conn('ta');
  await ws.next('ready');
  const c = ctx;
  const base = {
    id: 'r',
    kind: 'private' as const,
    members: [],
    createdAt: 0,
    lastMessageAt: 0,
  };
  expect(c.toRoomView({ ...base, team: 'support' }).teamName).toBe('Support');
  expect(c.toRoomView({ ...base, team: 'other' }).teamName).toBe('other');
  expect(await c.isAllowed({ id: 'z' }, { ...base, members: ['z'] }, 'view')).toBe(
    true,
  );
});

test('authorize hook can veto and is given the default decision', async () => {
  const authorize = jest.fn(({ allowed }: { allowed: boolean }) => !allowed);
  await startCtx({ authorize });
  const ws = await conn('ta');
  await ws.next('ready');
  const c = ctx;
  const room = {
    id: 'r',
    kind: 'private' as const,
    members: ['a'],
    createdAt: 0,
    lastMessageAt: 0,
  };
  expect(await c.isAllowed({ id: 'a' }, room, 'send')).toBe(false);
  expect(authorize).toHaveBeenCalledWith({
    user: { id: 'a' },
    room,
    action: 'send',
    allowed: true,
  });
});

test('teamName falls back to the team id', async () => {
  const { toRoomView } = await import('../src/server/chat-server.js');
  const room = {
    id: 'r',
    kind: 'private' as const,
    members: [],
    team: 'support',
    createdAt: 0,
    lastMessageAt: 0,
  };
  expect(toRoomView(room, { support: { name: 'Support' } }).teamName).toBe(
    'Support',
  );
  expect(toRoomView(room).teamName).toBe('support');
  expect(toRoomView({ ...room, team: undefined })).not.toHaveProperty('teamName');
});

export type { TestSocket };
