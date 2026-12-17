import type {
  ChatServer,
  ChatServerOptions,
  Conn,
} from '../src/server/chat-server.js';
import type { ServerFrame } from '../src/shared/protocol.js';
import { connect, rawConnect, startCore, startServer } from './helpers.js';
import type { TestSocket } from './helpers.js';

const j = (o: unknown) => JSON.stringify(o);

let server: ChatServer | undefined;
let sockets: TestSocket[] = [];
let n = 0;

afterEach(async () => {
  sockets.forEach((s) => s.terminate());
  sockets = [];
  await server?.close();
  server = undefined;
});

const start = async (opts: Partial<ChatServerOptions> = {}) => {
  server = await startServer(opts);
  await server.createRoom({ id: 'lobby', kind: 'open' });
  return server;
};

const user = async (token: string): Promise<TestSocket> => {
  const ws = await connect(server!, token);
  sockets.push(ws);
  await ws.next('ready');
  return ws;
};

const call = (
  ws: TestSocket,
  frame: Record<string, unknown>,
): Promise<ServerFrame> => {
  const reqId = `q${++n}`;
  ws.send(j({ v: 1, ...frame, reqId }));
  return ws.nextWhere((f) => 'reqId' in f && f.reqId === reqId);
};

describe('frame limit', () => {
  test('requests over the limit are rejected per user, with their reqId', async () => {
    await start({ frameLimit: { frames: 3, perMs: 60000 } });
    const a1 = await user('ta');
    const a2 = await user('ta');
    expect((await call(a1, { type: 'rooms' })).type).toBe('rooms.result');
    expect((await call(a2, { type: 'rooms' })).type).toBe('rooms.result');
    expect((await call(a1, { type: 'rooms' })).type).toBe('rooms.result');
    const f = await call(a2, { type: 'rooms' });
    expect(f.type === 'error' && f.code).toBe('rate_limited');
    const b = await user('tb');
    expect((await call(b, { type: 'rooms' })).type).toBe('rooms.result');
  });
});

describe('queued frames', () => {
  test('a connection with too many pending frames is closed', async () => {
    ({ server } = await startCore(
      { frameLimit: { frames: 1000, perMs: 60000 } },
      () => ({ onFrame: () => new Promise<void>(() => undefined) }),
    ));
    const a = await user('ta');
    for (let i = 0; i < 101; i++) a.send(j({ v: 1, type: 'typing', roomId: 'r' }));
    expect(await a.closed).toBe(1008);
  });
});

describe('connection caps', () => {
  test('maxConnectionsPerUser refuses extra connections', async () => {
    await start({ maxConnectionsPerUser: 1 });
    await user('ta');
    const extra = await connect(server!, 'ta');
    sockets.push(extra);
    expect(await extra.closed).toBe(4008);
    await user('tb');
  });

  test('maxUnauthenticated refuses upgrades while sockets wait to authenticate', async () => {
    await start({ maxUnauthenticated: 1 });
    const waiting = rawConnect(server!);
    sockets.push(waiting);
    await new Promise((r) => waiting.once('open', r));
    const refused = rawConnect(server!);
    sockets.push(refused);
    const status = await new Promise<number>((r) =>
      refused.once('unexpected-response', (_req, res) => r(res.statusCode ?? 0)),
    );
    expect(status).toBe(503);
    waiting.send(j({ v: 1, type: 'auth', token: 'ta' }));
    await waiting.next('ready');
    await user('tb');
  });
});

describe('slow clients', () => {
  test('a socket whose send buffer passes maxBufferedBytes is terminated', async () => {
    const core = await startCore({ maxBufferedBytes: 10 });
    server = core.server;
    const terminate = jest.fn();
    const conn = {
      ws: { readyState: 1, send: jest.fn(), bufferedAmount: 11, terminate },
      user: { id: 'a' },
      subscriptions: new Set<string>(),
    } as unknown as Conn;
    core.ctx.send(conn, { v: 1, type: 'read.result', reqId: 'x' });
    expect(terminate).toHaveBeenCalledTimes(1);
  });
});

describe('sessions', () => {
  test('disconnectUser closes only that user', async () => {
    await start();
    const a1 = await user('ta');
    const a2 = await user('ta');
    const b = await user('tb');
    expect(server!.disconnectUser('a')).toBe(2);
    expect(await a1.closed).toBe(4003);
    expect(await a2.closed).toBe(4003);
    expect((await call(b, { type: 'rooms' })).type).toBe('rooms.result');
    expect(server!.disconnectUser('nobody')).toBe(0);
  });

  test('maxSessionMs ends a session', async () => {
    await start({ maxSessionMs: 50 });
    const a = await user('ta');
    expect(await a.closed).toBe(4003);
  });
});

describe('open room fan-out', () => {
  test('authorize is rechecked for live delivery and drops the subscription', async () => {
    let banned = false;
    await start({
      authorize: ({ user, allowed }) => !(banned && user.id === 'b') && allowed,
    });
    const a = await user('ta');
    const b = await user('tb');
    await call(a, { type: 'open', roomId: 'lobby' });
    await call(b, { type: 'open', roomId: 'lobby' });
    banned = true;
    await call(a, { type: 'send', roomId: 'lobby', text: 'secret', tempId: 't1' });
    banned = false;
    await call(a, { type: 'send', roomId: 'lobby', text: 'later', tempId: 't2' });
    // a round trip on b so anything sent to it before has arrived
    await call(b, { type: 'rooms' });
    await expect(b.next('message', 0)).rejects.toThrow();
  });
});
