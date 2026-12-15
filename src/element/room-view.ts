import { ChatRequestError } from '../client/chat-client.js';
import type { PendingMessage, RoomHandle } from '../client/room.js';
import { MAX_TEXT_LENGTH, teamReaderKey } from '../shared/protocol.js';
import { SYSTEM_USER_ID } from '../shared/types.js';
import type { Message, UserProfile } from '../shared/types.js';
import { applyPart } from './class-names.js';
import type { ClassNames, Part } from './class-names.js';

export type ChatErrorDetail = { code: string; message: string };

export type RoomViewContext = {
  me: string;
  profile(id: string): UserProfile | undefined;
  classNames: ClassNames;
  placeholder: string;
  onBack?: () => void;
  onError?: (e: ChatErrorDetail) => void;
};

export type RoomViewInstance = {
  update(): void;
  setClassNames(classNames: ClassNames): void;
  setPlaceholder(placeholder: string): void;
  // shows an error without reporting it through onError
  showError(e: ChatErrorDetail): void;
  destroy(): void;
};

const NEAR_BOTTOM_PX = 80;
const TEAM_PREFIX = teamReaderKey('');

const timeFormat = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
});

type MessageNode = { el: HTMLElement; sig: string };

const isPending = (m: Message | PendingMessage): m is PendingMessage =>
  'tempId' in m && 'status' in m;

const keyOf = (m: Message | PendingMessage): string =>
  isPending(m) ? `t:${m.tempId}` : `m:${m.id}`;

export function toErrorDetail(e: unknown): ChatErrorDetail {
  if (e instanceof ChatRequestError) return { code: e.code, message: e.message };
  return {
    code: 'internal',
    message: e instanceof Error ? e.message : 'something went wrong',
  };
}

export function safeAvatarUrl(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const { protocol } = new URL(url);
    return protocol === 'https:' || protocol === 'http:' ? url : null;
  } catch {
    return null;
  }
}

export function renderRoom(
  container: HTMLElement,
  handle: RoomHandle,
  ctx: RoomViewContext,
): RoomViewInstance {
  const doc = container.ownerDocument;
  // every element with a part, so class changes can be re-applied
  const parts = new Map<HTMLElement, Part | readonly Part[]>();
  let appliedClassNames = ctx.classNames;

  function el<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    part?: Part | readonly Part[],
  ): HTMLElementTagNameMap[K] {
    const node = doc.createElement(tag);
    if (part) {
      parts.set(node, part);
      applyPart(node, part, ctx.classNames);
    }
    return node;
  }

  function forgetChildren(root: HTMLElement): void {
    for (const child of Array.from(
      root.querySelectorAll<HTMLElement>('[data-part]'),
    )) {
      parts.delete(child);
    }
  }

  const root = el('div', 'root');
  const header = el('div', 'header');
  if (ctx.onBack) {
    const back = el('button', 'back');
    back.type = 'button';
    back.textContent = '‹ Back';
    back.addEventListener('click', () => ctx.onBack?.());
    header.appendChild(back);
  }
  const title = el('h2', 'title');
  header.appendChild(title);

  const list = el('div', 'list');
  list.setAttribute('role', 'log');
  list.setAttribute('aria-live', 'polite');
  const loadMore = el('button', 'loadMore');
  loadMore.type = 'button';
  loadMore.textContent = 'Load earlier messages';
  const empty = el('div', 'empty');
  empty.textContent = 'No messages yet';
  list.append(loadMore, empty);

  const typing = el('div', 'typing');
  typing.hidden = true;
  const error = el('div', 'error');
  error.setAttribute('role', 'alert');
  error.hidden = true;

  const form = el('form', 'form');
  const input = el('textarea', 'input');
  input.rows = 1;
  input.maxLength = MAX_TEXT_LENGTH;
  function setPlaceholder(text: string): void {
    input.placeholder = text;
    input.setAttribute('aria-label', text);
  }
  setPlaceholder(ctx.placeholder);
  const sendButton = el('button', 'sendButton');
  sendButton.type = 'submit';
  sendButton.textContent = 'Send';
  form.append(input, sendButton);

  root.append(header, list, typing, error, form);

  let destroyed = false;
  const nodes = new Map<string, MessageNode>();
  let firstKey: string | undefined;
  let lastKey: string | undefined;
  let rendered = false;
  let stickToBottom = false;

  function showError(e: ChatErrorDetail): void {
    error.textContent = e.message;
    error.hidden = false;
  }

  function reportError(e: unknown): void {
    // late async failures after destroy belong to a room already left
    if (destroyed) return;
    const detail = toErrorDetail(e);
    showError(detail);
    ctx.onError?.(detail);
  }

  function clearError(): void {
    error.hidden = true;
    error.textContent = '';
  }

  const nameOf = (id: string): string => ctx.profile(id)?.name ?? id;

  function titleText(): string {
    const { room } = handle;
    const metaTitle = room.meta?.['title'];
    if (typeof metaTitle === 'string' && metaTitle) return metaTitle;
    if (room.teamName && room.members.includes(ctx.me)) return room.teamName;
    const other = room.members.find((id) => id !== ctx.me);
    return other ? nameOf(other) : room.id;
  }

  // the newest own confirmed message someone else has read, and the label
  function seenTarget(): { id: string; label: string } | null {
    const { room } = handle;
    if (room.kind !== 'private') return null;
    const mine = new Set([ctx.me]);
    if (room.team && !room.members.includes(ctx.me)) {
      mine.add(teamReaderKey(room.team));
    }
    const others = handle.reads.filter((r) => !mine.has(r.readerKey));
    const { messages } = handle;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      if (isPending(m) || m.userId !== ctx.me) continue;
      const readers = others.filter((r) => r.messageId >= m.id);
      if (readers.length === 0) continue;
      if (readers.some((r) => !r.readerKey.startsWith(TEAM_PREFIX))) {
        return { id: m.id, label: 'Seen' };
      }
      const team = readers[0]!.readerKey.slice(TEAM_PREFIX.length);
      return { id: m.id, label: `Seen by ${room.teamName ?? team}` };
    }
    return null;
  }

  function timeEl(at: number): HTMLTimeElement {
    const t = el('time', 'time');
    const date = new Date(at);
    t.dateTime = date.toISOString();
    t.textContent = timeFormat.format(date);
    return t;
  }

  function fill(
    node: HTMLElement,
    m: Message | PendingMessage,
    seen: string | null,
  ) {
    forgetChildren(node);
    node.replaceChildren();
    if (m.userId === SYSTEM_USER_ID) {
      const text = doc.createElement('span');
      text.textContent = m.text;
      node.append(text, ' ', timeEl(m.createdAt));
      return;
    }
    if (m.userId !== ctx.me) {
      const author = el('div', 'author');
      const avatar = safeAvatarUrl(ctx.profile(m.userId)?.avatarUrl);
      if (avatar) {
        const img = doc.createElement('img');
        img.setAttribute('src', avatar);
        img.setAttribute('alt', '');
        img.setAttribute('width', '20');
        img.setAttribute('height', '20');
        img.setAttribute('referrerpolicy', 'no-referrer');
        author.appendChild(img);
      }
      const name = doc.createElement('span');
      name.textContent = nameOf(m.userId);
      author.appendChild(name);
      node.appendChild(author);
    }
    const text = doc.createElement('div');
    text.textContent = m.text;
    node.appendChild(text);
    const footer = doc.createElement('div');
    footer.appendChild(timeEl(m.createdAt));
    if (isPending(m)) {
      const status = el('span', 'status');
      if (m.status === 'failed') {
        const retry = doc.createElement('button');
        retry.type = 'button';
        retry.textContent = 'Retry';
        retry.addEventListener('click', () => {
          try {
            handle.retry(m.tempId);
          } catch (e) {
            reportError(e);
          }
        });
        status.append('Not sent · ', retry);
      } else {
        status.textContent = 'Sending…';
      }
      footer.append(' ', status);
    }
    node.appendChild(footer);
    if (seen) {
      const s = el('div', 'seen');
      s.textContent = seen;
      node.appendChild(s);
    }
  }

  function messagePart(m: Message): readonly Part[] {
    if (m.userId === SYSTEM_USER_ID) return ['system'];
    return ['bubble', m.userId === ctx.me ? 'bubbleOwn' : 'bubbleOther'];
  }

  function signature(m: Message | PendingMessage, seen: string | null): string {
    const p = ctx.profile(m.userId);
    return JSON.stringify([
      m.id,
      m.text,
      m.createdAt,
      isPending(m) ? m.status : '',
      seen ?? '',
      p?.name ?? '',
      p?.avatarUrl ?? '',
    ]);
  }

  function reconcile(): { prepended: boolean; appended: boolean } {
    const { messages } = handle;
    const seen = seenTarget();
    const wanted = new Set<string>();
    let prev: HTMLElement = empty;
    for (const m of messages) {
      const key = keyOf(m);
      wanted.add(key);
      const label = seen && !isPending(m) && seen.id === m.id ? seen.label : null;
      const sig = signature(m, label);
      let node = nodes.get(key);
      if (!node) {
        const created = el('div', messagePart(m));
        if (!isPending(m)) created.setAttribute('data-message-id', m.id);
        node = { el: created, sig: '' };
        nodes.set(key, node);
      }
      if (node.sig !== sig) {
        fill(node.el, m, label);
        node.sig = sig;
      }
      if (prev.nextSibling !== node.el) list.insertBefore(node.el, prev.nextSibling);
      prev = node.el;
    }
    for (const [key, node] of nodes) {
      if (wanted.has(key)) continue;
      forgetChildren(node.el);
      parts.delete(node.el);
      node.el.remove();
      nodes.delete(key);
    }
    const first = messages[0] ? keyOf(messages[0]) : undefined;
    const last = messages[messages.length - 1];
    const lastK = last ? keyOf(last) : undefined;
    const result = {
      prepended: first !== firstKey && firstKey !== undefined && nodes.has(firstKey),
      appended: lastK !== lastKey,
    };
    firstKey = first;
    lastKey = lastK;
    return result;
  }

  const nearBottom = (): boolean =>
    list.scrollHeight - list.scrollTop - list.clientHeight <= NEAR_BOTTOM_PX;

  function maybeMarkRead(): void {
    if (doc.visibilityState !== 'hidden' && nearBottom()) handle.markRead();
  }

  function update(): void {
    if (appliedClassNames !== ctx.classNames) {
      appliedClassNames = ctx.classNames;
      for (const [node, part] of parts) applyPart(node, part, ctx.classNames);
    }
    const wasNearBottom = nearBottom();
    const prevHeight = list.scrollHeight;
    const prevTop = list.scrollTop;

    title.textContent = titleText();
    loadMore.hidden = !handle.hasMore;
    empty.hidden = handle.messages.length > 0;
    const { prepended, appended } = reconcile();

    const typers = handle.typingUserIds;
    typing.hidden = typers.length === 0;
    typing.textContent =
      typers.length === 0
        ? ''
        : typers.length === 1
          ? `${nameOf(typers[0]!)} is typing…`
          : `${typers.length} people are typing…`;

    if (!rendered || (appended && (wasNearBottom || stickToBottom))) {
      list.scrollTop = list.scrollHeight;
    } else if (prepended) {
      list.scrollTop = prevTop + (list.scrollHeight - prevHeight);
    }
    rendered = true;
    stickToBottom = false;
    maybeMarkRead();
  }

  function submit(): void {
    const text = input.value;
    if (!text.trim()) return;
    clearError();
    stickToBottom = true;
    try {
      handle.send(text);
    } catch (e) {
      stickToBottom = false;
      reportError(e);
      return;
    }
    input.value = '';
  }

  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    submit();
  });
  input.addEventListener('keydown', (ev) => {
    // keyCode 229: an ime is composing in browsers without isComposing
    if (ev.key !== 'Enter' || ev.shiftKey || ev.isComposing || ev.keyCode === 229) {
      return;
    }
    ev.preventDefault();
    submit();
  });
  input.addEventListener('input', () => {
    if (input.value.trim()) handle.typing();
  });
  list.addEventListener('scroll', maybeMarkRead);
  loadMore.addEventListener('click', () => {
    if (loadMore.disabled) return;
    loadMore.disabled = true;
    handle
      .loadOlder()
      .catch(reportError)
      .finally(() => {
        loadMore.disabled = false;
      });
  });

  const offChange = handle.on('change', update);
  const offError = handle.on('error', reportError);

  container.appendChild(root);
  update();

  return {
    update,
    setClassNames(classNames) {
      ctx.classNames = classNames;
      update();
    },
    setPlaceholder,
    showError,
    destroy() {
      destroyed = true;
      offChange();
      offError();
      root.remove();
      parts.clear();
      nodes.clear();
    },
  };
}
