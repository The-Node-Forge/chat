import { MAX_TEXT_LENGTH, teamReaderKey } from '../shared/protocol.js';
import type { ServerFrame } from '../shared/protocol.js';
import { SYSTEM_USER_ID } from '../shared/types.js';
import type { ChatUser, Message, ReadState, RoomView } from '../shared/types.js';
import { ChatRequestError, isObj, toMessage, toReadState } from './chat-client.js';
import type { ChatClient } from './chat-client.js';
import { Emitter } from './emitter.js';

export type PendingMessage = Message & {
  tempId: string;
  status: 'sending' | 'failed';
};

export type RoomHandle = {
  readonly room: RoomView;
  // oldest first; pending at the end
  readonly messages: ReadonlyArray<Message | PendingMessage>;
  readonly reads: ReadonlyArray<ReadState>;
  readonly hasMore: boolean;
  // expire 5000ms after the last typing frame
  readonly typingUserIds: ReadonlyArray<string>;
  loadOlder(): Promise<void>;
  // throws ChatRequestError('empty' | 'too_long') synchronously
  send(text: string): PendingMessage;
  retry(tempId: string): void;
  typing(): void;
  markRead(): void;
  unread(): number;
  close(): void;
  on(event: 'change', fn: () => void): () => void;
  // a failed re-open or catch-up after a reconnect
  on(event: 'error', fn: (e: ChatRequestError) => void): () => void;
};

export type RoomClient = Pick<
  ChatClient,
  'status' | 'user' | 'request' | 'send' | 'onFrame' | 'on'
>;

// release drops one reference; true when it was the last one
export type RoomOptions = { release: () => boolean };

const PAGE = 50;
const TYPING_THROTTLE_MS = 3000;
const TYPING_TTL_MS = 5000;
const TEMP_ID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';

type OpenState = {
  room: RoomView;
  messages: Message[];
  reads: ReadState[];
  hasMore: boolean;
};

type Pending = {
  msg: PendingMessage;
  inFlight: boolean;
  // the last attempt ended without a reply, so the server may have stored it
  lostInFlight: boolean;
};

const byId = (a: { id: string }, b: { id: string }) =>
  a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

function tempId(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => TEMP_ID_CHARS[b % TEMP_ID_CHARS.length]).join('');
}

const strings = (x: unknown): x is string[] =>
  Array.isArray(x) && x.every((v) => typeof v === 'string');

function toRoomView(x: unknown): RoomView | null {
  if (!isObj(x)) return null;
  const { id, kind, members, team, teamName, meta, createdAt, lastMessageAt } = x;
  if (
    typeof id !== 'string' ||
    (kind !== 'private' && kind !== 'open') ||
    !strings(members) ||
    typeof createdAt !== 'number' ||
    typeof lastMessageAt !== 'number'
  ) {
    return null;
  }
  const room: RoomView = {
    id,
    kind,
    members: [...members],
    createdAt,
    lastMessageAt,
  };
  if (typeof team === 'string') room.team = team;
  if (typeof teamName === 'string') room.teamName = teamName;
  if (isObj(meta)) room.meta = meta;
  return room;
}

function listOf<T>(x: unknown, parse: (v: unknown) => T | null): T[] {
  if (!Array.isArray(x)) return [];
  return x.map(parse).filter((v): v is T => v !== null);
}

const badReply = () => new ChatRequestError('internal', 'invalid reply');

const field = (frame: ServerFrame, key: string): unknown =>
  (frame as Record<string, unknown>)[key];

async function requestOpen(client: RoomClient, roomId: string): Promise<OpenState> {
  const res = await client.request({ type: 'open', roomId });
  const room = res.type === 'open.result' ? toRoomView(field(res, 'room')) : null;
  if (!room || room.id !== roomId) throw badReply();
  return {
    room,
    messages: listOf(field(res, 'messages'), toMessage).filter(
      (m) => m.roomId === roomId,
    ),
    reads: listOf(field(res, 'reads'), toReadState).filter(
      (r) => r.roomId === roomId,
    ),
    hasMore: field(res, 'hasMore') === true,
  };
}

export async function openRoomHandle(
  client: RoomClient,
  roomId: string,
  opts: RoomOptions,
): Promise<RoomHandle> {
  // keep broadcasts that land between subscribing and the open reply
  const early: Message[] = [];
  const off = client.onFrame((frame) => {
    if (frame.type !== 'message') return;
    const m = toMessage(field(frame, 'message'));
    if (m?.roomId === roomId) early.push(m);
  });
  try {
    const state = await requestOpen(client, roomId);
    state.messages.push(...early);
    return createRoomHandle(client, roomId, state, opts);
  } finally {
    off();
  }
}

function createRoomHandle(
  client: RoomClient,
  roomId: string,
  init: OpenState,
  opts: RoomOptions,
): RoomHandle {
  const emitter = new Emitter<{ change: undefined; error: ChatRequestError }>();
  let me: ChatUser | null = client.user;
  let confirmed: Message[] = [];
  let reads: ReadState[] = [];
  let { room, hasMore } = init;
  let pending: Pending[] = [];
  let view: ReadonlyArray<Message | PendingMessage> = [];
  let typingView: ReadonlyArray<string> = [];
  const typingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let lastTypingAt = -Infinity;
  let loading: Promise<void> | null = null;
  let marking: string | null = null;
  let syncGen = 0;
  let syncing = false;
  // where catch-up resumes; set until a catch-up loop completes
  let catchupFrom: string | undefined;
  let closed = false;

  function rebuild(): void {
    view = [...confirmed, ...pending.map((p) => p.msg)];
  }

  function changed(): void {
    if (closed) return;
    rebuild();
    emitter.emit('change', undefined);
  }

  // returns true when anything new was added
  function add(messages: Message[]): boolean {
    const known = new Set(confirmed.map((m) => m.id));
    const fresh = messages.filter((m) => {
      if (m.roomId !== roomId || known.has(m.id)) return false;
      known.add(m.id);
      return true;
    });
    if (fresh.length === 0) return false;
    confirmed = [...confirmed, ...fresh].sort(byId);
    return true;
  }

  function setRead(r: ReadState): boolean {
    const i = reads.findIndex((x) => x.readerKey === r.readerKey);
    const current = reads[i];
    if (current && current.messageId >= r.messageId) return false;
    reads = current ? reads.map((x, j) => (j === i ? r : x)) : [...reads, r];
    return true;
  }

  function readerKey(): string {
    const id = me?.id ?? '';
    if (room.members.includes(id)) return id;
    const { team } = room;
    return team !== undefined && me?.teams?.includes(team)
      ? teamReaderKey(team)
      : id;
  }

  function stopTyping(userId: string): boolean {
    const t = typingTimers.get(userId);
    if (!t) return false;
    clearTimeout(t);
    typingTimers.delete(userId);
    typingView = [...typingTimers.keys()];
    return true;
  }

  function onTyping(userId: string): void {
    const prior = typingTimers.get(userId);
    if (prior) clearTimeout(prior);
    typingTimers.set(
      userId,
      setTimeout(() => {
        typingTimers.delete(userId);
        typingView = [...typingTimers.keys()];
        changed();
      }, TYPING_TTL_MS),
    );
    if (!prior) {
      typingView = [...typingTimers.keys()];
      changed();
    }
  }

  function setStatus(p: Pending, status: PendingMessage['status']): void {
    p.msg = { ...p.msg, status };
  }

  // a closed client will not reconnect by itself, so nothing held would go out
  function failHeld(): void {
    let any = false;
    for (const p of pending) {
      if (p.inFlight || p.msg.status === 'failed') continue;
      setStatus(p, 'failed');
      any = true;
    }
    if (any) changed();
  }

  // the request's own timeout bounds each attempt; held sends have no timer
  function dispatch(p: Pending): void {
    if (closed || p.inFlight) return;
    if (client.status === 'closed') return failHeld();
    if (syncing || client.status !== 'open') return;
    p.inFlight = true;
    p.lostInFlight = false;
    if (p.msg.status !== 'sending') {
      setStatus(p, 'sending');
      changed();
    }
    const { text, tempId: id } = p.msg;
    client
      .request({ type: 'send', roomId, text, tempId: id })
      .then((res) => {
        const m =
          res.type === 'send.result' ? toMessage(field(res, 'message')) : null;
        if (!m || m.roomId !== roomId) throw badReply();
        if (closed) return;
        pending = pending.filter((x) => x !== p);
        add([m]);
        changed();
      })
      .catch((e: unknown) => {
        if (closed) return;
        p.inFlight = false;
        if (e instanceof ChatRequestError && e.code === 'timeout') {
          p.lostInFlight = true;
          // dropped: stays sending and goes out again after the reconnect
          if (client.status !== 'open' && client.status !== 'closed') return;
        }
        setStatus(p, 'failed');
        changed();
      });
  }

  function flushPending(): void {
    for (const p of pending) {
      if (p.msg.status === 'sending' || p.lostInFlight) dispatch(p);
    }
  }

  async function catchUp(gen: number): Promise<void> {
    while (catchupFrom !== undefined) {
      const res = await client.request({
        type: 'catchup',
        roomId,
        after: catchupFrom,
      });
      if (gen !== syncGen || closed) return;
      const raw = res.type === 'catchup.result' ? field(res, 'messages') : null;
      if (!Array.isArray(raw)) throw badReply();
      const page = listOf(raw, toMessage).filter((m) => m.roomId === roomId);
      if (add(page)) changed();
      if (raw.length < PAGE) {
        catchupFrom = undefined;
        return;
      }
      const last = page[page.length - 1];
      if (!last) throw badReply();
      catchupFrom = last.id;
    }
  }

  async function resync(): Promise<void> {
    syncGen += 1;
    const gen = syncGen;
    syncing = true;
    me = client.user ?? me;
    // a previous catch-up that did not finish resumes from its cursor
    catchupFrom ??= confirmed[confirmed.length - 1]?.id;
    try {
      const state = await requestOpen(client, roomId);
      if (gen !== syncGen || closed) return;
      ({ room } = state);
      for (const r of state.reads) setRead(r);
      if (confirmed.length === 0) ({ hasMore } = state);
      add(state.messages);
      changed();
      await catchUp(gen);
    } catch (e) {
      if (gen !== syncGen || closed) return;
      emitter.emit(
        'error',
        e instanceof ChatRequestError
          ? e
          : new ChatRequestError('internal', 'sync failed'),
      );
    }
    if (gen !== syncGen || closed) return;
    syncing = false;
    flushPending();
  }

  const offFrame = client.onFrame((frame) => {
    if (frame.type === 'message') {
      const m = toMessage(field(frame, 'message'));
      if (!m || m.roomId !== roomId) return;
      const stopped = stopTyping(m.userId);
      if (add([m]) || stopped) changed();
    } else if (frame.type === 'typing') {
      const userId = field(frame, 'userId');
      if (field(frame, 'roomId') !== roomId || typeof userId !== 'string') return;
      if (userId !== me?.id) onTyping(userId);
    } else if (frame.type === 'read') {
      const r = toReadState(frame);
      if (r?.roomId === roomId && setRead(r)) changed();
    }
  });

  const offStatus = client.on('status', (s) => {
    if (s === 'open') void resync();
    else syncGen += 1;
    if (s === 'closed') failHeld();
  });

  for (const r of init.reads) setRead(r);
  add(init.messages);
  rebuild();

  function send(text: string): PendingMessage {
    if (closed) throw new ChatRequestError('invalid', 'room is closed');
    const trimmed = text.trim();
    if (trimmed.length === 0)
      throw new ChatRequestError('empty', 'message is empty');
    if (trimmed.length > MAX_TEXT_LENGTH) {
      throw new ChatRequestError('too_long', 'message too long');
    }
    const id = tempId();
    const p: Pending = {
      msg: {
        id,
        roomId,
        userId: me?.id ?? '',
        text: trimmed,
        createdAt: Date.now(),
        tempId: id,
        status: 'sending',
      },
      inFlight: false,
      lostInFlight: false,
    };
    pending = [...pending, p];
    changed();
    dispatch(p);
    return p.msg;
  }

  function retry(id: string): void {
    const p = pending.find((x) => x.msg.tempId === id);
    if (closed || !p || p.msg.status !== 'failed' || client.status === 'closed') {
      return;
    }
    setStatus(p, 'sending');
    changed();
    dispatch(p);
  }

  function loadOlder(): Promise<void> {
    if (loading) return loading;
    const [oldest] = confirmed;
    if (closed || !hasMore || !oldest) return Promise.resolve();
    const run = async () => {
      const res = await client.request({
        type: 'history',
        roomId,
        before: oldest.id,
      });
      if (res.type !== 'history.result') throw badReply();
      if (closed) return;
      add(listOf(field(res, 'messages'), toMessage));
      hasMore = field(res, 'hasMore') === true;
      changed();
    };
    loading = run().finally(() => {
      loading = null;
    });
    return loading;
  }

  function typing(): void {
    const now = Date.now();
    if (closed || now - lastTypingAt < TYPING_THROTTLE_MS) return;
    if (client.send({ type: 'typing', roomId })) lastTypingAt = now;
  }

  function markRead(): void {
    const newest = confirmed[confirmed.length - 1];
    if (closed || room.kind === 'open' || !newest) return;
    const key = readerKey();
    const current = reads.find((r) => r.readerKey === key)?.messageId;
    if (marking === newest.id || (current !== undefined && current >= newest.id)) {
      return;
    }
    const messageId = newest.id;
    marking = messageId;
    client
      .request({ type: 'read', roomId, messageId })
      .then(() => {
        if (!closed && setRead({ roomId, readerKey: key, messageId })) changed();
      })
      .catch(() => undefined)
      .finally(() => {
        if (marking === messageId) marking = null;
      });
  }

  function unread(): number {
    if (room.kind === 'open') return 0;
    const key = readerKey();
    const after = reads.find((r) => r.readerKey === key)?.messageId;
    // a team reader counts what the room's members sent, like the server
    const counts =
      key === (me?.id ?? '')
        ? (m: Message) => m.userId !== me?.id && m.userId !== SYSTEM_USER_ID
        : (m: Message) => room.members.includes(m.userId);
    return confirmed.filter(
      (m) => (after === undefined || m.id > after) && counts(m),
    ).length;
  }

  function close(): void {
    if (closed || !opts.release()) return;
    closed = true;
    client.send({ type: 'close', roomId });
    offFrame();
    offStatus();
    for (const t of typingTimers.values()) clearTimeout(t);
  }

  return {
    get room() {
      return room;
    },
    get messages() {
      return view;
    },
    get reads() {
      return reads;
    },
    get hasMore() {
      return hasMore;
    },
    get typingUserIds() {
      return typingView;
    },
    loadOlder,
    send,
    retry,
    typing,
    markRead,
    unread,
    close,
    on: ((event: 'change' | 'error', fn: (v: never) => void) =>
      emitter.on(event, fn as never)) as RoomHandle['on'],
  };
}
