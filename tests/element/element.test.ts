/**
 * @jest-environment jsdom
 */
import { createChatClient } from '../../src/client';
import type { ChatUser, Message } from '../../src/client';
import { defineChatElement } from '../../src/element';
import type { NodeChatElement } from '../../src/element';
import { FakeSocket, asWebSocket } from '../fake-socket';

type Frame = Record<string, unknown>;

const me: ChatUser = { id: 'me', name: 'Me' };
const roomOf = (id: string): Frame => ({
  id,
  kind: 'private',
  members: ['me', 'u2'],
  createdAt: 1,
  lastMessageAt: 1,
});
const msg = (id: string, roomId = 'r1', text = `text ${id}`): Message => ({
  id,
  roomId,
  userId: 'u2',
  text,
  createdAt: 1,
});

const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};

const sentOf = (s: FakeSocket, type: string) =>
  s.sent.filter((f) => f['type'] === type);
const openFor = (s: FakeSocket, roomId: string): Frame => {
  const f = sentOf(s, 'open').find((x) => x['roomId'] === roomId);
  if (!f) throw new Error(`no open for ${roomId}`);
  return f;
};
const replyOpen = (s: FakeSocket, roomId: string, messages: Message[] = []) =>
  s.serverSend({
    v: 1,
    reqId: openFor(s, roomId)['reqId'],
    type: 'open.result',
    room: roomOf(roomId),
    messages,
    reads: [],
    profiles: [{ id: 'u2', name: 'Alex' }],
    hasMore: false,
  });
const closedRooms = (s: FakeSocket) => sentOf(s, 'close').map((f) => f['roomId']);

type Events = Record<string, CustomEvent[]>;

function create(
  attrs: Record<string, string>,
  props: Partial<NodeChatElement> = {},
) {
  const el = document.createElement('node-chat') as NodeChatElement;
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  Object.assign(el, props);
  const events: Events = {};
  for (const name of ['chat-ready', 'chat-error', 'chat-message']) {
    events[name] = [];
    el.addEventListener(name, (e) => events[name]!.push(e as CustomEvent));
  }
  document.body.appendChild(el);
  return { el, events };
}

// connects the socket the element created and answers auth
async function ready(user: ChatUser = me): Promise<FakeSocket> {
  await flush();
  const s = FakeSocket.last;
  s.open();
  s.serverSend({ v: 1, type: 'ready', user });
  await flush();
  return s;
}

const q = (el: HTMLElement, part: string) =>
  el.querySelector<HTMLElement>(`[data-part~="${part}"]`);
const titleOf = (el: HTMLElement) => q(el, 'title')?.textContent;

let realWebSocket: typeof WebSocket;

beforeAll(() => {
  defineChatElement();
});
beforeEach(() => {
  FakeSocket.reset();
  realWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = asWebSocket;
});
afterEach(() => {
  document.body.replaceChildren();
  globalThis.WebSocket = realWebSocket;
});

describe('defineChatElement', () => {
  it('defines once and accepts a custom tag', () => {
    const ctor = customElements.get('node-chat');
    expect(ctor).toBeDefined();
    defineChatElement();
    expect(customElements.get('node-chat')).toBe(ctor);
    defineChatElement('my-chat');
    expect(customElements.get('my-chat')).toBeDefined();
    expect(customElements.get('my-chat')).not.toBe(ctor);
  });
});

describe('<node-chat>', () => {
  it('connects, opens the room and renders it', async () => {
    const { el, events } = create(
      { url: 'ws://localhost/chat', room: 'r1' },
      { token: 'tok' },
    );
    expect(el.hasAttribute('data-node-chat')).toBe(true);
    expect(document.getElementById('node-chat-styles')).toBeTruthy();
    const s = await ready();
    expect(s.url).toBe('ws://localhost/chat');
    expect(s.sent[0]).toMatchObject({ type: 'auth', token: 'tok' });
    replyOpen(s, 'r1', [msg('m1')]);
    await flush();
    expect(titleOf(el)).toBe('Alex');
    expect(q(el, 'bubbleOther')?.textContent).toContain('text m1');
    expect(events['chat-ready']).toHaveLength(1);
    const ev = events['chat-ready']![0]!;
    expect(ev.bubbles).toBe(true);
    expect(ev.composed).toBe(true);
    expect(ev.target).toBe(el);
    expect(ev.detail).toEqual({ user: me });
    expect(q(el, 'input')?.getAttribute('placeholder')).toBe('Write a message…');
  });

  it('renders broadcast html as text and fires chat-message', async () => {
    const { el, events } = create(
      { url: 'ws://localhost/chat', room: 'r1' },
      { token: 'tok' },
    );
    const s = await ready();
    replyOpen(s, 'r1');
    await flush();
    const evil = '<img src=x onerror="window.pwned=1">';
    s.serverSend({ v: 1, type: 'message', message: msg('m2', 'r1', evil) });
    s.serverSend({ v: 1, type: 'message', message: msg('x1', 'other') });
    await flush();
    expect(el.querySelector('img')).toBeNull();
    expect(q(el, 'bubble')?.textContent).toContain(evil);
    expect((window as unknown as { pwned?: unknown }).pwned).toBeUndefined();
    expect(events['chat-message']!.map((e) => e.detail)).toEqual([
      msg('m2', 'r1', evil),
    ]);
  });

  it('sends what the user types', async () => {
    const { el } = create(
      { url: 'ws://localhost/chat', room: 'r1' },
      { token: 'tok' },
    );
    const s = await ready();
    replyOpen(s, 'r1');
    await flush();
    const input = q(el, 'input') as HTMLTextAreaElement;
    input.value = 'hello';
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }),
    );
    expect(sentOf(s, 'send')[0]).toMatchObject({ roomId: 'r1', text: 'hello' });
    expect(q(el, 'status')?.textContent).toBe('Sending…');
  });

  it('uses a placeholder attribute', async () => {
    const { el } = create(
      { url: 'ws://localhost/chat', room: 'r1', placeholder: 'Ask us' },
      { token: 'tok' },
    );
    const s = await ready();
    replyOpen(s, 'r1');
    await flush();
    const input = q(el, 'input') as HTMLTextAreaElement;
    expect(input.placeholder).toBe('Ask us');
    expect(input.getAttribute('aria-label')).toBe('Ask us');
    input.value = 'draft';
    el.setAttribute('placeholder', 'Say hi');
    expect(q(el, 'input')).toBe(input);
    expect(input.placeholder).toBe('Say hi');
    expect(input.getAttribute('aria-label')).toBe('Say hi');
    expect(input.value).toBe('draft');
    el.removeAttribute('placeholder');
    expect(input.placeholder).toBe('Write a message…');
  });

  it('re-applies classNames set after render', async () => {
    const { el } = create(
      { url: 'ws://localhost/chat', room: 'r1' },
      { token: 'tok', classNames: { bubble: 'old' } },
    );
    const s = await ready();
    replyOpen(s, 'r1', [msg('m1')]);
    await flush();
    expect(q(el, 'bubble')?.classList.contains('old')).toBe(true);
    el.classNames = { bubble: 'rounded-xl', root: 'shadow' };
    expect(el.classNames).toEqual({ bubble: 'rounded-xl', root: 'shadow' });
    expect(q(el, 'bubble')?.classList.contains('old')).toBe(false);
    expect(q(el, 'bubble')?.classList.contains('rounded-xl')).toBe(true);
    expect(q(el, 'root')?.classList.contains('shadow')).toBe(true);
  });

  it('is not targeted by default styles when unstyled', async () => {
    const { el } = create(
      { url: 'ws://localhost/chat', room: 'r1' },
      { token: 'tok' },
    );
    const s = await ready();
    replyOpen(s, 'r1', [msg('m1')]);
    await flush();
    const style = document.getElementById('node-chat-styles') as HTMLStyleElement;
    const selectors: string[] = [];
    const walk = (rules: CSSRuleList) => {
      for (const rule of Array.from(rules)) {
        if (rule instanceof CSSStyleRule) selectors.push(rule.selectorText);
        else if (rule instanceof CSSMediaRule) walk(rule.cssRules);
      }
    };
    walk(style.sheet!.cssRules);
    expect(selectors.length).toBeGreaterThan(10);
    const all = [el, ...Array.from(el.querySelectorAll('*'))];
    const targeted = () =>
      all.filter((n) => selectors.some((sel) => n.matches(sel)));
    expect(targeted()).toContain(el);
    expect(targeted()).toContain(q(el, 'bubble'));
    el.setAttribute('unstyled', '');
    expect(targeted()).toEqual([]);
  });

  it('closes the old handle and opens the new room when room changes', async () => {
    const { el } = create(
      { url: 'ws://localhost/chat', room: 'r1' },
      { token: 'tok' },
    );
    const s = await ready();
    replyOpen(s, 'r1', [msg('m1')]);
    await flush();
    el.setAttribute('room', 'r2');
    await flush();
    expect(closedRooms(s)).toEqual(['r1']);
    replyOpen(s, 'r2', [msg('m9', 'r2')]);
    await flush();
    expect(el.querySelectorAll('[data-part~="root"]')).toHaveLength(1);
    expect(el.querySelector('[data-message-id="m9"]')).toBeTruthy();
    expect(el.querySelector('[data-message-id="m1"]')).toBeNull();
  });

  it('keeps only the latest room after rapid changes', async () => {
    const { el } = create(
      { url: 'ws://localhost/chat', room: 'r1' },
      { token: 'tok' },
    );
    const s = await ready();
    el.setAttribute('room', 'r2');
    el.setAttribute('room', 'r3');
    await flush();
    replyOpen(s, 'r3', [msg('m3', 'r3')]);
    replyOpen(s, 'r2', [msg('m2', 'r2')]);
    replyOpen(s, 'r1', [msg('m1', 'r1')]);
    await flush();
    expect(el.querySelectorAll('[data-part~="root"]')).toHaveLength(1);
    expect(
      Array.from(el.querySelectorAll('[data-message-id]')).map((n) =>
        n.getAttribute('data-message-id'),
      ),
    ).toEqual(['m3']);
    expect(closedRooms(s).sort()).toEqual(['r1', 'r2']);
  });

  it('does not close a handle shared by the room it switched back to', async () => {
    const { el } = create(
      { url: 'ws://localhost/chat', room: 'r1' },
      { token: 'tok' },
    );
    const s = await ready();
    el.setAttribute('room', 'r2');
    el.setAttribute('room', 'r1');
    await flush();
    replyOpen(s, 'r1', [msg('m1', 'r1')]);
    replyOpen(s, 'r2', [msg('m2', 'r2')]);
    await flush();
    expect(el.querySelector('[data-message-id="m1"]')).toBeTruthy();
    expect(closedRooms(s)).toEqual(['r2']);
    s.serverSend({ v: 1, type: 'message', message: msg('m5', 'r1') });
    await flush();
    expect(el.querySelector('[data-message-id="m5"]')).toBeTruthy();
  });

  it('clears the room when the attribute is removed', async () => {
    const { el } = create(
      { url: 'ws://localhost/chat', room: 'r1' },
      { token: 'tok' },
    );
    const s = await ready();
    replyOpen(s, 'r1');
    await flush();
    el.removeAttribute('room');
    await flush();
    expect(q(el, 'root')).toBeNull();
    expect(closedRooms(s)).toEqual(['r1']);
  });

  it('closes the client it created when removed', async () => {
    const { el } = create(
      { url: 'ws://localhost/chat', room: 'r1' },
      { token: 'tok' },
    );
    const s = await ready();
    replyOpen(s, 'r1');
    await flush();
    el.remove();
    expect(s.closedByClient).toBe(true);
    expect(el.children).toHaveLength(0);
  });

  it('closes only its room handle for a passed-in client', async () => {
    const client = createChatClient({
      url: 'ws://localhost/shared',
      token: 't',
      WebSocket: asWebSocket,
    });
    const { el, events } = create({ room: 'r1' }, { client });
    expect(el.client).toBe(client);
    const s = await ready();
    expect(s.url).toBe('ws://localhost/shared');
    replyOpen(s, 'r1', [msg('m1')]);
    await flush();
    expect(events['chat-ready']).toHaveLength(1);
    el.remove();
    expect(s.closedByClient).toBe(false);
    expect(client.status).toBe('open');
    expect(closedRooms(s)).toEqual(['r1']);
    client.close();
  });

  it('reports a missing url and client as invalid', async () => {
    const { el, events } = create({ room: 'r1' });
    await flush();
    expect(events['chat-error']!.map((e) => e.detail)).toEqual([
      { code: 'invalid', message: 'node-chat needs a url or a client' },
    ]);
    expect(q(el, 'error')?.textContent).toBe('node-chat needs a url or a client');
    expect(q(el, 'error')?.hidden).toBe(false);
    expect(FakeSocket.instances).toHaveLength(0);
  });

  it('reports an unauthorized connection once and shows it', async () => {
    const { el, events } = create(
      { url: 'ws://localhost/chat', room: 'r1' },
      { token: 'bad', classNames: { error: 'err' } },
    );
    await flush();
    FakeSocket.last.open();
    FakeSocket.last.serverClose(4001);
    await flush();
    expect(events['chat-error']!.map((e) => e.detail)).toEqual([
      { code: 'unauthorized', message: 'unauthorized' },
    ]);
    const error = q(el, 'error');
    expect(error?.hidden).toBe(false);
    expect(error?.textContent).toBe('unauthorized');
    expect(error?.className).toBe('err');
    expect(q(el, 'root')).toBeTruthy();
    expect(events['chat-ready']).toHaveLength(0);
  });

  it('reports a room it cannot open', async () => {
    const { el, events } = create(
      { url: 'ws://localhost/chat', room: 'r1' },
      { token: 'tok' },
    );
    const s = await ready();
    s.serverSend({
      v: 1,
      reqId: openFor(s, 'r1')['reqId'],
      type: 'error',
      code: 'forbidden',
      message: 'no access',
    });
    await flush();
    expect(events['chat-error']!.map((e) => e.detail)).toEqual([
      { code: 'forbidden', message: 'no access' },
    ]);
    expect(q(el, 'error')?.textContent).toBe('no access');
    expect(q(el, 'form')).toBeNull();
  });

  it('shows connection errors inside an open room', async () => {
    const { el, events } = create(
      { url: 'ws://localhost/chat', room: 'r1' },
      { token: 'tok' },
    );
    const s = await ready();
    replyOpen(s, 'r1');
    await flush();
    s.serverSend({
      v: 1,
      type: 'error',
      code: 'rate_limited',
      message: 'slow down',
    });
    await flush();
    expect(events['chat-error']!.map((e) => e.detail)).toEqual([
      { code: 'rate_limited', message: 'slow down' },
    ]);
    const errors = el.querySelectorAll('[data-part~="error"]');
    expect(errors).toHaveLength(1);
    expect(errors[0]!.textContent).toBe('slow down');
  });

  it('reports room handle errors', async () => {
    const { el, events } = create(
      { url: 'ws://localhost/chat', room: 'r1' },
      { token: 'tok' },
    );
    const s = await ready();
    replyOpen(s, 'r1');
    await flush();
    const input = q(el, 'input') as HTMLTextAreaElement;
    input.value = 'x'.repeat(4001);
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }),
    );
    expect(events['chat-error']!.map((e) => e.detail)).toEqual([
      { code: 'too_long', message: 'message too long' },
    ]);
  });

  it('re-applies classNames to a shown error', async () => {
    const { el } = create({ room: 'r1' });
    await flush();
    el.classNames = { error: 'boxed' };
    expect(q(el, 'error')?.className).toBe('boxed');
    el.classNames = null as never;
    expect(el.classNames).toEqual({});
    expect(q(el, 'error')?.className).toBe('');
  });

  it('is ready without a room', async () => {
    const { el, events } = create({ url: 'ws://localhost/chat' }, { token: 'tok' });
    const s = await ready();
    expect(events['chat-ready']).toHaveLength(1);
    expect(sentOf(s, 'open')).toHaveLength(0);
    expect(el.children).toHaveLength(0);
  });

  it('ignores messages before a room is open', async () => {
    const { events } = create(
      { url: 'ws://localhost/chat', room: 'r1' },
      { token: 'tok' },
    );
    const s = await ready();
    s.serverSend({ v: 1, type: 'message', message: msg('m0') });
    await flush();
    expect(events['chat-message']).toHaveLength(0);
  });

  it('closes a shared handle that opens after removal', async () => {
    const client = createChatClient({
      url: 'ws://localhost/shared',
      token: 't',
      WebSocket: asWebSocket,
    });
    const { el } = create({ room: 'r1' }, { client });
    const s = await ready();
    el.remove();
    replyOpen(s, 'r1');
    await flush();
    expect(closedRooms(s)).toEqual(['r1']);
    expect(client.status).toBe('open');
    client.close();
  });

  it('drops an open error for a room it already left', async () => {
    const { el, events } = create(
      { url: 'ws://localhost/chat', room: 'r1' },
      { token: 'tok' },
    );
    const s = await ready();
    el.setAttribute('room', 'r2');
    s.serverSend({
      v: 1,
      reqId: openFor(s, 'r1')['reqId'],
      type: 'error',
      code: 'forbidden',
      message: 'no access',
    });
    replyOpen(s, 'r2');
    await flush();
    expect(events['chat-error']).toHaveLength(0);
    expect(q(el, 'form')).toBeTruthy();
  });

  it('drops a connect failure after removal', async () => {
    const client = createChatClient({
      url: 'ws://localhost/shared',
      token: 't',
      WebSocket: asWebSocket,
      reconnect: false,
    });
    const { el, events } = create({ room: 'r1' }, { client });
    await flush();
    el.remove();
    FakeSocket.last.serverClose(1006);
    await flush();
    expect(events['chat-error']).toHaveLength(0);
  });

  it('ignores setting the same client or a client while detached', () => {
    const client = createChatClient({
      url: 'ws://localhost/a',
      token: 't',
      WebSocket: asWebSocket,
    });
    const el = document.createElement('node-chat') as NodeChatElement;
    el.client = client;
    el.client = client;
    el.token = 'x';
    expect(FakeSocket.instances).toHaveLength(0);
  });

  it('waits for a token before connecting', async () => {
    const { el, events } = create({ url: 'ws://localhost/chat', room: 'r1' });
    await flush();
    expect(FakeSocket.instances).toHaveLength(0);
    expect(events['chat-error']).toHaveLength(0);
    el.token = 'late';
    expect(el.token).toBe('late');
    await flush();
    FakeSocket.last.open();
    expect(FakeSocket.last.sent[0]).toMatchObject({ type: 'auth', token: 'late' });
  });

  it.each([
    ['a function', () => 'fn-tok'],
    ['an async function', async () => 'fn-tok'],
  ])('accepts %s as the token', async (_name, token) => {
    const { el } = create({ url: 'ws://localhost/chat', room: 'r1' }, { token });
    expect(el.token).toBe(token);
    await flush();
    FakeSocket.last.open();
    expect(FakeSocket.last.sent[0]).toMatchObject({ type: 'auth', token: 'fn-tok' });
  });

  it('uses a new token on the next reconnect without restarting', async () => {
    jest.useFakeTimers();
    try {
      const { el } = create(
        { url: 'ws://localhost/chat', room: 'r1' },
        { token: 'one' },
      );
      const s = await ready();
      replyOpen(s, 'r1');
      await flush();
      el.token = 'two';
      await flush();
      expect(FakeSocket.instances).toHaveLength(1);
      expect(s.closedByClient).toBe(false);
      expect(q(el, 'form')).toBeTruthy();
      s.serverClose(1006);
      jest.advanceTimersByTime(1000);
      await flush();
      const s2 = FakeSocket.last;
      expect(s2).not.toBe(s);
      s2.open();
      expect(s2.sent[0]).toMatchObject({ type: 'auth', token: 'two' });
    } finally {
      jest.useRealTimers();
    }
  });

  it('retries with a new token after an unauthorized close', async () => {
    const { el } = create(
      { url: 'ws://localhost/chat', room: 'r1' },
      { token: 'bad' },
    );
    await flush();
    FakeSocket.last.open();
    FakeSocket.last.serverClose(4001);
    await flush();
    expect(q(el, 'error')?.textContent).toBe('unauthorized');
    el.token = 'good';
    await flush();
    expect(FakeSocket.instances).toHaveLength(2);
    expect(q(el, 'error')).toBeNull();
    FakeSocket.last.open();
    expect(FakeSocket.last.sent[0]).toMatchObject({ type: 'auth', token: 'good' });
  });

  describe('a failed first connect', () => {
    beforeEach(() => {
      jest.useFakeTimers();
      jest.spyOn(Math, 'random').mockReturnValue(1);
    });
    afterEach(() => {
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    it('retries with backoff and clears the error once connected', async () => {
      const { el, events } = create(
        { url: 'ws://localhost/chat', room: 'r1' },
        { token: 't' },
      );
      await flush();
      FakeSocket.last.serverClose(1006);
      await flush();
      expect(q(el, 'error')?.textContent).toBe('connection closed (1006)');
      jest.advanceTimersByTime(499);
      await flush();
      expect(FakeSocket.instances).toHaveLength(1);
      jest.advanceTimersByTime(1);
      await flush();
      expect(FakeSocket.instances).toHaveLength(2);
      FakeSocket.last.serverClose(4002);
      await flush();
      expect(q(el, 'error')?.textContent).toBe('connection closed (4002)');
      jest.advanceTimersByTime(999);
      await flush();
      expect(FakeSocket.instances).toHaveLength(2);
      jest.advanceTimersByTime(1);
      const s = await ready();
      expect(FakeSocket.instances).toHaveLength(3);
      replyOpen(s, 'r1');
      await flush();
      expect(q(el, 'error')?.hidden).toBe(true);
      expect(q(el, 'form')).toBeTruthy();
      expect(events['chat-ready']).toHaveLength(1);
      // reported once for the whole failure streak
      expect(events['chat-error']!.map((e) => e.detail.code)).toEqual(['internal']);
    });

    it('stops retrying once removed', async () => {
      const { el } = create(
        { url: 'ws://localhost/chat', room: 'r1' },
        { token: 't' },
      );
      await flush();
      FakeSocket.last.serverClose(1006);
      await flush();
      el.remove();
      jest.advanceTimersByTime(60000);
      await flush();
      expect(FakeSocket.instances).toHaveLength(1);
    });

    it('does not retry an unauthorized connect', async () => {
      create({ url: 'ws://localhost/chat', room: 'r1' }, { token: 'bad' });
      await flush();
      FakeSocket.last.open();
      FakeSocket.last.serverClose(4001);
      await flush();
      jest.advanceTimersByTime(60000);
      await flush();
      expect(FakeSocket.instances).toHaveLength(1);
    });

    it('retries a passed-in client too', async () => {
      const client = createChatClient({
        url: 'ws://localhost/shared',
        token: 't',
        WebSocket: asWebSocket,
        reconnect: false,
      });
      const { el } = create({ room: 'r1' }, { client });
      await flush();
      FakeSocket.last.serverClose(1006);
      await flush();
      jest.advanceTimersByTime(500);
      const s = await ready();
      replyOpen(s, 'r1');
      await flush();
      expect(q(el, 'form')).toBeTruthy();
      expect(q(el, 'error')?.hidden).toBe(true);
    });
  });

  it('keeps developer children', async () => {
    const el = document.createElement('node-chat') as NodeChatElement;
    el.setAttribute('url', 'ws://localhost/chat');
    el.setAttribute('room', 'r1');
    el.token = 'tok';
    const mine = document.createElement('p');
    el.appendChild(mine);
    document.body.appendChild(el);
    const s = await ready();
    replyOpen(s, 'r1');
    await flush();
    expect(q(el, 'root')).toBeTruthy();
    el.remove();
    expect(Array.from(el.children)).toEqual([mine]);
  });

  it('keeps a second element on the same client and room live', async () => {
    const client = createChatClient({
      url: 'ws://localhost/shared',
      token: 't',
      WebSocket: asWebSocket,
    });
    const a = create({ room: 'r1' }, { client });
    const b = create({ room: 'r1' }, { client });
    const s = await ready();
    expect(FakeSocket.instances).toHaveLength(1);
    replyOpen(s, 'r1');
    await flush();
    a.el.remove();
    expect(closedRooms(s)).toEqual([]);
    s.serverSend({ v: 1, type: 'message', message: msg('m7') });
    await flush();
    expect(b.el.querySelector('[data-message-id="m7"]')).toBeTruthy();
    expect(b.events['chat-message']).toHaveLength(1);
    b.el.remove();
    expect(closedRooms(s)).toEqual(['r1']);
    client.close();
  });

  it('applies properties set before the element was defined', async () => {
    const client = createChatClient({
      url: 'ws://localhost/early',
      token: 't',
      WebSocket: asWebSocket,
    });
    const el = document.createElement('early-chat') as NodeChatElement;
    el.setAttribute('room', 'r1');
    el.client = client;
    el.classNames = { root: 'early-root' };
    el.token = 'unused';
    document.body.appendChild(el);
    defineChatElement('early-chat');
    expect(Object.prototype.hasOwnProperty.call(el, 'client')).toBe(false);
    expect(el.client).toBe(client);
    expect(el.token).toBe('unused');
    const s = await ready();
    expect(s.url).toBe('ws://localhost/early');
    replyOpen(s, 'r1');
    await flush();
    expect(q(el, 'root')?.className).toBe('early-root');
    client.close();
  });

  it('restarts when the url changes', async () => {
    const { el } = create(
      { url: 'ws://localhost/one', room: 'r1' },
      { token: 'tok' },
    );
    const s = await ready();
    el.setAttribute('url', 'ws://localhost/two');
    await flush();
    expect(s.closedByClient).toBe(true);
    expect(FakeSocket.last.url).toBe('ws://localhost/two');
  });

  it('ignores a connection that finishes after removal', async () => {
    const { el, events } = create(
      { url: 'ws://localhost/chat', room: 'r1' },
      { token: 'tok' },
    );
    await flush();
    const s = FakeSocket.last;
    el.remove();
    s.open();
    s.serverSend({ v: 1, type: 'ready', user: me });
    await flush();
    expect(sentOf(s, 'open')).toHaveLength(0);
    expect(events['chat-ready']).toHaveLength(0);
  });

  it('starts again when re-attached', async () => {
    const { el } = create(
      { url: 'ws://localhost/chat', room: 'r1' },
      { token: 'tok' },
    );
    await ready();
    el.remove();
    document.body.appendChild(el);
    const s2 = await ready();
    replyOpen(s2, 'r1', [msg('m1')]);
    await flush();
    expect(el.querySelectorAll('[data-part~="root"]')).toHaveLength(1);
  });

  it('swaps a passed-in client', async () => {
    const a = createChatClient({
      url: 'ws://localhost/a',
      token: 't',
      WebSocket: asWebSocket,
    });
    const b = createChatClient({
      url: 'ws://localhost/b',
      token: 't',
      WebSocket: asWebSocket,
    });
    const { el } = create({ room: 'r1' }, { client: a });
    const sa = await ready();
    replyOpen(sa, 'r1');
    await flush();
    el.client = b;
    await flush();
    expect(closedRooms(sa)).toEqual(['r1']);
    expect(a.status).toBe('open');
    expect(FakeSocket.last.url).toBe('ws://localhost/b');
    a.close();
    b.close();
  });
});

describe('<node-chat view="inbox">', () => {
  const summaries = (...ids: string[]) =>
    ids.map((id) => ({
      room: roomOf(id),
      lastMessage: msg(`m-${id}`, id),
      unread: 1,
    }));
  const replyRooms = (s: FakeSocket, ids: string[]) => {
    const f = sentOf(s, 'rooms').pop()!;
    s.serverSend({
      v: 1,
      reqId: f['reqId'],
      type: 'rooms.result',
      rooms: summaries(...ids),
      hasMore: false,
    });
  };
  const items = (el: HTMLElement) =>
    Array.from(el.querySelectorAll<HTMLElement>('[data-part~="roomItem"]'));

  async function inbox() {
    const made = create(
      { url: 'ws://localhost/chat', view: 'inbox' },
      { token: 'tok' },
    );
    const s = await ready();
    replyRooms(s, ['r1', 'r2']);
    await flush();
    return { ...made, s };
  }

  it('shows the inbox and fires chat-ready', async () => {
    const { el, events } = await inbox();
    expect(items(el)).toHaveLength(2);
    expect(q(el, 'root')).toBeNull();
    expect(events['chat-ready']).toHaveLength(1);
  });

  it('opens the room on select, then goes back to a refreshed inbox', async () => {
    const { el, s } = await inbox();
    items(el)[0]!.click();
    await flush();
    replyOpen(s, 'r1', [msg('m1')]);
    await flush();
    expect(q(el, 'inbox')).toBeNull();
    expect(q(el, 'bubbleOther')?.textContent).toContain('text m1');
    q(el, 'back')!.click();
    await flush();
    expect(closedRooms(s)).toEqual(['r1']);
    expect(q(el, 'root')).toBeNull();
    replyRooms(s, ['r2']);
    await flush();
    expect(items(el)).toHaveLength(1);
    expect(sentOf(s, 'rooms')).toHaveLength(2);
  });

  it('keeps the inbox when room-select is prevented', async () => {
    const { el, s } = await inbox();
    const seen: unknown[] = [];
    el.addEventListener('room-select', (e) => {
      seen.push((e as CustomEvent).detail);
      e.preventDefault();
    });
    items(el)[1]!.click();
    await flush();
    expect(seen).toEqual([{ roomId: 'r2' }]);
    expect(sentOf(s, 'open')).toHaveLength(0);
    expect(items(el)).toHaveLength(2);
  });

  it('reports a failed open and keeps the inbox', async () => {
    const { el, s, events } = await inbox();
    items(el)[0]!.click();
    await flush();
    s.serverSend({
      v: 1,
      reqId: openFor(s, 'r1')['reqId'],
      type: 'error',
      code: 'forbidden',
      message: 'no access',
    });
    await flush();
    expect(events['chat-error']).toHaveLength(1);
    expect(items(el)).toHaveLength(2);
    expect(q(el, 'error')?.textContent).toBe('no access');
  });

  it('releases a room that resolves after the element moved on', async () => {
    const client = createChatClient({
      url: 'ws://localhost/a',
      token: 't',
      WebSocket: asWebSocket,
    });
    const { el } = create({ view: 'inbox' }, { client });
    const s = await ready();
    replyRooms(s, ['r1']);
    await flush();
    items(el)[0]!.click();
    await flush();
    el.remove();
    replyOpen(s, 'r1');
    await flush();
    expect(closedRooms(s)).toEqual(['r1']);
    client.close();
  });

  it('applies class names to the inbox', async () => {
    const { el } = await inbox();
    el.classNames = { roomItem: 'p-3' };
    expect(el.querySelectorAll('.p-3')).toHaveLength(2);
  });

  it('switches between room and inbox when view changes', async () => {
    const { el } = await inbox();
    expect(items(el)).toHaveLength(2);
    el.setAttribute('room', 'r1');
    el.setAttribute('view', 'room');
    await flush();
    const s2 = FakeSocket.last;
    s2.open();
    s2.serverSend({ v: 1, type: 'ready', user: me });
    await flush();
    replyOpen(s2, 'r1', [msg('m1')]);
    await flush();
    expect(items(el)).toHaveLength(0);
    expect(q(el, 'bubbleOther')?.textContent).toContain('text m1');
    expect(el.querySelectorAll('[style]')).toHaveLength(0);
  });
});
