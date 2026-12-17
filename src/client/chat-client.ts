import type { ClientFrame, ServerFrame } from '../shared/protocol.js';
import { PROTOCOL_VERSION, parseServerFrame } from '../shared/protocol.js';
import type {
  ChatUser,
  ErrorCode,
  Message,
  ReadState,
  RoomSummary,
  UserProfile,
} from '../shared/types.js';
import { reconnectDelay } from './backoff.js';
import { Emitter } from './emitter.js';
import { openRoomHandle } from './room.js';
import type { RoomHandle } from './room.js';

export type ClientStatus =
  'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed';

export type ChatClientOptions = {
  url: string;
  token: string | (() => string | Promise<string>);
  WebSocket?: typeof WebSocket;
  reconnect?: { minDelayMs?: number; maxDelayMs?: number } | false;
  requestTimeoutMs?: number;
};

const ERROR_CODES: readonly ErrorCode[] = [
  'invalid',
  'unauthorized',
  'forbidden',
  'not_found',
  'too_long',
  'empty',
  'rate_limited',
  'timeout',
  'internal',
];

export class ChatRequestError extends Error {
  code: ErrorCode;
  constructor(code: ErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'ChatRequestError';
    this.code = code;
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;
// request frames: every client frame that carries a reqId, minus v and reqId
export type RequestFrame = DistributiveOmit<
  Extract<ClientFrame, { reqId: string }>,
  'v' | 'reqId'
>;

// fire-and-forget frames: client frames without a reqId, minus v and auth
export type SendFrame = DistributiveOmit<
  Exclude<ClientFrame, { reqId: string } | { type: 'auth' }>,
  'v'
>;

export type ChatClient = {
  readonly status: ClientStatus;
  readonly user: ChatUser | null;
  connect(): Promise<void>;
  close(): void;
  listRooms(opts?: {
    before?: { at: number; id: string };
  }): Promise<{ rooms: RoomSummary[]; hasMore: boolean }>;
  // the same handle while open; concurrent calls share one request.
  // each call takes a reference: the handle closes on the last close()
  openRoom(roomId: string): Promise<RoomHandle>;
  profile(id: string): UserProfile | undefined;
  on(event: 'status', fn: (s: ClientStatus) => void): () => void;
  on(event: 'message', fn: (m: Message) => void): () => void;
  on(event: 'read', fn: (r: ReadState) => void): () => void;
  on(event: 'error', fn: (e: ChatRequestError) => void): () => void;
  request<T extends ServerFrame = ServerFrame>(frame: RequestFrame): Promise<T>;
  // fire-and-forget (typing, close); false when not connected or send failed
  send(frame: SendFrame): boolean;
  // raw server frames after auth, for room handles
  onFrame(fn: (frame: ServerFrame) => void): () => void;
};

type Events = {
  status: ClientStatus;
  message: Message;
  read: ReadState;
  error: ChatRequestError;
  frame: ServerFrame;
};

type Pending = {
  resolve: (f: ServerFrame) => void;
  reject: (e: ChatRequestError) => void;
  timer: ReturnType<typeof setTimeout>;
};

type Waiter = { resolve: () => void; reject: (e: Error) => void };

export const isObj = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

function toProfile(x: unknown): UserProfile | null {
  if (!isObj(x) || typeof x['id'] !== 'string') return null;
  const p: UserProfile = { id: x['id'] };
  if (typeof x['name'] === 'string') p.name = x['name'];
  if (typeof x['avatarUrl'] === 'string') p.avatarUrl = x['avatarUrl'];
  return p;
}

export function toMessage(x: unknown): Message | null {
  if (!isObj(x)) return null;
  const { id, roomId, userId, text, createdAt } = x;
  if (
    typeof id !== 'string' ||
    typeof roomId !== 'string' ||
    typeof userId !== 'string' ||
    typeof text !== 'string' ||
    typeof createdAt !== 'number'
  ) {
    return null;
  }
  return { id, roomId, userId, text, createdAt };
}

export function toReadState(x: unknown): ReadState | null {
  if (!isObj(x)) return null;
  const { roomId, readerKey, messageId } = x;
  if (
    typeof roomId !== 'string' ||
    typeof readerKey !== 'string' ||
    typeof messageId !== 'string'
  ) {
    return null;
  }
  return { roomId, readerKey, messageId };
}

function toUser(x: unknown): ChatUser | null {
  const p = toProfile(x);
  if (!p || !isObj(x)) return null;
  const user: ChatUser = { ...p };
  const { teams } = x;
  if (Array.isArray(teams)) {
    user.teams = teams.filter((t): t is string => typeof t === 'string');
  }
  return user;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const warned = new Set<string>();

// true for ws:// to a non-local host, where the token would travel unencrypted
export function isInsecureUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'ws:' && !LOCAL_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

export function createChatClient(options: ChatClientOptions): ChatClient {
  if (isInsecureUrl(options.url) && !warned.has(options.url)) {
    warned.add(options.url);
    console.warn('@the-node-forge/chat: use wss:// so the auth token is encrypted');
  }
  const reconnectOpts =
    options.reconnect === false
      ? null
      : {
          minDelayMs: options.reconnect?.minDelayMs ?? 500,
          maxDelayMs: options.reconnect?.maxDelayMs ?? 10000,
        };
  const requestTimeoutMs = options.requestTimeoutMs ?? 10000;
  const emitter = new Emitter<Events>();
  const profiles = new Map<string, UserProfile>();
  const pending = new Map<string, Pending>();

  let status: ClientStatus = 'idle';
  let user: ChatUser | null = null;
  let socket: WebSocket | null = null;
  let ready = false;
  let epoch = 0;
  let attempt = 0;
  let reqCounter = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let waiter: Waiter | null = null;
  let waiterPromise: Promise<void> | null = null;

  function setStatus(next: ClientStatus): void {
    if (status === next) return;
    status = next;
    emitter.emit('status', next);
  }

  function rejectPending(message: string): void {
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      pending.delete(id);
      p.reject(new ChatRequestError('timeout', message));
    }
  }

  function settleWaiter(err?: Error): void {
    const w = waiter;
    waiter = null;
    waiterPromise = null;
    if (!w) return;
    if (err) w.reject(err);
    else w.resolve();
  }

  function fail(err: ChatRequestError): void {
    setStatus('closed');
    emitter.emit('error', err);
  }

  function scheduleReconnect(): void {
    if (!reconnectOpts) {
      setStatus('closed');
      return;
    }
    setStatus('reconnecting');
    const delay = reconnectDelay(attempt, reconnectOpts);
    attempt += 1;
    const myEpoch = epoch;
    timer = setTimeout(() => {
      timer = null;
      if (myEpoch === epoch) void openSocket(myEpoch);
    }, delay);
  }

  function handleDrop(code: number): void {
    socket = null;
    ready = false;
    user = null;
    rejectPending('connection lost');
    if (code === 4001) {
      const err = new ChatRequestError('unauthorized', 'unauthorized');
      fail(err);
      settleWaiter(err);
      return;
    }
    if (waiter) {
      // dropped before the first ready of a connect() call
      const err = new ChatRequestError(
        code === 4002 ? 'timeout' : 'internal',
        `connection closed (${code})`,
      );
      setStatus('closed');
      settleWaiter(err);
      return;
    }
    scheduleReconnect();
  }

  function harvestProfiles(frame: Record<string, unknown>): void {
    const list = frame['profiles'];
    if (Array.isArray(list)) {
      for (const item of list) {
        const p = toProfile(item);
        if (p) profiles.set(p.id, p);
      }
    }
    const one = toProfile(frame['profile']);
    if (one) profiles.set(one.id, one);
  }

  function handleFrame(frame: ServerFrame): void {
    const f = frame as Record<string, unknown> & ServerFrame;
    harvestProfiles(f);
    const { reqId } = f;
    if (typeof reqId === 'string') {
      const p = pending.get(reqId);
      if (p) {
        clearTimeout(p.timer);
        pending.delete(reqId);
        if (frame.type === 'error') {
          const code = ERROR_CODES.find((c) => c === f['code']) ?? 'internal';
          const msg = typeof f['message'] === 'string' ? f['message'] : code;
          p.reject(new ChatRequestError(code, msg));
        } else {
          p.resolve(frame);
        }
      }
    } else if (frame.type === 'error') {
      const code = ERROR_CODES.find((c) => c === f['code']) ?? 'internal';
      const msg = typeof f['message'] === 'string' ? f['message'] : code;
      emitter.emit('error', new ChatRequestError(code, msg));
    } else if (frame.type === 'message') {
      const m = toMessage(f['message']);
      if (m) emitter.emit('message', m);
    } else if (frame.type === 'read') {
      const r = toReadState(f);
      if (r) emitter.emit('read', r);
    }
    emitter.emit('frame', frame);
  }

  function onRaw(ws: WebSocket, data: unknown): void {
    if (ws !== socket || typeof data !== 'string') return;
    const frame = parseServerFrame(data);
    if (!frame) return;
    if (!ready) {
      if (frame.type !== 'ready') return;
      const u = toUser((frame as Record<string, unknown>)['user']);
      if (!u) {
        // protocol failure: treat as a drop
        ws.onclose = null;
        try {
          ws.close();
        } catch {
          // already closing
        }
        handleDrop(1002);
        return;
      }
      ready = true;
      user = u;
      attempt = 0;
      setStatus('open');
      settleWaiter();
      return;
    }
    handleFrame(frame);
  }

  async function openSocket(myEpoch: number): Promise<void> {
    let token: string;
    try {
      token =
        typeof options.token === 'function' ? await options.token() : options.token;
    } catch (e) {
      if (myEpoch !== epoch) return;
      if (waiter) {
        setStatus('closed');
        settleWaiter(
          new ChatRequestError(
            'unauthorized',
            e instanceof Error ? e.message : 'token unavailable',
          ),
        );
      } else {
        scheduleReconnect();
      }
      return;
    }
    if (myEpoch !== epoch) return;
    const WS = options.WebSocket ?? globalThis.WebSocket;
    let ws: WebSocket;
    try {
      ws = new WS(options.url);
    } catch (e) {
      if (waiter) {
        setStatus('closed');
        settleWaiter(
          new ChatRequestError(
            'internal',
            e instanceof Error ? e.message : 'connect',
          ),
        );
      } else {
        scheduleReconnect();
      }
      return;
    }
    socket = ws;
    ready = false;
    ws.onopen = () => {
      if (ws !== socket) return;
      const auth: ClientFrame = { v: PROTOCOL_VERSION, type: 'auth', token };
      try {
        ws.send(JSON.stringify(auth));
      } catch {
        ws.onclose = null;
        try {
          ws.close();
        } catch {
          // already closing
        }
        handleDrop(1006);
      }
    };
    ws.onmessage = (ev: MessageEvent) => onRaw(ws, ev.data);
    ws.onclose = (ev: CloseEvent) => {
      if (ws === socket) handleDrop(ev.code);
    };
  }

  function connect(): Promise<void> {
    if (status === 'open') return Promise.resolve();
    if (waiterPromise) return waiterPromise;
    if (status === 'reconnecting') {
      return new Promise<void>((resolve, reject) => {
        const off = emitter.on('status', (s) => {
          if (s === 'open') {
            off();
            resolve();
          } else if (s === 'closed') {
            off();
            reject(new ChatRequestError('internal', 'closed'));
          }
        });
      });
    }
    epoch += 1;
    attempt = 0;
    waiterPromise = new Promise<void>((resolve, reject) => {
      waiter = { resolve, reject };
    });
    const p = waiterPromise;
    setStatus('connecting');
    void openSocket(epoch);
    return p;
  }

  function close(): void {
    epoch += 1;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const ws = socket;
    socket = null;
    ready = false;
    user = null;
    if (ws) {
      ws.onclose = null;
      ws.onmessage = null;
      ws.onopen = null;
      try {
        ws.close(1000);
      } catch {
        // already closed
      }
    }
    rejectPending('client closed');
    setStatus('closed');
    settleWaiter(new ChatRequestError('internal', 'client closed'));
  }

  function send(frame: SendFrame): boolean {
    const ws = socket;
    if (!ws || !ready) return false;
    try {
      ws.send(JSON.stringify({ ...frame, v: PROTOCOL_VERSION }));
      return true;
    } catch {
      return false;
    }
  }

  function request<T extends ServerFrame = ServerFrame>(
    frame: RequestFrame,
  ): Promise<T> {
    const ws = socket;
    if (!ws || !ready) {
      return Promise.reject(new ChatRequestError('timeout', 'not connected'));
    }
    reqCounter += 1;
    const reqId = String(reqCounter);
    return new Promise<T>((resolve, reject) => {
      const t = setTimeout(() => {
        pending.delete(reqId);
        reject(new ChatRequestError('timeout', 'request timed out'));
      }, requestTimeoutMs);
      pending.set(reqId, {
        resolve: (f) => resolve(f as T),
        reject,
        timer: t,
      });
      try {
        ws.send(JSON.stringify({ ...frame, v: PROTOCOL_VERSION, reqId }));
      } catch {
        clearTimeout(t);
        pending.delete(reqId);
        reject(new ChatRequestError('timeout', 'send failed'));
      }
    });
  }

  async function listRooms(opts?: { before?: { at: number; id: string } }) {
    const frame: RequestFrame = opts?.before
      ? { type: 'rooms', before: opts.before }
      : { type: 'rooms' };
    const res = await request<Extract<ServerFrame, { type: 'rooms.result' }>>(frame);
    const rooms = Array.isArray(res.rooms) ? res.rooms : [];
    return { rooms, hasMore: res.hasMore === true };
  }

  const handles = new Map<string, RoomHandle>();
  const opening = new Map<string, Promise<RoomHandle>>();
  // one reference per openRoom() call; the last close() really closes
  const refs = new Map<string, number>();

  function release(roomId: string): boolean {
    const left = (refs.get(roomId) ?? 0) - 1;
    if (left > 0) {
      refs.set(roomId, left);
      return false;
    }
    refs.delete(roomId);
    handles.delete(roomId);
    return true;
  }

  function openRoom(roomId: string): Promise<RoomHandle> {
    const open = handles.get(roomId);
    const inflight = opening.get(roomId);
    refs.set(roomId, (refs.get(roomId) ?? 0) + 1);
    if (open) return Promise.resolve(open);
    if (inflight) return inflight;
    const p = openRoomHandle(api, roomId, { release: () => release(roomId) })
      .then(
        (made) => {
          handles.set(roomId, made);
          return made;
        },
        (e: unknown) => {
          // every caller sharing this request gets the rejection
          refs.delete(roomId);
          throw e;
        },
      )
      .finally(() => opening.delete(roomId));
    opening.set(roomId, p);
    return p;
  }

  const api: ChatClient = {
    get status() {
      return status;
    },
    get user() {
      return user;
    },
    connect,
    close,
    listRooms,
    openRoom,
    profile: (id) => profiles.get(id),
    on: ((event: keyof Events, fn: (v: never) => void) =>
      emitter.on(event, fn as never)) as ChatClient['on'],
    request,
    send,
    onFrame: (fn) => emitter.on('frame', fn),
  };
  return api;
}
