/**
 * @jest-environment jsdom
 */
import { ChatRequestError } from '../../src/client';
import type {
  Message,
  PendingMessage,
  ReadState,
  RoomHandle,
  RoomView,
  UserProfile,
} from '../../src/client';
import { renderRoom } from '../../src/element/room-view';
import type { ClassNames } from '../../src/element/class-names';

type FakeHandle = RoomHandle & {
  set(patch: Partial<State>): void;
  fail(e: ChatRequestError): void;
  sendMock: jest.Mock;
  retryMock: jest.Mock;
  typingMock: jest.Mock;
  markReadMock: jest.Mock;
  loadOlderMock: jest.Mock;
  closeMock: jest.Mock;
  listeners: number;
};

type State = {
  room: RoomView;
  messages: Array<Message | PendingMessage>;
  reads: ReadState[];
  hasMore: boolean;
  typingUserIds: string[];
};

const baseRoom: RoomView = {
  id: 'r1',
  kind: 'private',
  members: ['me', 'u2'],
  createdAt: 1,
  lastMessageAt: 1,
};

const msg = (id: string, userId = 'u2', text = `text ${id}`): Message => ({
  id,
  roomId: 'r1',
  userId,
  text,
  createdAt: Date.UTC(2026, 0, 1, 10, 30),
});

const pendingMsg = (
  tempId: string,
  status: 'sending' | 'failed',
): PendingMessage => ({
  ...msg(tempId, 'me', `pending ${tempId}`),
  tempId,
  status,
});

function fakeHandle(init: Partial<State> = {}): FakeHandle {
  const state: State = {
    room: baseRoom,
    messages: [],
    reads: [],
    hasMore: false,
    typingUserIds: [],
    ...init,
  };
  const change = new Set<() => void>();
  const errors = new Set<(e: ChatRequestError) => void>();
  const h = {
    get room() {
      return state.room;
    },
    get messages() {
      return state.messages;
    },
    get reads() {
      return state.reads;
    },
    get hasMore() {
      return state.hasMore;
    },
    get typingUserIds() {
      return state.typingUserIds;
    },
    get listeners() {
      return change.size + errors.size;
    },
    sendMock: jest.fn(),
    retryMock: jest.fn(),
    typingMock: jest.fn(),
    markReadMock: jest.fn(),
    loadOlderMock: jest.fn(() => Promise.resolve()),
    closeMock: jest.fn(),
    loadOlder() {
      return h.loadOlderMock() as Promise<void>;
    },
    send(text: string) {
      return h.sendMock(text) as PendingMessage;
    },
    retry(id: string) {
      h.retryMock(id);
    },
    typing() {
      h.typingMock();
    },
    markRead() {
      h.markReadMock();
    },
    unread: () => 0,
    close() {
      h.closeMock();
    },
    on(event: 'change' | 'error', fn: (e: never) => void) {
      const set = (event === 'change' ? change : errors) as Set<unknown>;
      set.add(fn);
      return () => set.delete(fn);
    },
    set(patch: Partial<State>) {
      Object.assign(state, patch);
      for (const fn of change) fn();
    },
    fail(e: ChatRequestError) {
      for (const fn of errors) fn(e);
    },
  };
  return h as unknown as FakeHandle;
}

const profiles: Record<string, UserProfile> = {
  u2: { id: 'u2', name: 'Alex', avatarUrl: 'https://cdn.example/a.png' },
  u3: { id: 'u3', name: 'Sam', avatarUrl: 'javascript:alert(1)' },
  u4: { id: 'u4', name: 'Kim', avatarUrl: 'not a url' },
  u5: { id: 'u5', avatarUrl: 'data:image/svg+xml,<svg onload=alert(1)>' },
  u6: { id: 'u6', avatarUrl: '//evil.example/a.png' },
  u7: { id: 'u7', avatarUrl: '  javascript:alert(1)' },
  u8: { id: 'u8', avatarUrl: 'http://cdn.example/b.png' },
};

function mount(
  handle: FakeHandle,
  extra: { classNames?: ClassNames; onBack?: () => void; onError?: jest.Mock } = {},
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const view = renderRoom(container, handle, {
    me: 'me',
    profile: (id) => profiles[id],
    classNames: extra.classNames ?? {},
    placeholder: 'Write a message…',
    onBack: extra.onBack,
    onError: extra.onError,
  });
  const q = <T extends Element = HTMLElement>(part: string) =>
    container.querySelector<T & Element>(`[data-part~="${part}"]`) as T;
  const qa = (part: string) =>
    Array.from(container.querySelectorAll<HTMLElement>(`[data-part~="${part}"]`));
  return { container, view, q, qa };
}

// jsdom has no layout; scroll metrics are stubbed per element
function stubScroll(
  el: HTMLElement,
  m: { scrollHeight: number | (() => number); clientHeight: number },
) {
  let top = 0;
  const height = () =>
    typeof m.scrollHeight === 'function' ? m.scrollHeight() : m.scrollHeight;
  Object.defineProperty(el, 'scrollHeight', {
    configurable: true,
    get: height,
  });
  Object.defineProperty(el, 'clientHeight', {
    configurable: true,
    get: () => m.clientHeight,
  });
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => top,
    set: (v: number) => {
      top = Math.max(0, Math.min(v, height() - m.clientHeight));
    },
  });
}

const count = (list: HTMLElement) =>
  list.querySelectorAll('[data-part~="bubble"], [data-part~="system"]').length;

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

afterEach(() => {
  document.body.replaceChildren();
  delete (window as unknown as { pwned?: unknown }).pwned;
});

describe('renderRoom', () => {
  it('renders html in message text as literal text', () => {
    const evil = '<img src=x onerror="window.pwned=1">';
    const { container, qa } = mount(
      fakeHandle({ messages: [msg('m1', 'u2', evil)] }),
    );
    const imgs = Array.from(container.querySelectorAll('img'));
    expect(imgs.map((i) => i.getAttribute('src'))).toEqual([
      'https://cdn.example/a.png',
    ]);
    expect(qa('bubble')[0]!.textContent).toContain(evil);
    expect((window as unknown as { pwned?: unknown }).pwned).toBeUndefined();
  });

  it('builds the layout with accessible controls', () => {
    const onBack = jest.fn();
    const { q } = mount(
      fakeHandle({ room: { ...baseRoom, meta: { title: 'Bike <b>' } } }),
      { onBack },
    );
    expect(q('root')).toBeTruthy();
    expect(q('title').textContent).toBe('Bike <b>');
    const list = q('list');
    expect(list.getAttribute('role')).toBe('log');
    expect(list.getAttribute('aria-live')).toBe('polite');
    const input = q<HTMLTextAreaElement>('input');
    expect(input.tagName).toBe('TEXTAREA');
    expect(input.getAttribute('aria-label')).toBe('Write a message…');
    expect(input.placeholder).toBe('Write a message…');
    expect(input.maxLength).toBe(4000);
    expect(q('form').tagName).toBe('FORM');
    expect(q<HTMLButtonElement>('sendButton').type).toBe('submit');
    const back = q<HTMLButtonElement>('back');
    expect(back.type).toBe('button');
    back.click();
    expect(onBack).toHaveBeenCalled();
    expect(q('empty').hidden).toBe(false);
    expect(q('typing').hidden).toBe(true);
    expect(q('error').hidden).toBe(true);
  });

  it('renders an html room title as text', () => {
    const evil = '<img src=x onerror="window.pwned=1">';
    const { container, q } = mount(
      fakeHandle({ room: { ...baseRoom, meta: { title: evil } } }),
    );
    expect(q('title').textContent).toBe(evil);
    expect(container.querySelector('img')).toBeNull();
    expect((window as unknown as { pwned?: unknown }).pwned).toBeUndefined();
  });

  it('omits the back button without onBack', () => {
    const { q } = mount(fakeHandle());
    expect(q('back')).toBeNull();
  });

  it('titles from teamName, then the other member, then the room id', () => {
    const h = fakeHandle({
      room: { ...baseRoom, team: 'support', teamName: 'Support' },
    });
    const { q } = mount(h);
    expect(q('title').textContent).toBe('Support');
    h.set({ room: baseRoom });
    expect(q('title').textContent).toBe('Alex');
    h.set({ room: { ...baseRoom, members: ['me', 'zz'] } });
    expect(q('title').textContent).toBe('zz');
    h.set({ room: { ...baseRoom, kind: 'open', members: [] } });
    expect(q('title').textContent).toBe('r1');
  });

  it('marks own and other bubbles with parts and classes', () => {
    const { qa } = mount(
      fakeHandle({ messages: [msg('m1', 'u2'), msg('m2', 'me')] }),
      {
        classNames: { bubble: 'b-base', bubbleOwn: 'b-own', bubbleOther: 'b-other' },
      },
    );
    const [other, own] = qa('bubble');
    expect(other!.getAttribute('data-part')).toBe('bubble bubbleOther');
    expect(own!.getAttribute('data-part')).toBe('bubble bubbleOwn');
    expect(other!.className).toBe('b-base b-other');
    expect(own!.className).toBe('b-base b-own');
  });

  it('renders system messages as notes without an author', () => {
    const { q, qa } = mount(
      fakeHandle({ messages: [msg('m1', 'system', 'Chat started')] }),
    );
    const note = q('system');
    expect(note.textContent).toContain('Chat started');
    expect(qa('bubble')).toHaveLength(0);
    expect(qa('author')).toHaveLength(0);
  });

  it('shows author names from profiles, falling back to the user id', () => {
    const { qa } = mount(
      fakeHandle({
        messages: [msg('m1', 'u2'), msg('m2', 'nobody'), msg('m3', 'me')],
      }),
    );
    expect(qa('author').map((a) => a.textContent)).toEqual(['Alex', 'nobody']);
  });

  it('sets avatar src only for http(s) urls', () => {
    const { container } = mount(
      fakeHandle({
        messages: ['u2', 'u3', 'u4', 'u5', 'u6', 'u7', 'u8'].map((u, i) =>
          msg(`m${i}`, u),
        ),
      }),
    );
    const imgs = Array.from(container.querySelectorAll('img'));
    expect(imgs.map((i) => i.getAttribute('src'))).toEqual([
      'https://cdn.example/a.png',
      'http://cdn.example/b.png',
    ]);
    expect(imgs[0]!.getAttribute('alt')).toBe('');
  });

  it('renders a time element with an iso datetime', () => {
    const { q } = mount(fakeHandle({ messages: [msg('m1')] }));
    const time = q('time');
    expect(time.tagName).toBe('TIME');
    expect(time.getAttribute('datetime')).toBe('2026-01-01T10:30:00.000Z');
    expect(time.textContent).toMatch(/\d/);
  });

  it('shows sending and failed status with a retry button', () => {
    const h = fakeHandle({ messages: [pendingMsg('t1', 'sending')] });
    const { qa } = mount(h);
    expect(qa('status')[0]!.textContent).toBe('Sending…');
    h.set({ messages: [pendingMsg('t1', 'failed')] });
    const status = qa('status')[0]!;
    expect(status.textContent).toBe('Not sent · Retry');
    const btn = status.querySelector('button')!;
    expect(btn.type).toBe('button');
    btn.click();
    expect(h.retryMock).toHaveBeenCalledWith('t1');
  });

  it('shows Seen under the newest own message another member has read', () => {
    const h = fakeHandle({
      messages: [msg('m1', 'me'), msg('m2', 'me'), msg('m3', 'u2'), msg('m4', 'me')],
      reads: [
        { roomId: 'r1', readerKey: 'u2', messageId: 'm3' },
        { roomId: 'r1', readerKey: 'me', messageId: 'm4' },
      ],
    });
    const { container, qa } = mount(h);
    const seen = qa('seen');
    expect(seen).toHaveLength(1);
    expect(seen[0]!.textContent).toBe('Seen');
    expect(
      seen[0]!.closest('[data-message-id]')!.getAttribute('data-message-id'),
    ).toBe('m2');
    h.set({ reads: [{ roomId: 'r1', readerKey: 'u2', messageId: 'm4' }] });
    expect(
      container.querySelector('[data-message-id="m4"] [data-part~="seen"]'),
    ).toBeTruthy();
    expect(qa('seen')).toHaveLength(1);
  });

  it('shows Seen by the team name for a team reader', () => {
    const { qa } = mount(
      fakeHandle({
        room: { ...baseRoom, team: 'support', teamName: 'Support' },
        messages: [msg('m1', 'me')],
        reads: [{ roomId: 'r1', readerKey: 'team:support', messageId: 'm1' }],
      }),
    );
    expect(qa('seen').map((s) => s.textContent)).toEqual(['Seen by Support']);
  });

  it('ignores the reader key of an agent viewing as the team', () => {
    const { qa } = mount(
      fakeHandle({
        room: {
          ...baseRoom,
          members: ['cust'],
          team: 'support',
          teamName: 'Support',
        },
        messages: [msg('m1', 'me')],
        reads: [{ roomId: 'r1', readerKey: 'team:support', messageId: 'm1' }],
      }),
    );
    expect(qa('seen')).toHaveLength(0);
  });

  it('shows no seen in open rooms', () => {
    const { qa } = mount(
      fakeHandle({
        room: { ...baseRoom, kind: 'open' },
        messages: [msg('m1', 'me')],
        reads: [{ roomId: 'r1', readerKey: 'u2', messageId: 'm1' }],
      }),
    );
    expect(qa('seen')).toHaveLength(0);
  });

  it('shows who is typing', () => {
    const h = fakeHandle({ typingUserIds: ['u2'] });
    const { q } = mount(h);
    expect(q('typing').textContent).toBe('Alex is typing…');
    expect(q('typing').hidden).toBe(false);
    h.set({ typingUserIds: ['u2', 'u3'] });
    expect(q('typing').textContent).toBe('2 people are typing…');
    h.set({ typingUserIds: [] });
    expect(q('typing').hidden).toBe(true);
  });

  describe('input', () => {
    const key = (el: HTMLElement, init: KeyboardEventInit) => {
      const ev = new KeyboardEvent('keydown', {
        key: 'Enter',
        cancelable: true,
        ...init,
      });
      el.dispatchEvent(ev);
      return ev;
    };

    it('sends on Enter and clears the input', () => {
      const h = fakeHandle();
      const { q } = mount(h);
      const input = q<HTMLTextAreaElement>('input');
      input.value = 'hello';
      const ev = key(input, {});
      expect(ev.defaultPrevented).toBe(true);
      expect(h.sendMock).toHaveBeenCalledWith('hello');
      expect(input.value).toBe('');
    });

    it('does not send while an ime is composing', () => {
      const h = fakeHandle();
      const { q } = mount(h);
      const input = q<HTMLTextAreaElement>('input');
      input.value = 'にほん';
      expect(key(input, { isComposing: true }).defaultPrevented).toBe(false);
      expect(key(input, { keyCode: 229 }).defaultPrevented).toBe(false);
      expect(h.sendMock).not.toHaveBeenCalled();
      expect(input.value).toBe('にほん');
    });

    it('keeps Shift+Enter as a newline', () => {
      const h = fakeHandle();
      const { q } = mount(h);
      const input = q<HTMLTextAreaElement>('input');
      input.value = 'hello';
      const ev = key(input, { shiftKey: true });
      expect(ev.defaultPrevented).toBe(false);
      expect(h.sendMock).not.toHaveBeenCalled();
      expect(key(input, { key: 'a' }).defaultPrevented).toBe(false);
    });

    it('does not send empty input', () => {
      const h = fakeHandle();
      const { q } = mount(h);
      const input = q<HTMLTextAreaElement>('input');
      input.value = '   ';
      key(input, {});
      q<HTMLButtonElement>('sendButton').click();
      expect(h.sendMock).not.toHaveBeenCalled();
      expect(input.value).toBe('   ');
    });

    it('sends through the form button', () => {
      const h = fakeHandle();
      const { q } = mount(h);
      q<HTMLTextAreaElement>('input').value = 'via button';
      q<HTMLButtonElement>('sendButton').click();
      expect(h.sendMock).toHaveBeenCalledWith('via button');
    });

    it('shows a send error and keeps the text', () => {
      const h = fakeHandle();
      h.sendMock.mockImplementation(() => {
        throw new ChatRequestError('too_long', 'message too long');
      });
      const onError = jest.fn();
      const { q } = mount(h, { onError });
      const input = q<HTMLTextAreaElement>('input');
      input.value = 'x';
      key(input, {});
      expect(input.value).toBe('x');
      expect(q('error').hidden).toBe(false);
      expect(q('error').textContent).toBe('message too long');
      expect(onError).toHaveBeenCalledWith({
        code: 'too_long',
        message: 'message too long',
      });
      h.sendMock.mockReset();
      key(input, {});
      expect(q('error').hidden).toBe(true);
    });

    it('sends typing on input with text', () => {
      const h = fakeHandle();
      const { q } = mount(h);
      const input = q<HTMLTextAreaElement>('input');
      input.value = '';
      input.dispatchEvent(new Event('input'));
      expect(h.typingMock).not.toHaveBeenCalled();
      input.value = 'h';
      input.dispatchEvent(new Event('input'));
      expect(h.typingMock).toHaveBeenCalledTimes(1);
    });

    it('never touches the input value on re-render', () => {
      const h = fakeHandle();
      const { q } = mount(h);
      const input = q<HTMLTextAreaElement>('input');
      input.value = 'draft';
      input.focus();
      h.set({ messages: [msg('m1')] });
      expect(input.value).toBe('draft');
      expect(document.activeElement).toBe(input);
    });
  });

  it('shows handle errors and reports them', () => {
    const h = fakeHandle();
    const onError = jest.fn();
    const { q, view } = mount(h, { onError });
    h.fail(new ChatRequestError('forbidden', 'no access'));
    expect(q('error').textContent).toBe('no access');
    expect(q('error').getAttribute('role')).toBe('alert');
    expect(onError).toHaveBeenCalledWith({
      code: 'forbidden',
      message: 'no access',
    });
    view.showError({ code: 'internal', message: 'boom' });
    expect(q('error').textContent).toBe('boom');
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('reports unexpected errors as internal', () => {
    const h = fakeHandle();
    const onError = jest.fn();
    const { q } = mount(h, { onError });
    h.sendMock.mockImplementationOnce(() => {
      throw new Error('broken');
    });
    h.sendMock.mockImplementationOnce(() => {
      throw 'odd';
    });
    const input = q<HTMLTextAreaElement>('input');
    input.value = 'x';
    q<HTMLButtonElement>('sendButton').click();
    q<HTMLButtonElement>('sendButton').click();
    expect(onError.mock.calls).toEqual([
      [{ code: 'internal', message: 'broken' }],
      [{ code: 'internal', message: 'something went wrong' }],
    ]);
  });

  describe('scrolling', () => {
    it('scrolls to the bottom on first render', () => {
      const h = fakeHandle();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const orig = document.createElement.bind(document);
      // stub the list's metrics as soon as it is created
      const spy = jest.spyOn(document, 'createElement').mockImplementation(((
        tag: string,
      ) => {
        const el = orig(tag);
        if (tag === 'div') stubScroll(el, { scrollHeight: 1000, clientHeight: 200 });
        return el;
      }) as typeof document.createElement);
      h.set({ messages: [msg('m1')] });
      renderRoom(container, h, {
        me: 'me',
        profile: () => undefined,
        classNames: {},
        placeholder: 'p',
      });
      spy.mockRestore();
      const list = container.querySelector<HTMLElement>('[data-part~="list"]')!;
      expect(list.scrollTop).toBe(800);
    });

    it('follows new messages only when near the bottom', () => {
      const h = fakeHandle({ messages: [msg('m1')] });
      const { q } = mount(h);
      const list = q('list');
      // content grows 100px per message
      stubScroll(list, {
        scrollHeight: () => 800 + count(list) * 100,
        clientHeight: 200,
      });
      list.scrollTop = 630; // 70px from the bottom
      h.set({ messages: [msg('m1'), msg('m2')] });
      expect(list.scrollTop).toBe(800);

      list.scrollTop = 400; // 400px from the bottom
      h.set({ messages: [msg('m1'), msg('m2'), msg('m3')] });
      expect(list.scrollTop).toBe(400);
    });

    it('scrolls down after sending even when scrolled up', () => {
      const h = fakeHandle({ messages: [msg('m1')] });
      h.sendMock.mockImplementation(() => {
        h.set({ messages: [msg('m1'), pendingMsg('t1', 'sending')] });
      });
      const { q } = mount(h);
      const list = q('list');
      stubScroll(list, {
        scrollHeight: () => 1000 + count(list) * 100,
        clientHeight: 200,
      });
      list.scrollTop = 100;
      const input = q<HTMLTextAreaElement>('input');
      input.value = 'hi';
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }),
      );
      expect(list.scrollTop).toBe(1000);
    });

    it('marks read when the newest message is in view', () => {
      const h = fakeHandle({ messages: [msg('m1')] });
      const { q } = mount(h);
      expect(h.markReadMock).toHaveBeenCalledTimes(1);
      const list = q('list');
      const m = { scrollHeight: 1000, clientHeight: 200 };
      stubScroll(list, m);
      list.scrollTop = 0;
      h.set({ messages: [msg('m1'), msg('m2')] });
      expect(h.markReadMock).toHaveBeenCalledTimes(1);
      list.scrollTop = 800;
      list.dispatchEvent(new Event('scroll'));
      expect(h.markReadMock).toHaveBeenCalledTimes(2);
    });
  });

  describe('load more', () => {
    it('is visible only when there is more history', () => {
      const h = fakeHandle({ messages: [msg('m5')], hasMore: false });
      const { q } = mount(h);
      expect(q('loadMore').hidden).toBe(true);
      h.set({ hasMore: true });
      expect(q('loadMore').hidden).toBe(false);
    });

    it('loads older messages and keeps the scroll position', async () => {
      const h = fakeHandle({ messages: [msg('m5'), msg('m6')], hasMore: true });
      const { q, qa } = mount(h);
      const list = q('list');
      stubScroll(list, { scrollHeight: () => count(list) * 300, clientHeight: 200 });
      list.scrollTop = 0;
      let done!: () => void;
      h.loadOlderMock.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            done = resolve;
          }),
      );
      const btn = q<HTMLButtonElement>('loadMore');
      expect(btn.type).toBe('button');
      btn.click();
      expect(btn.disabled).toBe(true);
      btn.click();
      expect(h.loadOlderMock).toHaveBeenCalledTimes(1);
      const [first] = qa('bubble');
      h.set({
        messages: [msg('m3'), msg('m4'), msg('m5'), msg('m6')],
        hasMore: false,
      });
      done();
      await flush();
      expect(list.scrollTop).toBe(600);
      expect(btn.disabled).toBe(false);
      expect(qa('bubble').map((b) => b.getAttribute('data-message-id'))).toEqual([
        'm3',
        'm4',
        'm5',
        'm6',
      ]);
      // existing nodes are kept, not rebuilt
      expect(qa('bubble')[2]).toBe(first);
    });

    it('shows a load error', async () => {
      const h = fakeHandle({ messages: [msg('m5')], hasMore: true });
      h.loadOlderMock.mockImplementation(() =>
        Promise.reject(new ChatRequestError('timeout', 'request timed out')),
      );
      const { q } = mount(h);
      q<HTMLButtonElement>('loadMore').click();
      await flush();
      expect(q('error').textContent).toBe('request timed out');
      expect(q<HTMLButtonElement>('loadMore').disabled).toBe(false);
    });
  });

  it('reconciles nodes by id and swaps a confirmed send in', () => {
    const h = fakeHandle({ messages: [msg('m1'), pendingMsg('t1', 'sending')] });
    const { qa } = mount(h);
    const [first] = qa('bubble');
    h.set({ messages: [msg('m1'), { ...msg('m2', 'me'), text: 'pending t1' }] });
    const bubbles = qa('bubble');
    expect(bubbles).toHaveLength(2);
    expect(bubbles[0]).toBe(first);
    expect(qa('status')).toHaveLength(0);
    expect(bubbles[1]!.textContent).toContain('pending t1');
  });

  it('re-applies classes when the class names change', () => {
    const h = fakeHandle({ messages: [msg('m1')] });
    const ctx = {
      me: 'me',
      profile: () => undefined,
      classNames: { bubble: 'a', root: 'r1' } as ClassNames,
      placeholder: 'p',
    };
    const container = document.createElement('div');
    const view = renderRoom(container, h, ctx);
    ctx.classNames = { bubble: 'b', list: 'l' };
    view.update();
    const bubble = container.querySelector('[data-part~="bubble"]')!;
    expect(bubble.classList.contains('a')).toBe(false);
    expect(bubble.classList.contains('b')).toBe(true);
    expect(container.querySelector('[data-part~="root"]')!.className).toBe('');
    expect(container.querySelector('[data-part~="list"]')!.className).toBe('l');
  });

  it('shows a retry error', () => {
    const h = fakeHandle({ messages: [pendingMsg('t1', 'failed')] });
    h.retryMock.mockImplementation(() => {
      throw new ChatRequestError('invalid', 'room is closed');
    });
    const onError = jest.fn();
    const { q } = mount(h, { onError });
    q('status').querySelector('button')!.click();
    expect(q('error').textContent).toBe('room is closed');
    expect(onError).toHaveBeenCalledWith({
      code: 'invalid',
      message: 'room is closed',
    });
  });

  it('updates the placeholder in place', () => {
    const { q, view } = mount(fakeHandle());
    const input = q<HTMLTextAreaElement>('input');
    input.value = 'draft';
    view.setPlaceholder('Ask away');
    expect(q('input')).toBe(input);
    expect(input.placeholder).toBe('Ask away');
    expect(input.getAttribute('aria-label')).toBe('Ask away');
    expect(input.value).toBe('draft');
  });

  it('drops errors that arrive after destroy', async () => {
    const h = fakeHandle({ messages: [msg('m5')], hasMore: true });
    let fail!: (e: unknown) => void;
    h.loadOlderMock.mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          fail = reject;
        }),
    );
    const onError = jest.fn();
    const { q, view } = mount(h, { onError });
    q<HTMLButtonElement>('loadMore').click();
    view.destroy();
    fail(new ChatRequestError('timeout', 'request timed out'));
    await flush();
    expect(onError).not.toHaveBeenCalled();
  });

  it('destroy removes the view and its listeners', () => {
    const h = fakeHandle();
    const { container, view } = mount(h);
    expect(h.listeners).toBe(2);
    view.destroy();
    expect(container.children).toHaveLength(0);
    expect(h.listeners).toBe(0);
    expect(h.closeMock).not.toHaveBeenCalled();
  });
});
