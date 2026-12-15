import type { ChatClient } from '../client/chat-client.js';
import { teamReaderKey } from '../shared/protocol.js';
import { SYSTEM_USER_ID } from '../shared/types.js';
import type { RoomSummary } from '../shared/types.js';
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

  function make<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    part: Part,
  ): HTMLElementTagNameMap[K] {
    const node = doc.createElement(tag);
    applyPart(node, part, classNames);
    return node;
  }

  const root = make('div', 'inbox');
  const list = doc.createElement('ul');
  list.style.cssText = 'margin: 0; padding: 0; list-style: none;';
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
    if (typeof title === 'string' && title) return title;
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
    ctx.onError?.(detail);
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
    try {
      const res = await client.listRooms();
      if (destroyed || run !== seq) return;
      items = res.rooms;
      ({ hasMore } = res);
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
    if (!last) return;
    const run = seq;
    client
      .listRooms({ before: { at: last.room.lastMessageAt, id: last.room.id } })
      .then((res) => {
        if (destroyed || run !== seq) return;
        const known = new Set(items.map((s) => s.room.id));
        items = [...items, ...res.rooms.filter((s) => !known.has(s.room.id))];
        ({ hasMore } = res);
        renderItems();
      })
      .catch((e: unknown) => {
        if (!destroyed) fail(e);
      });
  });

  const offs = [
    client.on('message', (m) => {
      const i = items.findIndex((s) => s.room.id === m.roomId);
      if (i < 0) {
        void refresh();
        return;
      }
      const s = items[i]!;
      const mine = m.userId === me || m.userId === SYSTEM_USER_ID;
      const next: RoomSummary = {
        room: { ...s.room, lastMessageAt: m.createdAt },
        lastMessage: m,
        unread: mine ? s.unread : s.unread + 1,
      };
      items = [next, ...items.slice(0, i), ...items.slice(i + 1)];
      renderItems();
    }),
    client.on('read', (r) => {
      const s = items.find((x) => x.room.id === r.roomId);
      if (!s || s.unread === 0) return;
      const { team, members } = s.room;
      const viaTeam = !!team && myTeams.includes(team) && !members.includes(me);
      const key = viaTeam ? teamReaderKey(team) : me;
      if (r.readerKey !== key) return;
      s.unread = 0;
      renderItems();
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
      for (const off of offs) off();
      root.remove();
    },
  };
}
