/**
 * @jest-environment jsdom
 */
import { ChatRequestError } from '../../src/client';
import type {
  ChatClient,
  ChatUser,
  Message,
  ReadState,
  RoomSummary,
  RoomView,
} from '../../src/client';
import { renderInbox } from '../../src/element/inbox-view';

type ListFn = ChatClient['listRooms'];

const room = (id: string, over: Partial<RoomView> = {}): RoomView => ({
  id,
  kind: 'private',
  members: ['me', 'u2'],
  createdAt: 1,
  lastMessageAt: 1,
  ...over,
});
const msg = (roomId: string, text: string, userId = 'u2', at = 10): Message => ({
  id: `m-${roomId}-${String(at).padStart(4, '0')}-${text.length}`,
  roomId,
  userId,
  text,
  createdAt: at,
});
const summary = (id: string, unread = 0, text = 'hi', over = {}): RoomSummary => ({
  room: room(id, over),
  lastMessage: msg(id, text),
  unread,
});

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

function setup(
  pages: Array<{ rooms: RoomSummary[]; hasMore: boolean }>,
  user: ChatUser | null = { id: 'me' },
) {
  const handlers: Record<string, Array<(x: never) => void>> = {};
  const offs = jest.fn();
  const listRooms = jest.fn<ReturnType<ListFn>, Parameters<ListFn>>(async () => {
    const next = pages.length > 1 ? pages.shift()! : pages[0]!;
    return next;
  });
  const client = {
    user,
    listRooms,
    profile: (id: string) => (id === 'u2' ? { id, name: 'Alex' } : undefined),
    on: (ev: string, fn: (x: never) => void) => {
      (handlers[ev] ??= []).push(fn);
      return () => {
        offs();
        handlers[ev] = handlers[ev]!.filter((f) => f !== fn);
      };
    },
  } as unknown as ChatClient;
  const container = document.createElement('div');
  document.body.appendChild(container);
  const onSelect = jest.fn();
  const onError = jest.fn();
  const view = renderInbox(container, client, {
    classNames: {},
    onSelect,
    onError,
  });
  const fire = (ev: string, x: Message | ReadState | string) =>
    (handlers[ev] ?? []).forEach((f) => f(x as never));
  return { container, view, listRooms, onSelect, onError, fire, offs, handlers };
}

const names = (c: HTMLElement) =>
  Array.from(c.querySelectorAll('[data-part~="roomName"]')).map(
    (n) => n.textContent,
  );
const badge = (c: HTMLElement, i = 0) =>
  c
    .querySelectorAll('[data-part~="roomItem"]')
    [i]?.querySelector('[data-part~="unreadBadge"]');

afterEach(() => document.body.replaceChildren());

describe('renderInbox', () => {
  it('lists rooms with names and previews as text', async () => {
    const t = setup([
      {
        rooms: [
          summary('a', 0, '<img src=x onerror=alert(1)>', {
            meta: { title: 'Sales' },
          }),
          summary('b'),
          summary('c', 0, 'x', { members: ['me', 'u3'] }),
          summary('d', 0, 'x', { meta: { title: '' }, members: ['u2', 'me'] }),
          { room: room('e'), lastMessage: null, unread: 0 },
        ],
        hasMore: false,
      },
    ]);
    await flush();
    expect(names(t.container)).toEqual(['Sales', 'Alex', 'c', 'Alex', 'Alex']);
    expect(t.container.querySelector('img')).toBeNull();
    expect(
      t.container.querySelector('[data-part~="roomPreview"]')?.textContent,
    ).toBe('<img src=x onerror=alert(1)>');
    expect(t.container.querySelector('ul')).toBeTruthy();
    expect(t.container.querySelector('li > button[type="button"]')).toBeTruthy();
    expect(t.container.querySelector('[data-part~="empty"]')).toHaveProperty(
      'hidden',
      true,
    );
  });

  it('names a team agent view by the first member', async () => {
    const t = setup(
      [
        {
          rooms: [summary('a', 0, 'x', { members: ['u2'], team: 'support' })],
          hasMore: false,
        },
      ],
      { id: 'agent', teams: ['support'] },
    );
    await flush();
    expect(names(t.container)).toEqual(['Alex']);
  });

  it('falls back to the room id when nobody else is known', async () => {
    const t = setup(
      [{ rooms: [summary('solo', 0, 'x', { members: ['me'] })], hasMore: false }],
      null,
    );
    await flush();
    expect(names(t.container)).toEqual(['solo']);
  });

  it('truncates previews by code points', async () => {
    const long = '😀'.repeat(81);
    const t = setup([
      {
        rooms: [summary('a', 0, long), summary('b', 0, 'y'.repeat(80))],
        hasMore: false,
      },
    ]);
    await flush();
    const previews = t.container.querySelectorAll('[data-part~="roomPreview"]');
    expect(previews[0]?.textContent).toBe(`${'😀'.repeat(80)}…`);
    expect(previews[1]?.textContent).toBe('y'.repeat(80));
  });

  it('shows the empty state', async () => {
    const t = setup([{ rooms: [], hasMore: false }]);
    await flush();
    expect(t.container.querySelector('[data-part~="empty"]')).toHaveProperty(
      'hidden',
      false,
    );
  });

  it('hides the badge at 0 and caps it at 99+', async () => {
    const t = setup([
      {
        rooms: [
          summary('a', 0),
          summary('b', 5),
          summary('c', 100),
          summary('d', 99),
        ],
        hasMore: false,
      },
    ]);
    await flush();
    expect(badge(t.container, 0)).toBeNull();
    expect(badge(t.container, 1)?.textContent).toBe('5');
    expect(badge(t.container, 2)?.textContent).toBe('99+');
    expect(badge(t.container, 3)?.textContent).toBe('99');
  });

  it('selects a room on click', async () => {
    const t = setup([{ rooms: [summary('a'), summary('b')], hasMore: false }]);
    await flush();
    (
      t.container.querySelectorAll('[data-part~="roomItem"]')[1] as HTMLElement
    ).click();
    expect(t.onSelect).toHaveBeenCalledWith('b');
  });

  it('moves a room to the top and bumps unread on a message', async () => {
    const t = setup([
      {
        rooms: [summary('a', 0), summary('b', 1, 'old', { members: ['me', 'u3'] })],
        hasMore: false,
      },
    ]);
    await flush();
    t.fire('message', msg('b', 'new text', 'u3', 50));
    expect(names(t.container)).toEqual(['b', 'Alex']);
    expect(badge(t.container, 0)?.textContent).toBe('2');
    expect(
      t.container.querySelector('[data-part~="roomPreview"]')?.textContent,
    ).toBe('new text');
  });

  it('does not bump unread for own or system messages', async () => {
    const t = setup([{ rooms: [summary('a', 0)], hasMore: false }]);
    await flush();
    t.fire('message', msg('a', 'mine', 'me'));
    t.fire('message', msg('a', 'joined', 'system'));
    expect(badge(t.container)).toBeNull();
    expect(
      t.container.querySelector('[data-part~="roomPreview"]')?.textContent,
    ).toBe('joined');
  });

  it('refreshes once for a burst of messages in an unknown room', async () => {
    jest.useFakeTimers();
    try {
      const t = setup([
        { rooms: [summary('a')], hasMore: false },
        { rooms: [summary('z'), summary('a')], hasMore: false },
      ]);
      await flush();
      t.fire('message', msg('z', 'hello'));
      t.fire('message', msg('z', 'hello again'));
      jest.advanceTimersByTime(1);
      await flush();
      expect(t.listRooms).toHaveBeenCalledTimes(2);
      expect(names(t.container)).toHaveLength(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('throttles unknown-room refreshes and remembers rooms not returned', async () => {
    jest.useFakeTimers();
    try {
      const t = setup([{ rooms: [summary('a')], hasMore: false }]);
      await flush();
      t.fire('message', msg('z', 'one'));
      jest.advanceTimersByTime(1);
      await flush();
      expect(t.listRooms).toHaveBeenCalledTimes(2);
      // z was not returned, so it no longer triggers
      t.fire('message', msg('z', 'two'));
      t.fire('message', msg('y', 'three'));
      jest.advanceTimersByTime(1000);
      await flush();
      expect(t.listRooms).toHaveBeenCalledTimes(2);
      jest.advanceTimersByTime(1100);
      await flush();
      expect(t.listRooms).toHaveBeenCalledTimes(3);
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps a message that arrives during a refresh', async () => {
    const t = setup([{ rooms: [summary('a', 0), summary('b', 0)], hasMore: false }]);
    await flush();
    let resolve!: (v: { rooms: RoomSummary[]; hasMore: boolean }) => void;
    t.listRooms.mockImplementationOnce(() => new Promise((r) => (resolve = r)));
    const p = t.view.refresh();
    t.fire('message', msg('b', 'live', 'u2', 99));
    resolve({ rooms: [summary('a', 0), summary('b', 0)], hasMore: false });
    await p;
    expect(names(t.container)).toEqual(['Alex', 'Alex']);
    const first = t.container.querySelector('[data-part~="roomItem"]');
    expect(first?.querySelector('[data-part~="roomPreview"]')?.textContent).toBe(
      'live',
    );
    expect(badge(t.container, 0)?.textContent).toBe('1');
  });

  it('reruns once when refreshed during a refresh', async () => {
    const t = setup([{ rooms: [summary('a')], hasMore: false }]);
    await flush();
    let resolve!: (v: { rooms: RoomSummary[]; hasMore: boolean }) => void;
    t.listRooms.mockImplementationOnce(() => new Promise((r) => (resolve = r)));
    const p = t.view.refresh();
    void t.view.refresh();
    void t.view.refresh();
    resolve({ rooms: [summary('a')], hasMore: false });
    await p;
    await flush();
    expect(t.listRooms).toHaveBeenCalledTimes(3);
  });

  it('does not double count a burst already in the refresh result', async () => {
    const t = setup([{ rooms: [summary('a', 0), summary('b', 0)], hasMore: false }]);
    await flush();
    let resolve!: (v: { rooms: RoomSummary[]; hasMore: boolean }) => void;
    t.listRooms.mockImplementationOnce(() => new Promise((r) => (resolve = r)));
    const p = t.view.refresh();
    const m1 = msg('b', 'first', 'u2', 30);
    const m2 = msg('b', 'second', 'u2', 40);
    t.fire('message', m1);
    t.fire('message', m2);
    resolve({
      rooms: [{ room: room('b'), lastMessage: m2, unread: 2 }, summary('a', 0)],
      hasMore: false,
    });
    await p;
    const previews = Array.from(
      t.container.querySelectorAll('[data-part~="roomPreview"]'),
    ).map((n) => n.textContent);
    expect(previews).toEqual(['second', 'hi']);
    expect(badge(t.container, 0)?.textContent).toBe('2');
    expect(badge(t.container, 1)).toBeNull();
  });

  it('bumps once when the result only has the earlier message', async () => {
    const t = setup([{ rooms: [summary('b', 0)], hasMore: false }]);
    await flush();
    let resolve!: (v: { rooms: RoomSummary[]; hasMore: boolean }) => void;
    t.listRooms.mockImplementationOnce(() => new Promise((r) => (resolve = r)));
    const p = t.view.refresh();
    const m1 = msg('b', 'first', 'u2', 30);
    t.fire('message', m1);
    t.fire('message', msg('b', 'second', 'u2', 40));
    resolve({
      rooms: [{ room: room('b'), lastMessage: m1, unread: 1 }],
      hasMore: false,
    });
    await p;
    expect(
      t.container.querySelector('[data-part~="roomPreview"]')?.textContent,
    ).toBe('second');
    expect(badge(t.container)?.textContent).toBe('2');
  });

  it('keeps a read that arrives during a refresh', async () => {
    const t = setup([{ rooms: [summary('a', 4)], hasMore: false }]);
    await flush();
    let resolve!: (v: { rooms: RoomSummary[]; hasMore: boolean }) => void;
    t.listRooms.mockImplementationOnce(() => new Promise((r) => (resolve = r)));
    const p = t.view.refresh();
    t.fire('read', { roomId: 'a', readerKey: 'me', messageId: 'z' });
    resolve({ rooms: [summary('a', 4)], hasMore: false });
    await p;
    expect(badge(t.container)).toBeNull();
  });

  it('ignores a duplicate delivery of the last message', async () => {
    const t = setup([{ rooms: [summary('a', 1)], hasMore: false }]);
    await flush();
    t.fire('message', msg('a', 'fresh', 'u2', 20));
    expect(badge(t.container)?.textContent).toBe('2');
    t.fire('message', msg('a', 'fresh', 'u2', 20));
    expect(badge(t.container)?.textContent).toBe('2');
  });

  it('refreshes when the client reconnects', async () => {
    const t = setup([{ rooms: [summary('a')], hasMore: false }]);
    await flush();
    t.fire('status', 'reconnecting');
    expect(t.listRooms).toHaveBeenCalledTimes(1);
    t.fire('status', 'open');
    await flush();
    expect(t.listRooms).toHaveBeenCalledTimes(2);
  });

  it('treats a whitespace title as missing', async () => {
    const t = setup([
      { rooms: [summary('a', 0, 'x', { meta: { title: '   ' } })], hasMore: false },
    ]);
    await flush();
    expect(names(t.container)).toEqual(['Alex']);
  });

  it('allows one load more request at a time and clears errors on success', async () => {
    const t = setup([{ rooms: [summary('a')], hasMore: true }]);
    await flush();
    t.view.showError({ code: 'x', message: 'old' });
    const more = t.container.querySelector(
      '[data-part~="loadMore"]',
    ) as HTMLButtonElement;
    more.click();
    more.click();
    await flush();
    expect(t.listRooms).toHaveBeenCalledTimes(2);
    expect(t.container.querySelector('[data-part~="error"]')).toHaveProperty(
      'hidden',
      true,
    );
  });

  it('reports a repeated failure once until a success', async () => {
    const t = setup([{ rooms: [], hasMore: false }]);
    await flush();
    t.listRooms.mockRejectedValue(new Error('down'));
    await t.view.refresh();
    await t.view.refresh();
    expect(t.onError).toHaveBeenCalledTimes(1);
    t.listRooms.mockResolvedValue({ rooms: [], hasMore: false });
    await t.view.refresh();
    t.listRooms.mockRejectedValue(new Error('down'));
    await t.view.refresh();
    expect(t.onError).toHaveBeenCalledTimes(2);
  });

  it('uses no inline styles', async () => {
    const t = setup([{ rooms: [summary('a', 2)], hasMore: true }]);
    await flush();
    expect(t.container.querySelectorAll('[style]')).toHaveLength(0);
    const list = t.container.querySelector('[data-part~="roomList"]');
    expect(list?.getAttribute('role')).toBe('list');
  });

  it('resets the badge on a read by the current user only', async () => {
    const t = setup([{ rooms: [summary('a', 3), summary('b', 2)], hasMore: false }]);
    await flush();
    t.fire('read', { roomId: 'a', readerKey: 'u2', messageId: 'm' });
    expect(badge(t.container, 0)?.textContent).toBe('3');
    t.fire('read', { roomId: 'a', readerKey: 'me', messageId: 'z' });
    expect(badge(t.container, 0)).toBeNull();
    t.fire('read', { roomId: 'nope', readerKey: 'me', messageId: 'z' });
    t.fire('read', { roomId: 'a', readerKey: 'me', messageId: 'z' });
    expect(badge(t.container, 1)?.textContent).toBe('2');
  });

  it('keeps the badge for a read older than the last message', async () => {
    const t = setup([{ rooms: [summary('a', 3)], hasMore: false }]);
    await flush();
    const last = msg('a', 'hi');
    t.fire('read', { roomId: 'a', readerKey: 'me', messageId: 'm-a-0001-2' });
    expect(badge(t.container)?.textContent).toBe('3');
    t.fire('read', { roomId: 'a', readerKey: 'me', messageId: last.id });
    expect(badge(t.container)).toBeNull();
  });

  it('uses the team reader key for a team agent who is not a member', async () => {
    const t = setup(
      [
        {
          rooms: [summary('a', 3, 'x', { members: ['u2'], team: 'support' })],
          hasMore: false,
        },
      ],
      { id: 'agent', teams: ['support'] },
    );
    await flush();
    t.fire('read', { roomId: 'a', readerKey: 'agent', messageId: 'm' });
    expect(badge(t.container)?.textContent).toBe('3');
    t.fire('read', { roomId: 'a', readerKey: 'team:support', messageId: 'z' });
    expect(badge(t.container)).toBeNull();
  });

  it('a team agent bumps unread only for messages from room members', async () => {
    const t = setup(
      [
        {
          rooms: [summary('a', 0, 'x', { members: ['u2'], team: 'support' })],
          hasMore: false,
        },
      ],
      { id: 'agent', teams: ['support'] },
    );
    await flush();
    t.fire('message', msg('a', 'from another agent', 'agent2', 20));
    expect(badge(t.container)).toBeNull();
    t.fire('message', msg('a', 'from the customer', 'u2', 30));
    expect(badge(t.container)?.textContent).toBe('1');
  });

  it('pages with load more using the last room as cursor', async () => {
    const t = setup([
      { rooms: [summary('a', 0, 'x', { lastMessageAt: 9 })], hasMore: true },
      { rooms: [summary('a'), summary('b')], hasMore: false },
    ]);
    await flush();
    const more = t.container.querySelector(
      '[data-part~="loadMore"]',
    ) as HTMLButtonElement;
    expect(more.hidden).toBe(false);
    more.click();
    await flush();
    expect(t.listRooms).toHaveBeenLastCalledWith({ before: { at: 9, id: 'a' } });
    expect(names(t.container)).toHaveLength(2);
    expect(more.hidden).toBe(true);
  });

  it('ignores load more with an empty list', async () => {
    const t = setup([{ rooms: [], hasMore: true }]);
    await flush();
    (
      t.container.querySelector('[data-part~="loadMore"]') as HTMLButtonElement
    ).click();
    expect(t.listRooms).toHaveBeenCalledTimes(1);
  });

  it('reports load failures and recovers on refresh', async () => {
    const t = setup([{ rooms: [summary('a')], hasMore: true }]);
    await flush();
    t.listRooms.mockRejectedValueOnce(new ChatRequestError('internal', 'boom'));
    (
      t.container.querySelector('[data-part~="loadMore"]') as HTMLButtonElement
    ).click();
    await flush();
    const err = t.container.querySelector('[data-part~="error"]') as HTMLElement;
    expect(err.hidden).toBe(false);
    expect(err.textContent).toBe('boom');
    expect(t.onError).toHaveBeenCalledWith({ code: 'internal', message: 'boom' });
    await t.view.refresh();
    expect(err.hidden).toBe(true);
  });

  it('reports a failed initial load', async () => {
    const t = setup([{ rooms: [], hasMore: false }]);
    await flush();
    t.listRooms.mockRejectedValueOnce(new Error('down'));
    await t.view.refresh();
    expect(t.onError).toHaveBeenCalledWith({ code: 'internal', message: 'down' });
    t.view.showError({ code: 'x', message: 'shown' });
    expect(t.container.querySelector('[data-part~="error"]')?.textContent).toBe(
      'shown',
    );
  });

  it('applies and updates class names', async () => {
    const t = setup([{ rooms: [summary('a', 1)], hasMore: false }]);
    await flush();
    t.view.setClassNames({ roomItem: 'p-2', inbox: 'box' });
    expect(t.container.querySelector('.p-2[data-part~="roomItem"]')).toBeTruthy();
    expect(t.container.querySelector('.box[data-part~="inbox"]')).toBeTruthy();
  });

  it('drops stale results and cleans up on destroy', async () => {
    let resolve!: (v: { rooms: RoomSummary[]; hasMore: boolean }) => void;
    const t = setup([{ rooms: [], hasMore: false }]);
    await flush();
    const root = t.container.firstElementChild!;
    t.listRooms.mockImplementationOnce(() => new Promise((r) => (resolve = r)));
    const p = t.view.refresh();
    t.view.destroy();
    resolve({ rooms: [summary('a')], hasMore: false });
    await p;
    expect(root.querySelectorAll('li')).toHaveLength(0);
    expect(t.container.children).toHaveLength(0);
    expect(t.offs).toHaveBeenCalledTimes(3);
    for (const ev of ['message', 'read', 'status'])
      expect(t.handlers[ev]).toHaveLength(0);
  });
});
