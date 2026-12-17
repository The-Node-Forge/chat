import { createChatClient, ChatRequestError } from '../src/client';
import type { ChatUser, Message, RoomHandle } from '../src/client';
import { FakeSocket, asWebSocket } from './fake-socket';

type Frame = Record<string, unknown>;

const me: ChatUser = { id: 'u1', name: 'Ann' };
const baseRoom = {
  id: 'r',
  kind: 'private',
  members: ['u1', 'u2'],
  createdAt: 1,
  lastMessageAt: 1,
};
const msg = (id: string, userId = 'u2', roomId = 'r'): Message => ({
  id,
  roomId,
  userId,
  text: `text ${id}`,
  createdAt: 1,
});

function make() {
  return createChatClient({
    url: 'ws://localhost',
    token: 'tok',
    WebSocket: asWebSocket,
    reconnect: { minDelayMs: 100, maxDelayMs: 100 },
    requestTimeoutMs: 5000,
  });
}

async function connected(user: ChatUser = me) {
  const c = make();
  const p = c.connect();
  await Promise.resolve();
  const s = FakeSocket.last;
  s.open();
  s.serverSend({ v: 1, type: 'ready', user });
  await p;
  return { c, s };
}

const sentOf = (s: FakeSocket, type: string) =>
  s.sent.filter((f) => f['type'] === type);
const lastSent = (s: FakeSocket, type: string): Frame => {
  const all = sentOf(s, type);
  const f = all[all.length - 1];
  if (!f) throw new Error(`nothing sent of type ${type}`);
  return f;
};
const reply = (s: FakeSocket, to: Frame, body: Frame) =>
  s.serverSend({ v: 1, reqId: to['reqId'], ...body });

async function flush() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

type OpenOpts = {
  room?: Frame;
  messages?: Message[];
  reads?: Frame[];
  hasMore?: boolean;
};
const openResult = (o: OpenOpts = {}): Frame => ({
  type: 'open.result',
  room: o.room ?? baseRoom,
  messages: o.messages ?? [],
  reads: o.reads ?? [],
  profiles: [],
  hasMore: o.hasMore ?? false,
});

async function opened(o: OpenOpts = {}, user: ChatUser = me) {
  const { c, s } = await connected(user);
  const p = c.openRoom('r');
  reply(s, lastSent(s, 'open'), openResult(o));
  const h = await p;
  return { c, s, h };
}

const ids = (h: RoomHandle) => h.messages.map((m) => m.id);

// drops the socket and brings up a new one; returns it after ready
async function reconnect(s: FakeSocket, user: ChatUser = me) {
  s.serverClose(1006);
  jest.advanceTimersByTime(100);
  await flush();
  const s2 = FakeSocket.last;
  expect(s2).not.toBe(s);
  s2.open();
  s2.serverSend({ v: 1, type: 'ready', user });
  return s2;
}

beforeEach(() => {
  jest.useFakeTimers();
  FakeSocket.reset();
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('openRoom', () => {
  it('opens a room with its first page', async () => {
    const reads = [{ roomId: 'r', readerKey: 'u2', messageId: 'm1' }];
    const { c, s, h } = await opened({
      room: { ...baseRoom, team: 'support', teamName: 'Support', meta: { a: 1 } },
      messages: [msg('m2'), msg('m1'), msg('x', 'u2', 'other')],
      reads: [...reads, { bad: true }],
      hasMore: true,
    });
    expect(lastSent(s, 'open')).toMatchObject({ v: 1, type: 'open', roomId: 'r' });
    expect(h.room).toEqual({
      ...baseRoom,
      team: 'support',
      teamName: 'Support',
      meta: { a: 1 },
    });
    expect(ids(h)).toEqual(['m1', 'm2']);
    expect(h.reads).toEqual(reads);
    expect(h.hasMore).toBe(true);
    expect(await c.openRoom('r')).toBe(h);
    expect(sentOf(s, 'open')).toHaveLength(1);
  });

  it('shares one request between concurrent calls', async () => {
    const { c, s } = await connected();
    const a = c.openRoom('r');
    const b = c.openRoom('r');
    expect(sentOf(s, 'open')).toHaveLength(1);
    reply(s, lastSent(s, 'open'), openResult());
    expect(await a).toBe(await b);
  });

  it('rejects on a server error or a malformed reply, then can retry', async () => {
    const { c, s } = await connected();
    const a = c.openRoom('r');
    reply(s, lastSent(s, 'open'), {
      type: 'error',
      code: 'forbidden',
      message: 'no',
    });
    await expect(a).rejects.toMatchObject({ code: 'forbidden' });

    const b = c.openRoom('r');
    reply(s, lastSent(s, 'open'), { ...openResult(), room: { id: 'r' } });
    await expect(b).rejects.toMatchObject({ code: 'internal' });

    const d = c.openRoom('r');
    reply(s, lastSent(s, 'open'), {
      ...openResult(),
      room: { ...baseRoom, id: 'other' },
    });
    await expect(d).rejects.toMatchObject({ code: 'internal' });

    const e = c.openRoom('r');
    reply(s, lastSent(s, 'open'), { type: 'read.result' });
    await expect(e).rejects.toMatchObject({ code: 'internal' });

    const f = c.openRoom('r');
    reply(s, lastSent(s, 'open'), {
      ...openResult(),
      room: { ...baseRoom, members: 'u1' },
      messages: 'nope',
    });
    await expect(f).rejects.toMatchObject({ code: 'internal' });

    const g = c.openRoom('r');
    reply(s, lastSent(s, 'open'), {
      ...openResult(),
      room: { ...baseRoom, kind: 'open', meta: [1] },
      messages: 'nope',
      reads: 'nope',
    });
    const h = await g;
    expect(h.room).toEqual({ ...baseRoom, kind: 'open' });
    expect(h.messages).toEqual([]);
    expect(h.reads).toEqual([]);
  });

  it('keeps messages broadcast while the open request was in flight', async () => {
    const { c, s } = await connected();
    const p = c.openRoom('r');
    s.serverSend({ v: 1, type: 'message', message: msg('m3') });
    s.serverSend({ v: 1, type: 'message', message: msg('z', 'u2', 'other') });
    reply(s, lastSent(s, 'open'), openResult({ messages: [msg('m2')] }));
    const h = await p;
    expect(ids(h)).toEqual(['m2', 'm3']);
  });
});

describe('incoming messages', () => {
  it('appends messages for this room in id order and ignores others', async () => {
    const { s, h } = await opened({ messages: [msg('m1')] });
    let changes = 0;
    h.on('change', () => changes++);
    s.serverSend({ v: 1, type: 'message', message: msg('m3') });
    s.serverSend({ v: 1, type: 'message', message: msg('m2') });
    s.serverSend({ v: 1, type: 'message', message: msg('m2') });
    s.serverSend({ v: 1, type: 'message', message: msg('m4', 'u2', 'other') });
    s.serverSend({ v: 1, type: 'message', message: { id: 'm5' } });
    expect(ids(h)).toEqual(['m1', 'm2', 'm3']);
    expect(changes).toBe(2);
  });

  it('stops change events after the listener unsubscribes', async () => {
    const { s, h } = await opened();
    const fn = jest.fn();
    const off = h.on('change', fn);
    off();
    s.serverSend({ v: 1, type: 'message', message: msg('m1') });
    expect(fn).not.toHaveBeenCalled();
  });
});

describe('send', () => {
  it('adds a pending message, then replaces it with the confirmed one', async () => {
    const { s, h } = await opened({ messages: [msg('m1')] });
    const p = h.send('  hello  ');
    expect(p).toMatchObject({
      roomId: 'r',
      userId: 'u1',
      text: 'hello',
      status: 'sending',
    });
    expect(p.tempId).toMatch(/^[a-z0-9]{16}$/);
    expect(p.id).toBe(p.tempId);
    expect(h.messages[1]).toEqual(p);
    const frame = lastSent(s, 'send');
    expect(frame).toMatchObject({
      type: 'send',
      roomId: 'r',
      text: 'hello',
      tempId: p.tempId,
    });

    // a newer message from someone else lands before the result
    s.serverSend({ v: 1, type: 'message', message: msg('m3') });
    expect(ids(h)).toEqual(['m1', 'm3', p.tempId]);
    const confirmed = { ...msg('m2', 'u1'), text: 'hello' };
    reply(s, frame, { type: 'send.result', message: confirmed });
    await flush();
    expect(h.messages).toEqual([msg('m1'), confirmed, msg('m3')]);
  });

  it('keeps pending messages after confirmed ones in send order', async () => {
    const { s, h } = await opened();
    const a = h.send('a');
    const b = h.send('b');
    s.serverSend({ v: 1, type: 'message', message: msg('m1') });
    expect(ids(h)).toEqual(['m1', a.tempId, b.tempId]);
    expect(a.tempId).not.toBe(b.tempId);
  });

  it('does not duplicate when the broadcast arrives before the result', async () => {
    const { s, h } = await opened();
    h.send('hi');
    const frame = lastSent(s, 'send');
    const confirmed = { ...msg('m1', 'u1'), text: 'hi' };
    s.serverSend({ v: 1, type: 'message', message: confirmed });
    reply(s, frame, { type: 'send.result', message: confirmed });
    await flush();
    expect(h.messages).toEqual([confirmed]);
  });

  it('throws synchronously for empty or too long text', async () => {
    const { s, h } = await opened();
    expect(() => h.send('   ')).toThrow(ChatRequestError);
    expect(() => h.send('   ')).toThrow(expect.objectContaining({ code: 'empty' }));
    expect(() => h.send('x'.repeat(4001))).toThrow(
      expect.objectContaining({ code: 'too_long' }),
    );
    expect(h.send(` ${'x'.repeat(4000)} `).status).toBe('sending');
    expect(sentOf(s, 'send')).toHaveLength(1);
  });

  it('marks a send failed when not confirmed in time, and retries it', async () => {
    const { s, h } = await opened();
    const p = h.send('hi');
    jest.advanceTimersByTime(4999);
    expect(h.messages[0]).toMatchObject({ status: 'sending' });
    jest.advanceTimersByTime(1);
    await flush();
    expect(h.messages[0]).toMatchObject({ tempId: p.tempId, status: 'failed' });

    h.retry(p.tempId);
    expect(h.messages[0]).toMatchObject({ tempId: p.tempId, status: 'sending' });
    const frames = sentOf(s, 'send');
    expect(frames).toHaveLength(2);
    expect(frames[1]).toMatchObject({ tempId: p.tempId, text: 'hi' });
    reply(s, frames[1]!, { type: 'send.result', message: msg('m1', 'u1') });
    await flush();
    expect(h.messages).toEqual([msg('m1', 'u1')]);
  });

  it('ignores retry for unknown or still sending messages', async () => {
    const { s, h } = await opened();
    const p = h.send('hi');
    h.retry(p.tempId);
    h.retry('nope');
    expect(sentOf(s, 'send')).toHaveLength(1);
  });

  it.each([
    'rate_limited',
    'forbidden',
    'too_long',
    'not_found',
    'invalid',
    'internal',
  ])('marks the send failed on %s', async (code) => {
    const { s, h } = await opened();
    h.send('hi');
    reply(s, lastSent(s, 'send'), { type: 'error', code, message: code });
    await flush();
    expect(h.messages[0]).toMatchObject({ status: 'failed' });
  });

  it('marks the send failed on a malformed result', async () => {
    const { s, h } = await opened();
    h.send('hi');
    reply(s, lastSent(s, 'send'), {
      type: 'send.result',
      message: msg('m1', 'u1', 'x'),
    });
    await flush();
    expect(h.messages).toHaveLength(1);
    expect(h.messages[0]).toMatchObject({ status: 'failed' });
  });

  it('keeps held sends sending without a timer while disconnected', async () => {
    const { s, h } = await opened();
    s.serverClose(1006);
    h.send('hi');
    jest.advanceTimersByTime(60000);
    await flush();
    expect(h.messages[0]).toMatchObject({ status: 'sending' });
  });

  it('settles a send stored before a long drop into one confirmed message', async () => {
    const { s, h } = await opened();
    const p = h.send('hi');
    const stored = { ...msg('m1', 'u1'), text: 'hi' };
    s.serverClose(1006);
    jest.advanceTimersByTime(20000);
    await flush();
    expect(h.messages[0]).toMatchObject({ status: 'sending' });
    const s2 = FakeSocket.last;
    s2.open();
    s2.serverSend({ v: 1, type: 'ready', user: me });
    reply(s2, lastSent(s2, 'open'), openResult({ messages: [stored] }));
    await flush();
    const frame = lastSent(s2, 'send');
    expect(frame).toMatchObject({ tempId: p.tempId });
    reply(s2, frame, { type: 'send.result', message: stored });
    await flush();
    expect(h.messages).toEqual([stored]);
  });

  it('resends a send that got no reply after the next reconnect', async () => {
    const { s, h } = await opened({ messages: [msg('m1')] });
    const p = h.send('hi');
    jest.advanceTimersByTime(5000);
    await flush();
    expect(h.messages[1]).toMatchObject({ status: 'failed' });
    const stored = { ...msg('m2', 'u1'), text: 'hi' };
    const s2 = await reconnect(s);
    reply(s2, lastSent(s2, 'open'), openResult({ messages: [msg('m1'), stored] }));
    await flush();
    reply(s2, lastSent(s2, 'catchup'), {
      type: 'catchup.result',
      messages: [stored],
      profiles: [],
    });
    await flush();
    const frame = lastSent(s2, 'send');
    expect(frame).toMatchObject({ tempId: p.tempId });
    expect(h.messages[2]).toMatchObject({ status: 'sending' });
    reply(s2, frame, { type: 'send.result', message: stored });
    await flush();
    expect(h.messages).toEqual([msg('m1'), stored]);
  });

  it('does not resend a send the server rejected', async () => {
    const { s, h } = await opened();
    h.send('hi');
    reply(s, lastSent(s, 'send'), {
      type: 'error',
      code: 'forbidden',
      message: 'x',
    });
    await flush();
    const s2 = await reconnect(s);
    reply(s2, lastSent(s2, 'open'), openResult());
    await flush();
    expect(sentOf(s2, 'send')).toHaveLength(0);
    expect(h.messages[0]).toMatchObject({ status: 'failed' });
  });

  it.each([
    ['a drop without reconnect', 1006],
    ['an unauthorized close', 4001],
    ['client.close()', 0],
  ])('fails pending sends on %s, retryable after a reconnect', async (_n, code) => {
    const c = createChatClient({
      url: 'ws://localhost',
      token: 'tok',
      WebSocket: asWebSocket,
      reconnect: false,
    });
    const p0 = c.connect();
    await Promise.resolve();
    const s = FakeSocket.last;
    s.open();
    s.serverSend({ v: 1, type: 'ready', user: me });
    await p0;
    const o = c.openRoom('r');
    reply(s, lastSent(s, 'open'), openResult());
    const h = await o;
    const inFlight = h.send('one');
    if (code === 0) c.close();
    else s.serverClose(code);
    await flush();
    expect(c.status).toBe('closed');
    const later = h.send('two');
    await flush();
    expect(h.messages.map((m) => ('status' in m ? m.status : 'sent'))).toEqual([
      'failed',
      'failed',
    ]);
    // retry stays failed while the client is closed
    h.retry(later.tempId);
    expect(h.messages[1]).toMatchObject({ status: 'failed' });

    const p1 = c.connect();
    await Promise.resolve();
    const s2 = FakeSocket.last;
    s2.open();
    s2.serverSend({ v: 1, type: 'ready', user: me });
    await p1;
    reply(s2, lastSent(s2, 'open'), openResult());
    await flush();
    h.retry(inFlight.tempId);
    h.retry(later.tempId);
    expect(sentOf(s2, 'send').map((f) => f['tempId'])).toEqual(
      expect.arrayContaining([inFlight.tempId, later.tempId]),
    );
  });

  it('holds sends made while reconnecting and resends them after catch-up', async () => {
    const { s, h } = await opened({ messages: [msg('m1')] });
    s.serverClose(1006);
    const p = h.send('offline');
    expect(sentOf(s, 'send')).toHaveLength(0);
    expect(h.messages[1]).toMatchObject({ status: 'sending' });

    jest.advanceTimersByTime(100);
    await flush();
    const s2 = FakeSocket.last;
    s2.open();
    s2.serverSend({ v: 1, type: 'ready', user: me });
    reply(s2, lastSent(s2, 'open'), openResult({ messages: [msg('m1')] }));
    await flush();
    expect(sentOf(s2, 'send')).toHaveLength(0);
    reply(s2, lastSent(s2, 'catchup'), {
      type: 'catchup.result',
      messages: [],
      profiles: [],
    });
    await flush();
    const frame = lastSent(s2, 'send');
    expect(frame).toMatchObject({ tempId: p.tempId, text: 'offline' });
    reply(s2, frame, { type: 'send.result', message: msg('m2', 'u1') });
    await flush();
    expect(ids(h)).toEqual(['m1', 'm2']);
  });

  it('resends a send that was dropped mid-flight with the same tempId', async () => {
    const { s, h } = await opened();
    const p = h.send('hi');
    const s2 = await reconnect(s);
    expect(h.messages[0]).toMatchObject({ status: 'sending' });
    reply(s2, lastSent(s2, 'open'), openResult());
    await flush();
    expect(lastSent(s2, 'send')).toMatchObject({ tempId: p.tempId });
  });

  it('does not throw from send while the user is unknown', async () => {
    const { s, h } = await opened();
    s.serverClose(1006);
    expect(h.send('x').userId).toBe('u1');
  });
});

describe('reconnect catch-up', () => {
  it('re-opens, then catches up after the newest confirmed id', async () => {
    const { s, h } = await opened({
      messages: [msg('m1'), msg('m2')],
      hasMore: true,
    });
    const s2 = await reconnect(s);
    const open = lastSent(s2, 'open');
    expect(open).toMatchObject({ roomId: 'r' });
    expect(sentOf(s2, 'catchup')).toHaveLength(0);
    // the newest page no longer reaches back to m2
    reply(s2, open, {
      ...openResult({
        room: { ...baseRoom, members: ['u1', 'u2', 'u3'] },
        messages: [msg('m6'), msg('m7')],
        reads: [{ roomId: 'r', readerKey: 'u2', messageId: 'm6' }],
      }),
    });
    await flush();
    expect(h.room.members).toEqual(['u1', 'u2', 'u3']);
    expect(h.reads).toEqual([{ roomId: 'r', readerKey: 'u2', messageId: 'm6' }]);
    expect(h.hasMore).toBe(true);
    const catchup = lastSent(s2, 'catchup');
    expect(catchup).toMatchObject({ roomId: 'r', after: 'm2' });
    reply(s2, catchup, {
      type: 'catchup.result',
      messages: [msg('m3'), msg('m4'), msg('m5'), msg('m6')],
      profiles: [],
    });
    await flush();
    expect(ids(h)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7']);
    expect(sentOf(s2, 'catchup')).toHaveLength(1);
  });

  it('pages catch-up while pages are full', async () => {
    const { s, h } = await opened({ messages: [msg('a000')] });
    const s2 = await reconnect(s);
    reply(s2, lastSent(s2, 'open'), openResult());
    await flush();
    const page = (from: number, n: number) =>
      Array.from({ length: n }, (_, i) =>
        msg(`a${String(from + i).padStart(3, '0')}`),
      );
    const first = lastSent(s2, 'catchup');
    reply(s2, first, {
      type: 'catchup.result',
      messages: page(1, 50),
      profiles: [],
    });
    await flush();
    const second = lastSent(s2, 'catchup');
    expect(second).toMatchObject({ after: 'a050' });
    reply(s2, second, {
      type: 'catchup.result',
      messages: page(51, 3),
      profiles: [],
    });
    await flush();
    expect(sentOf(s2, 'catchup')).toHaveLength(2);
    expect(h.messages).toHaveLength(54);
    expect(h.messages[53]?.id).toBe('a053');
  });

  it('skips catch-up and takes hasMore from open when it had no messages', async () => {
    const { s, h } = await opened();
    const s2 = await reconnect(s);
    reply(
      s2,
      lastSent(s2, 'open'),
      openResult({ messages: [msg('m1')], hasMore: true }),
    );
    await flush();
    expect(ids(h)).toEqual(['m1']);
    expect(h.hasMore).toBe(true);
    expect(sentOf(s2, 'catchup')).toHaveLength(0);
  });

  it('flushes held sends even when the re-open fails', async () => {
    const { s, h } = await opened();
    const s2 = await reconnect(s);
    h.send('hi');
    expect(sentOf(s2, 'send')).toHaveLength(0);
    reply(s2, lastSent(s2, 'open'), {
      type: 'error',
      code: 'forbidden',
      message: 'x',
    });
    await flush();
    reply(s2, lastSent(s2, 'send'), {
      type: 'error',
      code: 'forbidden',
      message: 'x',
    });
    await flush();
    expect(h.messages[0]).toMatchObject({ status: 'failed' });
  });

  it('resumes a failed catch-up from its cursor on the next reconnect', async () => {
    const { s, h } = await opened({ messages: [msg('m1')] });
    const errors: ChatRequestError[] = [];
    h.on('error', (e) => errors.push(e));
    const s2 = await reconnect(s);
    reply(s2, lastSent(s2, 'open'), openResult({ messages: [msg('m5')] }));
    await flush();
    reply(s2, lastSent(s2, 'catchup'), {
      type: 'error',
      code: 'internal',
      message: 'x',
    });
    await flush();
    expect(errors.map((e) => e.code)).toEqual(['internal']);
    expect(ids(h)).toEqual(['m1', 'm5']);

    const s3 = await reconnect(s2);
    reply(
      s3,
      lastSent(s3, 'open'),
      openResult({ messages: [msg('m5'), msg('m6')] }),
    );
    await flush();
    const catchup = lastSent(s3, 'catchup');
    expect(catchup).toMatchObject({ after: 'm1' });
    reply(s3, catchup, {
      type: 'catchup.result',
      messages: [msg('m2'), msg('m3'), msg('m4'), msg('m5'), msg('m6')],
      profiles: [],
    });
    await flush();
    expect(ids(h)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6']);

    const s4 = await reconnect(s3);
    reply(s4, lastSent(s4, 'open'), openResult({ messages: [msg('m6')] }));
    await flush();
    expect(lastSent(s4, 'catchup')).toMatchObject({ after: 'm6' });
  });

  it('emits error when the re-open fails or the catch-up reply is malformed', async () => {
    const { s, h } = await opened({ messages: [msg('m1')] });
    const errors: ChatRequestError[] = [];
    h.on('error', (e) => errors.push(e));
    const s2 = await reconnect(s);
    reply(s2, lastSent(s2, 'open'), {
      type: 'error',
      code: 'forbidden',
      message: 'x',
    });
    await flush();
    const s3 = await reconnect(s2);
    reply(s3, lastSent(s3, 'open'), openResult());
    await flush();
    reply(s3, lastSent(s3, 'catchup'), { type: 'catchup.result', messages: 'x' });
    await flush();
    expect(errors.map((e) => e.code)).toEqual(['forbidden', 'internal']);
  });

  it('does not emit error when a drop interrupts the sync', async () => {
    const { s, h } = await opened({ messages: [msg('m1')] });
    const errors: ChatRequestError[] = [];
    h.on('error', (e) => errors.push(e));
    const s2 = await reconnect(s);
    s2.serverClose(1006);
    await flush();
    expect(errors).toEqual([]);
  });

  it('pages on the raw page length, skipping invalid entries', async () => {
    const { s, h } = await opened({ messages: [msg('a000')] });
    const s2 = await reconnect(s);
    reply(s2, lastSent(s2, 'open'), openResult());
    await flush();
    const page = Array.from({ length: 49 }, (_, i) =>
      msg(`a${String(i + 1).padStart(3, '0')}`),
    );
    reply(s2, lastSent(s2, 'catchup'), {
      type: 'catchup.result',
      messages: [...page, { bad: true }],
      profiles: [],
    });
    await flush();
    expect(sentOf(s2, 'catchup')).toHaveLength(2);
    expect(lastSent(s2, 'catchup')).toMatchObject({ after: 'a049' });
    expect(h.messages).toHaveLength(50);
  });

  it('fails a full catch-up page with no valid messages', async () => {
    const { s, h } = await opened({ messages: [msg('a000')] });
    const errors: ChatRequestError[] = [];
    h.on('error', (e) => errors.push(e));
    const s2 = await reconnect(s);
    reply(s2, lastSent(s2, 'open'), openResult());
    await flush();
    reply(s2, lastSent(s2, 'catchup'), {
      type: 'catchup.result',
      messages: Array.from({ length: 50 }, () => ({ bad: true })),
      profiles: [],
    });
    await flush();
    expect(errors.map((e) => e.code)).toEqual(['internal']);
  });

  it('abandons a catch-up interrupted by another drop', async () => {
    const { s, h } = await opened({ messages: [msg('m1')] });
    const s2 = await reconnect(s);
    const staleOpen = lastSent(s2, 'open');
    const s3 = await reconnect(s2);
    // the dropped request already rejected; a late reply is ignored
    reply(s2, staleOpen, openResult({ messages: [msg('m9')] }));
    reply(s3, lastSent(s3, 'open'), openResult({ messages: [msg('m1')] }));
    await flush();
    reply(s3, lastSent(s3, 'catchup'), {
      type: 'catchup.result',
      messages: [msg('m2')],
      profiles: [],
    });
    await flush();
    expect(ids(h)).toEqual(['m1', 'm2']);
  });
});

describe('loadOlder', () => {
  it('prepends an older page with a single request for concurrent calls', async () => {
    const { s, h } = await opened({ messages: [msg('m3')], hasMore: true });
    const a = h.loadOlder();
    const b = h.loadOlder();
    expect(b).toBe(a);
    const frames = sentOf(s, 'history');
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ roomId: 'r', before: 'm3' });
    reply(s, frames[0]!, {
      type: 'history.result',
      messages: [msg('m1'), msg('m2')],
      profiles: [],
      hasMore: false,
    });
    await a;
    expect(ids(h)).toEqual(['m1', 'm2', 'm3']);
    expect(h.hasMore).toBe(false);
    await h.loadOlder();
    expect(sentOf(s, 'history')).toHaveLength(1);
  });

  it('is a no-op without older messages', async () => {
    const { s, h } = await opened({ hasMore: true });
    await h.loadOlder();
    expect(sentOf(s, 'history')).toHaveLength(0);
  });

  it('rejects on failure and allows another attempt', async () => {
    const { s, h } = await opened({ messages: [msg('m3')], hasMore: true });
    const a = h.loadOlder();
    reply(s, lastSent(s, 'history'), { type: 'catchup.result' });
    await expect(a).rejects.toMatchObject({ code: 'internal' });
    const b = h.loadOlder();
    expect(sentOf(s, 'history')).toHaveLength(2);
    reply(s, lastSent(s, 'history'), {
      type: 'error',
      code: 'forbidden',
      message: 'x',
    });
    await expect(b).rejects.toMatchObject({ code: 'forbidden' });
    expect(h.hasMore).toBe(true);
  });
});

describe('typing', () => {
  it('throttles outgoing typing frames to one per 3000ms', async () => {
    const { s, h } = await opened();
    h.typing();
    h.typing();
    expect(sentOf(s, 'typing')).toEqual([{ v: 1, type: 'typing', roomId: 'r' }]);
    jest.advanceTimersByTime(2999);
    h.typing();
    expect(sentOf(s, 'typing')).toHaveLength(1);
    jest.advanceTimersByTime(1);
    h.typing();
    expect(sentOf(s, 'typing')).toHaveLength(2);
  });

  it('does not throttle typing that could not be sent', async () => {
    const { s, h } = await opened();
    s.throwOnSend = true;
    h.typing();
    s.throwOnSend = false;
    h.typing();
    expect(sentOf(s, 'typing')).toHaveLength(1);
  });

  it('lists typing users, expiring 5000ms after their last frame', async () => {
    const { s, h } = await opened();
    const typing = (userId: unknown, roomId = 'r') =>
      s.serverSend({ v: 1, type: 'typing', roomId, userId });
    typing('u2');
    typing('u1');
    typing('u3', 'other');
    typing(5);
    expect(h.typingUserIds).toEqual(['u2']);
    jest.advanceTimersByTime(4000);
    typing('u2');
    typing('u3');
    expect(h.typingUserIds).toEqual(['u2', 'u3']);
    jest.advanceTimersByTime(4999);
    expect(h.typingUserIds).toEqual(['u2', 'u3']);
    jest.advanceTimersByTime(1);
    expect(h.typingUserIds).toEqual([]);
  });

  it('returns a stable typing snapshot until it changes', async () => {
    const { s, h } = await opened();
    s.serverSend({ v: 1, type: 'typing', roomId: 'r', userId: 'u2' });
    const first = h.typingUserIds;
    expect(h.typingUserIds).toBe(first);
    s.serverSend({ v: 1, type: 'typing', roomId: 'r', userId: 'u2' });
    expect(h.typingUserIds).toBe(first);
    s.serverSend({ v: 1, type: 'message', message: msg('m1', 'u3') });
    expect(h.typingUserIds).toBe(first);
    s.serverSend({ v: 1, type: 'typing', roomId: 'r', userId: 'u3' });
    expect(h.typingUserIds).not.toBe(first);
    expect(h.typingUserIds).toEqual(['u2', 'u3']);
  });

  it('clears a typing user when their message arrives', async () => {
    const { s, h } = await opened();
    s.serverSend({ v: 1, type: 'typing', roomId: 'r', userId: 'u2' });
    s.serverSend({ v: 1, type: 'message', message: msg('m1') });
    expect(h.typingUserIds).toEqual([]);
  });
});

describe('read state', () => {
  it('applies read frames for this room, ignoring older ones', async () => {
    const { s, h } = await opened({
      reads: [{ roomId: 'r', readerKey: 'u2', messageId: 'm2' }],
    });
    s.serverSend({
      v: 1,
      type: 'read',
      roomId: 'r',
      readerKey: 'u2',
      messageId: 'm1',
    });
    s.serverSend({
      v: 1,
      type: 'read',
      roomId: 'x',
      readerKey: 'u2',
      messageId: 'm9',
    });
    s.serverSend({ v: 1, type: 'read', roomId: 'r', readerKey: 'u2' });
    expect(h.reads).toEqual([{ roomId: 'r', readerKey: 'u2', messageId: 'm2' }]);
    s.serverSend({
      v: 1,
      type: 'read',
      roomId: 'r',
      readerKey: 'u2',
      messageId: 'm3',
    });
    s.serverSend({
      v: 1,
      type: 'read',
      roomId: 'r',
      readerKey: 'u3',
      messageId: 'm1',
    });
    expect(h.reads).toEqual([
      { roomId: 'r', readerKey: 'u2', messageId: 'm3' },
      { roomId: 'r', readerKey: 'u3', messageId: 'm1' },
    ]);
  });

  it('marks the newest confirmed message read, skipping when unchanged', async () => {
    const { s, h } = await opened({
      messages: [msg('m1'), msg('m2')],
      reads: [{ roomId: 'r', readerKey: 'u1', messageId: 'm1' }],
    });
    expect(h.unread()).toBe(1);
    h.send('pending');
    h.markRead();
    h.markRead();
    const frames = sentOf(s, 'read');
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ roomId: 'r', messageId: 'm2' });
    reply(s, frames[0]!, { type: 'read.result' });
    await flush();
    expect(h.reads).toContainEqual({
      roomId: 'r',
      readerKey: 'u1',
      messageId: 'm2',
    });
    expect(h.unread()).toBe(0);
    h.markRead();
    expect(sentOf(s, 'read')).toHaveLength(1);
  });

  it('allows marking again after a failed read', async () => {
    const { s, h } = await opened({ messages: [msg('m1')] });
    h.markRead();
    reply(s, lastSent(s, 'read'), { type: 'error', code: 'internal', message: 'x' });
    await flush();
    h.markRead();
    expect(sentOf(s, 'read')).toHaveLength(2);
  });

  it('does nothing without messages or in open rooms', async () => {
    const a = await opened();
    a.h.markRead();
    expect(sentOf(a.s, 'read')).toHaveLength(0);
    const b = await opened({
      room: { ...baseRoom, kind: 'open' },
      messages: [msg('m1')],
    });
    b.h.markRead();
    expect(sentOf(b.s, 'read')).toHaveLength(0);
    expect(b.h.unread()).toBe(0);
  });

  it('counts unread after the own read, excluding own and system messages', async () => {
    const { h } = await opened({
      messages: [msg('m1'), msg('m2', 'u1'), msg('m3', 'system'), msg('m4')],
    });
    expect(h.unread()).toBe(2);
  });

  it('uses the team read key for a team agent who is not a member', async () => {
    const agent: ChatUser = { id: 'a1', teams: ['support'] };
    const { s, h } = await opened(
      {
        room: { ...baseRoom, team: 'support' },
        messages: [msg('m1'), msg('m2'), msg('m3')],
        reads: [
          { roomId: 'r', readerKey: 'team:support', messageId: 'm2' },
          { roomId: 'r', readerKey: 'a1', messageId: 'm1' },
        ],
      },
      agent,
    );
    expect(h.unread()).toBe(1);
    h.markRead();
    reply(s, lastSent(s, 'read'), { type: 'read.result' });
    await flush();
    expect(h.reads).toContainEqual({
      roomId: 'r',
      readerKey: 'team:support',
      messageId: 'm3',
    });
    expect(h.unread()).toBe(0);
  });

  it('a team reader counts only messages from room members', async () => {
    const agent: ChatUser = { id: 'a1', teams: ['support'] };
    const { h } = await opened(
      {
        room: { ...baseRoom, team: 'support' },
        messages: [
          msg('m1'),
          msg('m2', 'a2'),
          msg('m3', 'a1'),
          msg('m4', 'system'),
          msg('m5', 'u1'),
        ],
      },
      agent,
    );
    // u2 and u1 are members; another agent, the reader and system are not
    expect(h.unread()).toBe(2);
  });

  it('falls back to the user key when not a member or on the team', async () => {
    const { h } = await opened(
      {
        room: { ...baseRoom, team: 'support' },
        messages: [msg('m1'), msg('m2')],
        reads: [{ roomId: 'r', readerKey: 'x1', messageId: 'm1' }],
      },
      { id: 'x1' },
    );
    expect(h.unread()).toBe(1);
  });
});

describe('close', () => {
  it('sends close, stops events and lets openRoom create a fresh handle', async () => {
    const { c, s, h } = await opened({ messages: [msg('m1')] });
    const fn = jest.fn();
    h.on('change', fn);
    s.serverSend({ v: 1, type: 'typing', roomId: 'r', userId: 'u2' });
    const pending = h.send('hi');
    const sendFrame = lastSent(s, 'send');
    fn.mockClear();
    h.close();
    h.close();
    expect(sentOf(s, 'close')).toEqual([{ v: 1, type: 'close', roomId: 'r' }]);
    s.serverSend({ v: 1, type: 'message', message: msg('m2') });
    reply(s, sendFrame, { type: 'send.result', message: msg('m3', 'u1') });
    jest.advanceTimersByTime(10000);
    await flush();
    expect(fn).not.toHaveBeenCalled();
    expect(ids(h)).toEqual(['m1', pending.tempId]);
    expect(() => h.send('again')).toThrow(
      expect.objectContaining({ code: 'invalid' }),
    );
    h.typing();
    h.markRead();
    await h.loadOlder();
    expect(sentOf(s, 'typing')).toHaveLength(0);
    expect(sentOf(s, 'read')).toHaveLength(0);

    const p = c.openRoom('r');
    reply(s, lastSent(s, 'open'), openResult());
    const fresh = await p;
    expect(fresh).not.toBe(h);
    expect(sentOf(s, 'open')).toHaveLength(2);
  });

  it('counts references: only the last close closes', async () => {
    const { c, s, h } = await opened();
    expect(await c.openRoom('r')).toBe(h);
    const fn = jest.fn();
    h.on('change', fn);
    h.close();
    expect(sentOf(s, 'close')).toHaveLength(0);
    s.serverSend({ v: 1, type: 'message', message: msg('m1') });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(await c.openRoom('r')).toBe(h);
    h.close();
    expect(sentOf(s, 'close')).toHaveLength(0);
    h.close();
    expect(sentOf(s, 'close')).toHaveLength(1);
    h.close();
    expect(sentOf(s, 'close')).toHaveLength(1);
    s.serverSend({ v: 1, type: 'message', message: msg('m2') });
    expect(fn).toHaveBeenCalledTimes(1);

    const p = c.openRoom('r');
    reply(s, lastSent(s, 'open'), openResult());
    const fresh = await p;
    expect(fresh).not.toBe(h);
    fresh.close();
    expect(sentOf(s, 'close')).toHaveLength(2);
  });

  it('counts concurrent opens that share one request', async () => {
    const { c, s } = await connected();
    const a = c.openRoom('r');
    const b = c.openRoom('r');
    reply(s, lastSent(s, 'open'), openResult());
    const h = await a;
    expect(await b).toBe(h);
    h.close();
    expect(sentOf(s, 'close')).toHaveLength(0);
    h.close();
    expect(sentOf(s, 'close')).toHaveLength(1);
  });

  it('drops the references of a failed open', async () => {
    const { c, s } = await connected();
    const a = c.openRoom('r');
    const b = c.openRoom('r');
    reply(s, lastSent(s, 'open'), {
      type: 'error',
      code: 'forbidden',
      message: 'no',
    });
    await expect(a).rejects.toMatchObject({ code: 'forbidden' });
    await expect(b).rejects.toMatchObject({ code: 'forbidden' });
    const p = c.openRoom('r');
    reply(s, lastSent(s, 'open'), openResult());
    const h = await p;
    h.close();
    expect(sentOf(s, 'close')).toHaveLength(1);
  });

  it('ignores replies that arrive after close', async () => {
    const { s, h } = await opened({ messages: [msg('m2')], hasMore: true });
    const older = h.loadOlder();
    h.markRead();
    h.close();
    reply(s, lastSent(s, 'history'), {
      type: 'history.result',
      messages: [msg('m1')],
      profiles: [],
      hasMore: false,
    });
    reply(s, lastSent(s, 'read'), { type: 'read.result' });
    await older;
    await flush();
    expect(ids(h)).toEqual(['m2']);
    expect(h.reads).toEqual([]);
  });

  it('ignores a reconnect after close', async () => {
    const { s, h } = await opened();
    h.close();
    const s2 = await reconnect(s);
    expect(sentOf(s2, 'open')).toHaveLength(0);
    expect(h.messages).toEqual([]);
  });
});
