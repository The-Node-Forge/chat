import { createChatClient, ChatRequestError } from '../src/client';
import { isInsecureUrl } from '../src/client/chat-client';
import type { ClientStatus } from '../src/client';
import { FakeSocket, asWebSocket } from './fake-socket';

const user = { id: 'u1', name: 'Ann' };

function make(extra: Partial<Parameters<typeof createChatClient>[0]> = {}) {
  return createChatClient({
    url: 'ws://localhost',
    token: 'tok',
    WebSocket: asWebSocket,
    reconnect: { minDelayMs: 100, maxDelayMs: 1000 },
    requestTimeoutMs: 5000,
    ...extra,
  });
}

async function connected(extra = {}) {
  const c = make(extra);
  const p = c.connect();
  await Promise.resolve();
  const s = FakeSocket.last;
  s.open();
  s.serverSend({ v: 1, type: 'ready', user });
  await p;
  return { c, s };
}

beforeEach(() => {
  jest.useFakeTimers();
  FakeSocket.reset();
  jest.spyOn(Math, 'random').mockReturnValue(1);
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('connect', () => {
  it('sends auth with an async token and resolves on ready', async () => {
    const statuses: ClientStatus[] = [];
    const c = make({ token: async () => 'async-tok' });
    c.on('status', (s) => statuses.push(s));
    const p = c.connect();
    expect(c.status).toBe('connecting');
    await Promise.resolve();
    await Promise.resolve();
    const s = FakeSocket.last;
    s.open();
    expect(s.sent[0]).toEqual({ v: 1, type: 'auth', token: 'async-tok' });
    s.serverSend({ v: 1, type: 'ready', user });
    await p;
    expect(c.status).toBe('open');
    expect(c.user).toEqual(user);
    expect(statuses).toEqual(['connecting', 'open']);
    expect(await c.connect()).toBeUndefined();
  });

  it('shares one promise for concurrent connect calls', async () => {
    const c = make();
    const p = c.connect();
    expect(c.connect()).toBe(p);
    const assertion = expect(p).rejects.toMatchObject({ message: 'client closed' });
    c.close();
    await assertion;
  });

  it('rejects unauthorized on 4001 without reconnecting', async () => {
    const c = make();
    const errors: ChatRequestError[] = [];
    c.on('error', (e) => errors.push(e));
    const p = c.connect();
    await Promise.resolve();
    FakeSocket.last.serverClose(4001);
    await expect(p).rejects.toMatchObject({ code: 'unauthorized' });
    expect(c.status).toBe('closed');
    jest.advanceTimersByTime(60000);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(errors[0]?.code).toBe('unauthorized');
  });

  it('maps an auth timeout close to a timeout error', async () => {
    const c = make();
    const p = c.connect();
    await Promise.resolve();
    FakeSocket.last.serverClose(4002);
    await expect(p).rejects.toMatchObject({ code: 'timeout' });
    expect(c.status).toBe('closed');
  });

  it('rejects connect when the socket drops before ready', async () => {
    const c = make();
    const p = c.connect();
    await Promise.resolve();
    FakeSocket.last.serverClose(1006);
    await expect(p).rejects.toBeInstanceOf(ChatRequestError);
    expect(c.status).toBe('closed');
    jest.advanceTimersByTime(60000);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('rejects connect when the token function throws', async () => {
    const c = make({
      token: () => {
        throw new Error('no token');
      },
    });
    await expect(c.connect()).rejects.toMatchObject({
      code: 'unauthorized',
      message: 'no token',
    });
    expect(c.status).toBe('closed');
    expect(FakeSocket.instances).toHaveLength(0);
  });

  it('rejects connect when the token function rejects with a non-error', async () => {
    const c = make({ token: () => Promise.reject('x') });
    await expect(c.connect()).rejects.toMatchObject({
      message: 'token unavailable',
    });
  });

  it('rejects connect when the socket constructor throws', async () => {
    class Bad {
      constructor() {
        throw new Error('bad url');
      }
    }
    const c = make({ WebSocket: Bad as unknown as typeof WebSocket });
    await expect(c.connect()).rejects.toMatchObject({ code: 'internal' });
  });

  it('treats ready without a user as a protocol failure', async () => {
    const c = make();
    const p = c.connect();
    await Promise.resolve();
    const s = FakeSocket.last;
    s.open();
    s.serverSend({ v: 1, type: 'ready' });
    await expect(p).rejects.toMatchObject({ code: 'internal' });
    expect(s.closedByClient).toBe(true);
    expect(c.status).toBe('closed');
  });

  it('ignores non-ready frames and non-string data before ready', async () => {
    const c = make();
    const p = c.connect();
    await Promise.resolve();
    const s = FakeSocket.last;
    s.serverSend({ v: 1, type: 'message', message: {} });
    s.onmessage?.({ data: new ArrayBuffer(1) });
    expect(c.status).toBe('connecting');
    s.serverSend({ v: 1, type: 'ready', user: { id: 'u1', teams: ['a', 3] } });
    await p;
    expect(c.user).toEqual({ id: 'u1', teams: ['a'] });
  });

  it('does not send auth from a stale socket', async () => {
    const { c, s } = await connected();
    c.close();
    s.sent.length = 0;
    s.open();
    expect(s.sent).toHaveLength(0);
  });
});

describe('reconnect', () => {
  it('reconnects after an unexpected close with a fresh token', async () => {
    const token = jest.fn().mockResolvedValueOnce('t1').mockResolvedValueOnce('t2');
    const { c, s } = await connected({ token });
    const statuses: ClientStatus[] = [];
    c.on('status', (st) => statuses.push(st));
    s.serverClose(1006);
    expect(c.status).toBe('reconnecting');
    expect(c.user).toBeNull();
    await jest.advanceTimersByTimeAsync(99);
    expect(FakeSocket.instances).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(token).toHaveBeenCalledTimes(2);
    const s2 = FakeSocket.last;
    expect(s2).not.toBe(s);
    s2.open();
    expect(s2.sent[0]).toEqual({ v: 1, type: 'auth', token: 't2' });
    s2.serverSend({ v: 1, type: 'ready', user });
    expect(c.status).toBe('open');
    expect(statuses).toEqual(['reconnecting', 'open']);
  });

  it('keeps backing off when attempts fail before ready', async () => {
    const { c, s } = await connected();
    s.serverClose(1006);
    await jest.advanceTimersByTimeAsync(100);
    FakeSocket.last.serverClose(1006);
    expect(c.status).toBe('reconnecting');
    await jest.advanceTimersByTimeAsync(199);
    expect(FakeSocket.instances).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(FakeSocket.instances).toHaveLength(3);
  });

  it('counts a token failure during reconnect as a failed attempt', async () => {
    const token = jest
      .fn()
      .mockResolvedValueOnce('t1')
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce('t3');
    const { c, s } = await connected({ token });
    s.serverClose(1006);
    await jest.advanceTimersByTimeAsync(100);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(c.status).toBe('reconnecting');
    await jest.advanceTimersByTimeAsync(200);
    expect(FakeSocket.instances).toHaveLength(2);
  });

  it('closes with an unauthorized error on 4001 after a session', async () => {
    const { c, s } = await connected();
    const errors: ChatRequestError[] = [];
    c.on('error', (e) => errors.push(e));
    s.serverClose(4001);
    expect(c.status).toBe('closed');
    expect(errors[0]?.code).toBe('unauthorized');
    await jest.advanceTimersByTimeAsync(60000);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('stops attempting after close() during the wait', async () => {
    const { c, s } = await connected();
    s.serverClose(1006);
    c.close();
    expect(c.status).toBe('closed');
    await jest.advanceTimersByTimeAsync(60000);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('ignores a token that resolves after close()', async () => {
    let release: (t: string) => void = () => undefined;
    const token = jest
      .fn()
      .mockResolvedValueOnce('t1')
      .mockReturnValueOnce(new Promise<string>((r) => (release = r)));
    const { c, s } = await connected({ token });
    s.serverClose(1006);
    await jest.advanceTimersByTimeAsync(100);
    c.close();
    release('late');
    await jest.advanceTimersByTimeAsync(0);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('goes closed after a drop when reconnect is false', async () => {
    const { c, s } = await connected({ reconnect: false });
    s.serverClose(1006);
    expect(c.status).toBe('closed');
    await jest.advanceTimersByTimeAsync(60000);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('close() closes the socket and does not reconnect', async () => {
    const { c, s } = await connected();
    c.close();
    expect(s.closedByClient).toBe(true);
    expect(c.status).toBe('closed');
    s.serverClose(1000);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('connect() while reconnecting resolves on the next open', async () => {
    const { c, s } = await connected();
    s.serverClose(1006);
    const p = c.connect();
    await jest.advanceTimersByTimeAsync(100);
    const s2 = FakeSocket.last;
    s2.open();
    s2.serverSend({ v: 1, type: 'ready', user });
    await expect(p).resolves.toBeUndefined();
  });

  it('connect() while reconnecting rejects if the client closes', async () => {
    const { c, s } = await connected();
    s.serverClose(1006);
    const p = c.connect();
    c.close();
    await expect(p).rejects.toBeInstanceOf(ChatRequestError);
  });

  it('can connect again after close()', async () => {
    const { c } = await connected();
    c.close();
    const p = c.connect();
    await Promise.resolve();
    const s2 = FakeSocket.last;
    s2.open();
    s2.serverSend({ v: 1, type: 'ready', user });
    await p;
    expect(c.status).toBe('open');
  });
});

describe('requests', () => {
  it('matches replies by reqId even when out of order', async () => {
    const { c, s } = await connected();
    const a = c.request({ type: 'open', roomId: 'a' });
    const b = c.request({ type: 'open', roomId: 'b' });
    const [fa, fb] = s.sent.slice(1) as { reqId: string; roomId: string }[];
    expect(fa?.roomId).toBe('a');
    expect(fa?.reqId).not.toBe(fb?.reqId);
    s.serverSend({ v: 1, type: 'open.result', reqId: fb?.reqId, tag: 'b' });
    s.serverSend({ v: 1, type: 'open.result', reqId: fa?.reqId, tag: 'a' });
    expect(await a).toMatchObject({ tag: 'a' });
    expect(await b).toMatchObject({ tag: 'b' });
  });

  it('rejects the request on an error frame with its reqId', async () => {
    const { c, s } = await connected();
    const errors: unknown[] = [];
    c.on('error', (e) => errors.push(e));
    const p = c.request({ type: 'open', roomId: 'a' });
    const reqId = s.sent[1]?.['reqId'];
    s.serverSend({ v: 1, type: 'error', reqId, code: 'forbidden', message: 'nope' });
    await expect(p).rejects.toMatchObject({ code: 'forbidden', message: 'nope' });
    expect(errors).toHaveLength(0);
  });

  it('normalizes unknown error codes and missing messages', async () => {
    const { c, s } = await connected();
    const p = c.request({ type: 'open', roomId: 'a' });
    s.serverSend({
      v: 1,
      type: 'error',
      reqId: s.sent[1]?.['reqId'],
      code: 'weird',
    });
    await expect(p).rejects.toMatchObject({ code: 'internal', message: 'internal' });
  });

  it('emits error for error frames without a reqId', async () => {
    const { c, s } = await connected();
    const errors: ChatRequestError[] = [];
    c.on('error', (e) => errors.push(e));
    s.serverSend({ v: 1, type: 'error', code: 'rate_limited', message: 'slow' });
    s.serverSend({ v: 1, type: 'error', code: 5 });
    expect(errors.map((e) => e.code)).toEqual(['rate_limited', 'internal']);
    expect(errors[1]?.message).toBe('internal');
  });

  it('times out when there is no reply', async () => {
    const { c } = await connected();
    const p = c.request({ type: 'open', roomId: 'a' });
    const assertion = expect(p).rejects.toMatchObject({ code: 'timeout' });
    await jest.advanceTimersByTimeAsync(5000);
    await assertion;
  });

  it('rejects pending requests immediately when the socket drops', async () => {
    const { c, s } = await connected();
    const p = c.request({ type: 'open', roomId: 'a' });
    s.serverClose(1006);
    await expect(p).rejects.toMatchObject({ code: 'timeout' });
  });

  it('rejects requests when not connected', async () => {
    const c = make();
    await expect(c.request({ type: 'open', roomId: 'a' })).rejects.toMatchObject({
      code: 'timeout',
      message: 'not connected',
    });
  });

  it('ignores replies for unknown reqIds', async () => {
    const { s } = await connected();
    s.serverSend({ v: 1, type: 'read.result', reqId: 'nope' });
  });

  it('uses unique request ids', async () => {
    const { c, s } = await connected();
    void c.request({ type: 'open', roomId: 'a' }).catch(() => undefined);
    void c.request({ type: 'open', roomId: 'a' }).catch(() => undefined);
    const ids = s.sent.slice(1).map((f) => f['reqId']);
    expect(new Set(ids).size).toBe(2);
    c.close();
  });

  it('listRooms sends the cursor and returns rooms', async () => {
    const { c, s } = await connected();
    const p = c.listRooms({ before: { at: 5, id: 'r' } });
    expect(s.sent[1]).toMatchObject({ type: 'rooms', before: { at: 5, id: 'r' } });
    s.serverSend({
      v: 1,
      type: 'rooms.result',
      reqId: s.sent[1]?.['reqId'],
      rooms: [{ room: { id: 'r' } }],
      hasMore: true,
      profiles: [
        { id: 'p1', name: 'Pat', avatarUrl: 'a', extra: 1 },
        'junk',
        { id: 3 },
      ],
    });
    expect(await p).toEqual({ rooms: [{ room: { id: 'r' } }], hasMore: true });
    expect(c.profile('p1')).toEqual({ id: 'p1', name: 'Pat', avatarUrl: 'a' });
    expect(c.profile('3')).toBeUndefined();
  });

  it('listRooms tolerates malformed results', async () => {
    const { c, s } = await connected();
    const p = c.listRooms();
    expect(s.sent[1]?.['before']).toBeUndefined();
    s.serverSend({
      v: 1,
      type: 'rooms.result',
      reqId: s.sent[1]?.['reqId'],
      rooms: 5,
    });
    expect(await p).toEqual({ rooms: [], hasMore: false });
  });
});

describe('incoming frames', () => {
  const msg = { id: 'm1', roomId: 'r', userId: 'u2', text: 'hi', createdAt: 1 };

  it('emits valid messages and caches the profile', async () => {
    const { c, s } = await connected();
    const got: unknown[] = [];
    c.on('message', (m) => got.push(m));
    s.serverSend({
      v: 1,
      type: 'message',
      message: msg,
      profile: { id: 'u2', name: 'Bo' },
    });
    s.serverSend({ v: 1, type: 'message', message: { ...msg, text: 5 } });
    s.serverSend({ v: 1, type: 'message' });
    expect(got).toEqual([msg]);
    expect(c.profile('u2')).toEqual({ id: 'u2', name: 'Bo' });
  });

  it('emits read states only when valid', async () => {
    const { c, s } = await connected();
    const got: unknown[] = [];
    c.on('read', (r) => got.push(r));
    s.serverSend({
      v: 1,
      type: 'read',
      roomId: 'r',
      readerKey: 'u2',
      messageId: 'm1',
    });
    s.serverSend({ v: 1, type: 'read', roomId: 'r' });
    expect(got).toEqual([{ roomId: 'r', readerKey: 'u2', messageId: 'm1' }]);
  });

  it('ignores garbage frames', async () => {
    const { c, s } = await connected();
    const frames: unknown[] = [];
    c.onFrame((f) => frames.push(f));
    s.serverSend('not json');
    s.serverSend({ v: 2, type: 'message' });
    s.serverSend({ type: 'message' });
    expect(frames).toHaveLength(0);
    expect(c.status).toBe('open');
  });

  it('passes raw frames to onFrame and supports unsubscribe', async () => {
    const { c, s } = await connected();
    const frames: unknown[] = [];
    const off = c.onFrame((f) => frames.push(f));
    s.serverSend({ v: 1, type: 'typing', roomId: 'r', userId: 'u2' });
    off();
    s.serverSend({ v: 1, type: 'typing', roomId: 'r', userId: 'u2' });
    expect(frames).toEqual([{ v: 1, type: 'typing', roomId: 'r', userId: 'u2' }]);
  });

  it('a throwing listener does not stop the others', async () => {
    const { c, s } = await connected();
    const got: unknown[] = [];
    c.on('message', () => {
      throw new Error('bad listener');
    });
    c.on('message', (m) => got.push(m));
    s.serverSend({ v: 1, type: 'message', message: msg });
    expect(got).toEqual([msg]);
  });

  it('unsubscribing a listener stops delivery', async () => {
    const { c, s } = await connected();
    const got: unknown[] = [];
    const off = c.on('message', (m) => got.push(m));
    off();
    s.serverSend({ v: 1, type: 'message', message: msg });
    expect(got).toHaveLength(0);
  });
});

describe('send', () => {
  it('sends fire-and-forget frames and reports delivery', async () => {
    const { c, s } = await connected();
    expect(c.send({ type: 'typing', roomId: 'r' })).toBe(true);
    expect(s.sent[1]).toEqual({ v: 1, type: 'typing', roomId: 'r' });
    expect(c.send({ type: 'close', roomId: 'r' })).toBe(true);
  });

  it('returns false when not connected or the socket throws', async () => {
    const c = make();
    expect(c.send({ type: 'typing', roomId: 'r' })).toBe(false);
    const { c: c2, s } = await connected();
    s.throwOnSend = true;
    expect(c2.send({ type: 'typing', roomId: 'r' })).toBe(false);
  });
});

describe('send failures', () => {
  it('cleans up and rejects when send throws in request', async () => {
    const { c, s } = await connected();
    s.throwOnSend = true;
    await expect(c.request({ type: 'open', roomId: 'a' })).rejects.toMatchObject({
      code: 'timeout',
      message: 'send failed',
    });
    expect(jest.getTimerCount()).toBe(0);
  });

  it('treats a throwing auth send as a drop', async () => {
    const c = make();
    const p = c.connect();
    await Promise.resolve();
    const s = FakeSocket.last;
    s.throwOnSend = true;
    s.open();
    await expect(p).rejects.toMatchObject({ code: 'internal' });
    expect(c.status).toBe('closed');
  });

  it('reconnects when the auth send throws after a session', async () => {
    const { c, s } = await connected();
    s.serverClose(1006);
    await jest.advanceTimersByTimeAsync(100);
    const s2 = FakeSocket.last;
    s2.throwOnSend = true;
    s2.open();
    expect(c.status).toBe('reconnecting');
  });
});

describe('stale sockets', () => {
  async function reconnected() {
    const { c, s: old } = await connected();
    old.serverClose(1006);
    await jest.advanceTimersByTimeAsync(100);
    const cur = FakeSocket.last;
    cur.open();
    cur.serverSend({ v: 1, type: 'ready', user });
    return { c, old, cur };
  }

  it('ignores a late close from an old socket', async () => {
    const { c, old } = await reconnected();
    const statuses: ClientStatus[] = [];
    c.on('status', (s) => statuses.push(s));
    old.serverClose(1006);
    await jest.advanceTimersByTimeAsync(60000);
    expect(statuses).toEqual([]);
    expect(FakeSocket.instances).toHaveLength(2);
    expect(c.status).toBe('open');
  });

  it('ignores frames from an old socket', async () => {
    const { c, old } = await reconnected();
    const got: unknown[] = [];
    c.on('message', (m) => got.push(m));
    c.onFrame((f) => got.push(f));
    old.serverSend({
      v: 1,
      type: 'message',
      message: { id: 'm', roomId: 'r', userId: 'u', text: 't', createdAt: 1 },
    });
    old.serverSend({ v: 1, type: 'ready', user: { id: 'evil' } });
    expect(got).toEqual([]);
    expect(c.user).toEqual(user);
  });

  it('does not send auth from an old socket opening late', async () => {
    const { old } = await reconnected();
    old.sent.length = 0;
    old.open();
    expect(old.sent).toEqual([]);
  });
});

describe('isInsecureUrl', () => {
  it('flags ws:// to remote hosts only', () => {
    expect(isInsecureUrl('ws://example.com/chat')).toBe(true);
    expect(isInsecureUrl('wss://example.com/chat')).toBe(false);
    expect(isInsecureUrl('ws://localhost:3000/chat')).toBe(false);
    expect(isInsecureUrl('ws://127.0.0.1/chat')).toBe(false);
    expect(isInsecureUrl('not a url')).toBe(false);
  });

  it('warns once per insecure url', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    make({ url: 'ws://remote.example/chat' });
    make({ url: 'ws://remote.example/chat' });
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
