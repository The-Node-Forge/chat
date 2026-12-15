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
  id: `m-${roomId}-${text.length}-${at}`,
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
  const fire = (ev: string, x: Message | ReadState) =>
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

  it('refreshes for a message in an unknown room, coalescing bursts', async () => {
    const t = setup([
      { rooms: [summary('a')], hasMore: false },
      { rooms: [summary('z'), summary('a')], hasMore: false },
    ]);
    await flush();
    t.fire('message', msg('z', 'hello'));
    t.fire('message', msg('z', 'hello again'));
    await flush();
    expect(names(t.container)).toHaveLength(2);
    expect(t.listRooms.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(t.listRooms.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it('resets the badge on a read by the current user only', async () => {
    const t = setup([{ rooms: [summary('a', 3), summary('b', 2)], hasMore: false }]);
    await flush();
    t.fire('read', { roomId: 'a', readerKey: 'u2', messageId: 'm' });
    expect(badge(t.container, 0)?.textContent).toBe('3');
    t.fire('read', { roomId: 'a', readerKey: 'me', messageId: 'm' });
    expect(badge(t.container, 0)).toBeNull();
    t.fire('read', { roomId: 'nope', readerKey: 'me', messageId: 'm' });
    t.fire('read', { roomId: 'a', readerKey: 'me', messageId: 'm' });
    expect(badge(t.container, 1)?.textContent).toBe('2');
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
    t.fire('read', { roomId: 'a', readerKey: 'team:support', messageId: 'm' });
    expect(badge(t.container)).toBeNull();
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
    t.listRooms.mockImplementationOnce(() => new Promise((r) => (resolve = r)));
    const p = t.view.refresh();
    t.view.destroy();
    resolve({ rooms: [summary('a')], hasMore: false });
    await p;
    expect(t.container.children).toHaveLength(0);
    expect(t.offs).toHaveBeenCalledTimes(2);
    expect(t.handlers['message']).toHaveLength(0);
    expect(t.handlers['read']).toHaveLength(0);
  });
});
