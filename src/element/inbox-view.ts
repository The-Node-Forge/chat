import type { ChatClient } from '../client/chat-client.js';
import { teamReaderKey } from '../shared/protocol.js';
import { SYSTEM_USER_ID } from '../shared/types.js';
import type { Message, ReadState, RoomSummary } from '../shared/types.js';
import { applyPart } from './class-names.js';
import type { ClassNames, Part } from './class-names.js';
import { toErrorDetail } from './room-view.js';
import type { ChatErrorDetail } from './room-view.js';

export type InboxContext = {
  classNames: ClassNames;
  onSelect(roomId: string): void;
  onError?: (e: ChatErrorDetail) => void;
};

export type InboxInstance = {
  refresh(): Promise<void>;
  setClassNames(classNames: ClassNames): void;
  // shows an error without reporting it through onError
  showError(e: ChatErrorDetail): void;
  destroy(): void;
};

const PREVIEW_MAX = 80;
const BADGE_MAX = 99;
const UNKNOWN_REFRESH_MS = 2000;

export function previewText(text: string): string {
  const chars = Array.from(text);
  return chars.length > PREVIEW_MAX
    ? `${chars.slice(0, PREVIEW_MAX).join('')}…`
    : text;
}

export function renderInbox(
  container: HTMLElement,
  client: ChatClient,
  ctx: InboxContext,
): InboxInstance {
  const doc = container.ownerDocument;
  const me = client.user?.id ?? '';
  const myTeams = client.user?.teams ?? [];
  let { classNames } = ctx;
  let items: RoomSummary[] = [];
  let hasMore = false;
  let seq = 0;
  let destroyed = false;
  let refreshing = false;
  let again = false;
  let errored = false;
  let loadingMore = false;
  // live events seen while a refresh is in flight, replayed on its result
  let replay: Array<() => void> = [];
  // rooms an event asked about, and rooms a refresh did not return
  const wanted = new Set<string>();
  const missing = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastUnknownRefresh = 0;

  function make<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    part: Part,
  ): HTMLElementTagNameMap[K] {
    const node = doc.createElement(tag);
    applyPart(node, part, classNames);
    return node;
  }

  const root = make('div', 'inbox');
  const list = make('ul', 'roomList');
  list.setAttribute('role', 'list');
  const empty = make('div', 'empty');
  empty.textContent = 'No conversations yet';
  const error = make('div', 'error');
  error.setAttribute('role', 'alert');
  error.hidden = true;
  const loadMore = make('button', 'loadMore');
  loadMore.type = 'button';
  loadMore.textContent = 'Load more';
  loadMore.hidden = true;
  root.append(list, empty, error, loadMore);
  container.appendChild(root);

  function nameOf(s: RoomSummary): string {
    const title = s.room.meta?.['title'];
    if (typeof title === 'string' && title.trim()) return title;
    const other = s.room.members.find((m) => m !== me);
    return (other && client.profile(other)?.name) || s.room.id;
  }

  function renderItems(): void {
    list.replaceChildren();
    for (const s of items) {
      const li = doc.createElement('li');
      const button = make('button', 'roomItem');
      button.type = 'button';
      const name = make('span', 'roomName');
      name.textContent = nameOf(s);
      const preview = make('span', 'roomPreview');
      preview.textContent = s.lastMessage ? previewText(s.lastMessage.text) : '';
      button.append(name, preview);
      if (s.unread > 0) {
        const badge = make('span', 'unreadBadge');
        badge.textContent = s.unread > BADGE_MAX ? `${BADGE_MAX}+` : `${s.unread}`;
        button.appendChild(badge);
      }
      button.addEventListener('click', () => ctx.onSelect(s.room.id));
      li.appendChild(button);
      list.appendChild(li);
    }
    empty.hidden = items.length > 0;
    loadMore.hidden = !hasMore;
  }

  function fail(e: unknown): void {
    const detail = toErrorDetail(e);
    // report once until something succeeds
    if (!errored) ctx.onError?.(detail);
    errored = true;
    showError(detail);
  }

  function showError(detail: ChatErrorDetail): void {
    error.textContent = detail.message;
    error.hidden = false;
  }

  async function refresh(): Promise<void> {
    if (refreshing) {
      again = true;
      return;
    }
    refreshing = true;
    const run = ++seq;
    replay = [];
    const asked = new Set(wanted);
    wanted.clear();
    try {
      const res = await client.listRooms();
      if (destroyed || run !== seq) return;
      items = res.rooms;
      ({ hasMore } = res);
      const events = replay;
      replay = [];
      for (const apply of events) apply();
      for (const id of asked) {
        if (!items.some((s) => s.room.id === id)) missing.add(id);
      }
      for (const s of items) missing.delete(s.room.id);
      errored = false;
      error.hidden = true;
      renderItems();
    } catch (e) {
      if (!destroyed && run === seq) fail(e);
    } finally {
      refreshing = false;
      if (again && !destroyed) {
        again = false;
        void refresh();
      }
    }
  }

  loadMore.addEventListener('click', () => {
    const last = items[items.length - 1];
    if (!last || loadingMore) return;
    loadingMore = true;
    const run = seq;
    client
      .listRooms({ before: { at: last.room.lastMessageAt, id: last.room.id } })
      .then((res) => {
        if (destroyed || run !== seq) return;
        const known = new Set(items.map((s) => s.room.id));
        items = [...items, ...res.rooms.filter((s) => !known.has(s.room.id))];
        ({ hasMore } = res);
        errored = false;
        error.hidden = true;
        renderItems();
      })
      .catch((e: unknown) => {
        if (!destroyed) fail(e);
      })
      .finally(() => {
        loadingMore = false;
      });
  });

  // at most one refresh per interval for rooms the list does not know
  function refreshForUnknown(roomId: string): void {
    if (missing.has(roomId)) return;
    wanted.add(roomId);
    if (timer) return;
    const delay = Math.max(0, lastUnknownRefresh + UNKNOWN_REFRESH_MS - Date.now());
    timer = setTimeout(() => {
      timer = null;
      lastUnknownRefresh = Date.now();
      void refresh();
    }, delay);
  }

  // the team key when the user reaches the room only through its team
  function teamKeyOf(s: RoomSummary): string | null {
    const { team, members } = s.room;
    return team && myTeams.includes(team) && !members.includes(me)
      ? teamReaderKey(team)
      : null;
  }

  function applyMessage(m: Message): void {
    const i = items.findIndex((s) => s.room.id === m.roomId);
    if (i < 0) {
      refreshForUnknown(m.roomId);
      return;
    }
    const s = items[i]!;
    // ids sort in creation order, so an older or same message is already counted
    if (s.lastMessage && s.lastMessage.id >= m.id) return;
    // a team reader counts what the room's members sent, like the server
    const counts = teamKeyOf(s)
      ? s.room.members.includes(m.userId)
      : m.userId !== me && m.userId !== SYSTEM_USER_ID;
    const next: RoomSummary = {
      room: { ...s.room, lastMessageAt: m.createdAt },
      lastMessage: m,
      unread: counts ? s.unread + 1 : s.unread,
    };
    items = [next, ...items.slice(0, i), ...items.slice(i + 1)];
    renderItems();
  }

  function applyRead(r: ReadState): void {
    const s = items.find((x) => x.room.id === r.roomId);
    if (!s || s.unread === 0) return;
    if (r.readerKey !== (teamKeyOf(s) ?? me)) return;
    // a read short of the newest message leaves the count for a refresh to fix
    if (s.lastMessage && r.messageId < s.lastMessage.id) return;
    s.unread = 0;
    renderItems();
  }

  const live = (apply: () => void): void => {
    apply();
    if (refreshing) replay.push(apply);
  };

  const offs = [
    client.on('message', (m) => live(() => applyMessage(m))),
    client.on('read', (r) => live(() => applyRead(r))),
    client.on('status', (st) => {
      if (st === 'open') void refresh();
    }),
  ];

  renderItems();
  void refresh();

  return {
    refresh,
    setClassNames(next) {
      classNames = next;
      for (const node of [root, empty, error, loadMore]) {
        const part = node.getAttribute('data-part') as Part;
        applyPart(node, part, classNames);
      }
      renderItems();
    },
    showError,
    destroy() {
      destroyed = true;
      if (timer) clearTimeout(timer);
      for (const off of offs) off();
      root.remove();
    },
  };
}
