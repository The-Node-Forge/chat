import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import type { RawData } from 'ws';

import {
  MAX_ID_LENGTH,
  MAX_SOCKET_BYTES,
  MAX_TEXT_LENGTH,
  parseClientFrame,
  reqIdOf,
} from '../shared/protocol.js';
import type { ClientFrame, ServerFrame } from '../shared/protocol.js';
import { createIdGenerator } from '../shared/ids.js';
import { SYSTEM_USER_ID } from '../shared/types.js';
import type {
  ChatUser,
  ErrorCode,
  Message,
  Room,
  RoomKind,
  RoomView,
  UserProfile,
} from '../shared/types.js';
import { memoryStorage } from './storage/memory.js';
import type { ChatStorage } from './storage/types.js';
import { canAccess } from './access.js';
import type { AuthorizeAction } from './access.js';
import { createHandlers } from './handlers.js';
import { createRateLimiter } from './rate-limit.js';

const DEFAULT_FRAME_LIMIT = { frames: 200, perMs: 10000 };
const DEFAULT_MAX_CONNECTIONS_PER_USER = 20;
const DEFAULT_MAX_UNAUTHENTICATED = 1000;
const DEFAULT_MAX_BUFFERED_BYTES = 1024 * 1024;
const MAX_QUEUED_FRAMES = 100;

export class ChatError extends Error {
  code: ErrorCode;
  constructor(code: ErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'ChatError';
    this.code = code;
  }
}

export type ChatServerOptions = {
  server?: Server;
  port?: number;
  path?: string;
  authenticate: (token: string) => ChatUser | null | Promise<ChatUser | null>;
  authorize?: (ctx: {
    user: ChatUser;
    room: Room;
    action: AuthorizeAction;
    allowed: boolean;
  }) => boolean | Promise<boolean>;
  storage?: ChatStorage;
  resolveUsers?: (ids: string[]) => UserProfile[] | Promise<UserProfile[]>;
  teams?: Record<string, { name: string }>;
  origins?: string[];
  authTimeoutMs?: number;
  rateLimit?: { messages: number; perMs: number };
  frameLimit?: { frames: number; perMs: number };
  maxConnectionsPerUser?: number;
  maxUnauthenticated?: number;
  maxBufferedBytes?: number;
  maxSessionMs?: number;
  maxTextLength?: number;
  hooks?: {
    onMessage?(e: {
      message: Message;
      room: Room;
      offlineUserIds: string[];
    }): void | Promise<void>;
    onRoomCreated?(room: Room): void | Promise<void>;
    onError?(err: unknown): void;
  };
};

export type ChatServer = {
  createRoom(input: {
    id?: string;
    kind: RoomKind;
    members?: string[];
    team?: string;
    meta?: Record<string, unknown>;
  }): Promise<{ room: Room; created: boolean }>;
  getRoom(id: string): Promise<Room | null>;
  addMember(roomId: string, userId: string): Promise<void>;
  removeMember(roomId: string, userId: string): Promise<void>;
  sendSystemMessage(roomId: string, text: string): Promise<Message>;
  // closes the user's connections; clients reconnect and authenticate again
  disconnectUser(userId: string): number;
  close(): Promise<void>;
  address(): AddressInfo | null;
  // resolves once port mode is listening; immediately in server mode
  listening(): Promise<void>;
};

/** @internal */
// per-connection state; user is set once auth succeeds
export type Conn = {
  ws: WebSocket;
  user: ChatUser;
  subscriptions: Set<string>;
};

/** @internal */
// everything a frame handler needs
export type ServerContext = {
  options: ChatServerOptions;
  storage: ChatStorage;
  connections: Map<string, Set<Conn>>;
  maxTextLength: number;
  newId: () => string;
  send(conn: Conn, frame: ServerFrame): void;
  sendError(conn: Conn, code: ErrorCode, message: string, reqId?: string): void;
  // fan-out from the room's current state: subscribers, plus member and team
  // conns for private rooms; private targets are rechecked with isAllowed
  broadcast(room: Room, frame: ServerFrame, opts?: BroadcastOptions): Promise<void>;
  toRoomView(room: Room): RoomView;
  isAllowed(user: ChatUser, room: Room, action: AuthorizeAction): Promise<boolean>;
  report(err: unknown): void;
};

/** @internal */
export type BroadcastOptions = { exclude?: Conn; subscribersOnly?: boolean };

/** @internal */
export type PostAuthFrame = Exclude<ClientFrame, { type: 'auth' }>;

/** @internal */
export type FrameHandlers = {
  onFrame(conn: Conn, frame: PostAuthFrame): Promise<void>;
  onDisconnect?(conn: Conn): void;
};

/** @internal */
// created once per server instance so per-server state is never shared
export type HandlerFactory = (ctx: ServerContext) => FrameHandlers;

export function toRoomView(
  room: Room,
  teams?: Record<string, { name: string }>,
): RoomView {
  if (room.team === undefined) return { ...room };
  return { ...room, teamName: teams?.[room.team]?.name ?? room.team };
}

const isStr = (x: unknown): x is string => typeof x === 'string';

// system messages and team read state use these, so no user may have them
const isReservedId = (id: string): boolean =>
  id === SYSTEM_USER_ID || id.startsWith('team:');

// keep only id/name/avatarUrl/teams with the right types
function sanitizeUser(raw: unknown): ChatUser | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  if (
    !isStr(o['id']) ||
    o['id'].length === 0 ||
    o['id'].length > MAX_ID_LENGTH ||
    isReservedId(o['id'])
  ) {
    return null;
  }
  const user: ChatUser = { id: o['id'] };
  if (isStr(o['name'])) user.name = o['name'];
  if (isStr(o['avatarUrl'])) user.avatarUrl = o['avatarUrl'];
  if (Array.isArray(o['teams']) && o['teams'].every(isStr))
    user.teams = [...o['teams']];
  return user;
}

export function createChatServer(options: ChatServerOptions): ChatServer {
  return createServerCore(options, createHandlers()).server;
}

/** @internal */
// internal: not exported from the package entry
export function createServerCore(
  options: ChatServerOptions,
  handlerFactory: HandlerFactory,
): { server: ChatServer; ctx: ServerContext } {
  if (!options.server && options.port === undefined) {
    throw new TypeError('createChatServer needs either `server` or `port`');
  }
  const path = options.path ?? '/chat';
  const authTimeoutMs = options.authTimeoutMs ?? 5000;
  const storage = options.storage ?? memoryStorage();
  const maxTextLength = Math.min(
    options.maxTextLength ?? MAX_TEXT_LENGTH,
    MAX_TEXT_LENGTH,
  );
  const maxConnectionsPerUser =
    options.maxConnectionsPerUser ?? DEFAULT_MAX_CONNECTIONS_PER_USER;
  const maxUnauthenticated =
    options.maxUnauthenticated ?? DEFAULT_MAX_UNAUTHENTICATED;
  const maxBufferedBytes = options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES;
  const frameLimitOpts = options.frameLimit ?? DEFAULT_FRAME_LIMIT;
  const frameLimit = createRateLimiter({
    messages: frameLimitOpts.frames,
    perMs: frameLimitOpts.perMs,
  });
  let unauthenticated = 0;
  const newId = createIdGenerator();
  const connections = new Map<string, Set<Conn>>();
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_SOCKET_BYTES });

  const report = (err: unknown): void => {
    try {
      options.hooks?.onError?.(err);
    } catch {
      // a throwing error hook must never take the server down
    }
  };

  const send = (conn: Conn, frame: ServerFrame): void => {
    const { ws } = conn;
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(frame));
    // a client that stops reading would make us buffer without bound
    if (ws.bufferedAmount > maxBufferedBytes) ws.terminate();
  };
  const sendError: ServerContext['sendError'] = (conn, code, message, reqId) => {
    const frame: ServerFrame = { v: 1, type: 'error', code, message };
    if (reqId !== undefined) frame.reqId = reqId;
    send(conn, frame);
  };
  const view = (room: Room): RoomView => toRoomView(room, options.teams);
  const isAllowed: ServerContext['isAllowed'] = async (user, room, action) => {
    const allowed = canAccess(user, room, action);
    if (!options.authorize) return allowed;
    return Boolean(await options.authorize({ user, room, action, allowed }));
  };
  const broadcast: ServerContext['broadcast'] = async (room, frame, opts = {}) => {
    const isPrivate = room.kind === 'private';
    const recheck = isPrivate || options.authorize !== undefined;
    const action: AuthorizeAction = isPrivate ? 'view' : 'join';
    const targets: Conn[] = [];
    for (const set of connections.values()) {
      for (const c of set) {
        if (c === opts.exclude) continue;
        if (
          c.subscriptions.has(room.id) ||
          (isPrivate && !opts.subscribersOnly && canAccess(c.user, room, 'view'))
        ) {
          targets.push(c);
        }
      }
    }
    for (const c of targets) {
      if (recheck) {
        let ok = false;
        try {
          ok = await isAllowed(c.user, room, action);
        } catch (err) {
          report(err);
        }
        if (!ok) {
          if (!isPrivate) c.subscriptions.delete(room.id);
          continue;
        }
      }
      send(c, frame);
    }
  };

  const ctx: ServerContext = {
    options,
    storage,
    connections,
    maxTextLength,
    newId,
    send,
    sendError,
    broadcast,
    toRoomView: view,
    isAllowed,
    report,
  };

  const handlers = handlerFactory(ctx);

  const register = (conn: Conn): void => {
    let set = connections.get(conn.user.id);
    if (!set) connections.set(conn.user.id, (set = new Set()));
    set.add(conn);
  };
  const unregister = (conn: Conn): void => {
    const set = connections.get(conn.user.id);
    if (!set) return;
    set.delete(conn);
    if (set.size === 0) connections.delete(conn.user.id);
  };

  async function onFrame(conn: Conn, raw: string): Promise<void> {
    const parsed = parseClientFrame(raw);
    if (!parsed.ok) {
      sendError(conn, parsed.code ?? 'invalid', parsed.message, parsed.reqId);
      return;
    }
    const { frame } = parsed;
    if (frame.type === 'auth') {
      sendError(conn, 'invalid', 'already authenticated');
      return;
    }
    try {
      await handlers.onFrame(conn, frame);
    } catch (err) {
      if (err instanceof ChatError) {
        sendError(
          conn,
          err.code,
          err.message,
          'reqId' in frame ? frame.reqId : undefined,
        );
        return;
      }
      report(err);
      sendError(
        conn,
        'internal',
        'internal error',
        'reqId' in frame ? frame.reqId : undefined,
      );
    }
  }

  wss.on('connection', (ws: WebSocket) => {
    let conn: Conn | null = null;
    let authing = false;
    let closed = false;
    let counted = true;
    // frames run one at a time per connection so open/close can't reorder
    let chain: Promise<void> = Promise.resolve();
    let queued = 0;
    let sessionTimer: ReturnType<typeof setTimeout> | undefined;
    unauthenticated += 1;
    const uncount = (): void => {
      if (counted) unauthenticated -= 1;
      counted = false;
    };

    const timer = setTimeout(() => {
      if (!conn) ws.close(4002, 'auth timeout');
    }, authTimeoutMs);

    ws.on('error', report);
    ws.on('close', () => {
      closed = true;
      uncount();
      clearTimeout(timer);
      clearTimeout(sessionTimer);
      if (conn) {
        unregister(conn);
        try {
          handlers.onDisconnect?.(conn);
        } catch (err) {
          report(err);
        }
      }
    });

    async function authenticate(token: string): Promise<void> {
      authing = true;
      let user: ChatUser | null = null;
      try {
        user = token === '' ? null : sanitizeUser(await options.authenticate(token));
      } catch (err) {
        report(err);
      }
      if (closed) return;
      if (!user) {
        ws.close(4001, 'unauthorized');
        return;
      }
      try {
        const profile: UserProfile = { id: user.id };
        if (user.name !== undefined) profile.name = user.name;
        if (user.avatarUrl !== undefined) profile.avatarUrl = user.avatarUrl;
        await storage.saveProfiles([profile]);
      } catch (err) {
        report(err);
        ws.close(1011, 'internal error');
        return;
      }
      if (closed) return;
      clearTimeout(timer);
      if ((connections.get(user.id)?.size ?? 0) >= maxConnectionsPerUser) {
        ws.close(4008, 'too many connections');
        return;
      }
      uncount();
      conn = { ws, user, subscriptions: new Set() };
      register(conn);
      if (options.maxSessionMs !== undefined) {
        sessionTimer = setTimeout(
          () => ws.close(4003, 'session expired'),
          options.maxSessionMs,
        );
      }
      send(conn, { v: 1, type: 'ready', user });
    }

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (closed) return;
      const raw = isBinary ? null : data.toString();
      if (conn) {
        if (raw === null) {
          sendError(conn, 'invalid', 'binary frames not supported');
          return;
        }
        if (!frameLimit.take(conn.user.id)) {
          sendError(conn, 'rate_limited', 'too many requests', reqIdOf(raw));
          return;
        }
        if (queued >= MAX_QUEUED_FRAMES) {
          ws.close(1008, 'too many pending frames');
          return;
        }
        queued += 1;
        const c = conn;
        chain = chain.then(() => onFrame(c, raw)).finally(() => (queued -= 1));
        return;
      }
      if (authing || raw === null) {
        ws.close(4001, 'unauthorized');
        return;
      }
      const parsed = parseClientFrame(raw);
      if (!parsed.ok || parsed.frame.type !== 'auth') {
        ws.close(4001, 'unauthorized');
        return;
      }
      void authenticate(parsed.frame.token);
    });
  });

  const ownServer = options.server ? null : createServer();
  const httpServer = (options.server ?? ownServer) as Server;

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    let pathname: string;
    try {
      ({ pathname } = new URL(req.url ?? '/', 'http://localhost'));
    } catch {
      pathname = '';
    }
    if (pathname !== path) {
      // other paths belong to the developer's listeners; only an unclaimed socket is dropped
      if (httpServer.listenerCount('upgrade') === 1) socket.destroy();
      return;
    }
    if (unauthenticated >= maxUnauthenticated) {
      socket.write(
        'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
      );
      socket.destroy();
      return;
    }
    const { origins } = options;
    const { origin } = req.headers;
    if (origins && origin !== undefined && !origins.includes(origin)) {
      socket.write(
        'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
      );
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  };
  httpServer.on('upgrade', onUpgrade);

  let listeningPromise: Promise<void> = Promise.resolve();
  if (ownServer) {
    listeningPromise = new Promise<void>((resolve, reject) => {
      ownServer.once('error', (err) => {
        report(err);
        reject(err);
      });
      ownServer.listen(options.port, resolve);
    });
    listeningPromise.catch(() => undefined);
  }

  const requireRoom = async (roomId: string): Promise<Room> => {
    const room = await storage.getRoom(roomId);
    if (!room) throw new ChatError('not_found', 'room not found');
    return room;
  };
  const requireMemberRoom = async (roomId: string): Promise<Room> => {
    const room = await requireRoom(roomId);
    if (room.kind === 'open')
      throw new ChatError('invalid', 'open rooms have no members');
    return room;
  };

  let closePromise: Promise<void> | null = null;

  // member changes read-modify-write the member list, so run them one at a time per room
  const locks = new Map<string, Promise<void>>();
  const withRoomLock = <T>(roomId: string, fn: () => Promise<T>): Promise<T> => {
    const run = (locks.get(roomId) ?? Promise.resolve()).then(fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    locks.set(roomId, tail);
    void tail.then(() => {
      if (locks.get(roomId) === tail) locks.delete(roomId);
    });
    return run;
  };
  const checkUserId = (userId: unknown): void => {
    if (!isStr(userId) || userId === '' || userId.length > MAX_ID_LENGTH) {
      throw new ChatError('invalid', 'invalid user id');
    }
  };
  const checkMemberId = (userId: unknown): void => {
    checkUserId(userId);
    if (isReservedId(userId as string)) {
      throw new ChatError('invalid', 'reserved user id');
    }
  };

  const server: ChatServer = {
    async createRoom(input) {
      if (
        input.id !== undefined &&
        (!isStr(input.id) || input.id === '' || input.id.length > MAX_ID_LENGTH)
      ) {
        throw new ChatError('invalid', 'invalid room id');
      }
      if (input.kind !== 'private' && input.kind !== 'open') {
        throw new ChatError('invalid', 'invalid room kind');
      }
      if (input.team !== undefined && (!isStr(input.team) || input.team === '')) {
        throw new ChatError('invalid', 'invalid team');
      }
      const members = [...new Set(input.members ?? [])];
      members.forEach(checkMemberId);
      if (
        input.kind === 'private' &&
        members.length === 0 &&
        input.team === undefined
      ) {
        throw new ChatError('invalid', 'private room needs members or a team');
      }
      const id = input.id ?? randomUUID();
      const now = Date.now();
      const room: Room = {
        id,
        kind: input.kind,
        members,
        createdAt: now,
        lastMessageAt: now,
      };
      if (input.team !== undefined) room.team = input.team;
      if (input.meta !== undefined) room.meta = input.meta;
      if (!(await storage.createRoom(room))) {
        return { room: await requireRoom(id), created: false };
      }
      try {
        await options.hooks?.onRoomCreated?.(room);
      } catch (err) {
        report(err);
      }
      return { room, created: true };
    },
    getRoom: (id) => storage.getRoom(id),
    async addMember(roomId, userId) {
      checkMemberId(userId);
      await withRoomLock(roomId, async () => {
        const room = await requireMemberRoom(roomId);
        if (room.members.includes(userId)) return;
        await storage.setMembers(roomId, [...room.members, userId]);
      });
    },
    async removeMember(roomId, userId) {
      checkUserId(userId);
      const updated = await withRoomLock(roomId, async () => {
        const room = await requireMemberRoom(roomId);
        const members = room.members.filter((m) => m !== userId);
        await storage.setMembers(roomId, members);
        return { ...room, members };
      });
      for (const c of connections.get(userId) ?? []) {
        let keep = false;
        try {
          keep = await isAllowed(c.user, updated, 'view');
        } catch (err) {
          report(err);
        }
        if (!keep) c.subscriptions.delete(roomId);
      }
    },
    async sendSystemMessage(roomId, text) {
      const room = await requireRoom(roomId);
      const trimmed = text.trim();
      if (trimmed.length === 0) throw new ChatError('empty', 'message is empty');
      if (trimmed.length > maxTextLength)
        throw new ChatError('too_long', 'message too long');
      const message: Message = {
        id: newId(),
        roomId: room.id,
        userId: SYSTEM_USER_ID,
        text: trimmed,
        createdAt: Date.now(),
      };
      await storage.saveMessage(message);
      await broadcast(room, {
        v: 1,
        type: 'message',
        message,
        profile: { id: SYSTEM_USER_ID },
      });
      return message;
    },
    disconnectUser(userId) {
      const conns = [...(connections.get(userId) ?? [])];
      for (const c of conns) c.ws.close(4003, 'disconnected');
      return conns.length;
    },
    close() {
      closePromise ??= (async () => {
        httpServer.off('upgrade', onUpgrade);
        const clients = [...wss.clients];
        await Promise.all(
          clients.map(
            (ws) =>
              new Promise<void>((resolve) => {
                if (ws.readyState === WebSocket.CLOSED) return resolve();
                const t = setTimeout(() => ws.terminate(), 1000);
                ws.once('close', () => {
                  clearTimeout(t);
                  resolve();
                });
                ws.close(1001, 'server closing');
              }),
          ),
        );
        await new Promise<void>((resolve) => wss.close(() => resolve()));
        if (ownServer) {
          await listeningPromise.catch(() => undefined);
          if (ownServer.listening) {
            await new Promise<void>((resolve) => {
              ownServer.close(() => resolve());
              ownServer.closeAllConnections();
            });
          }
        }
      })();
      return closePromise;
    },
    address() {
      const a = httpServer.address();
      return a && typeof a === 'object' ? a : null;
    },
    listening: () => listeningPromise,
  };
  return { server, ctx };
}
