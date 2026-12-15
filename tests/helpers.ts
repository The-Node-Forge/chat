import WebSocket from 'ws';

import { createChatServer, createServerCore } from '../src/server/chat-server.js';
import type {
  ChatServer,
  ChatServerOptions,
  HandlerFactory,
  ServerContext,
} from '../src/server/chat-server.js';
import type { ServerFrame } from '../src/shared/protocol.js';
import type { ChatUser } from '../src/shared/types.js';

export const USERS: Record<string, ChatUser> = {
  ta: { id: 'a', name: 'Ann', teams: ['support'] },
  tb: { id: 'b', name: 'Bob' },
  tc: { id: 'c', name: 'Cy' },
};

export type TestSocket = WebSocket & {
  next(type: string, ms?: number): Promise<ServerFrame>;
  nextWhere(match: (f: ServerFrame) => boolean, ms?: number): Promise<ServerFrame>;
  closed: Promise<number>;
};

const baseOptions = (opts: Partial<ChatServerOptions>): ChatServerOptions => ({
  port: 0,
  authenticate: (t) => USERS[t] ?? null,
  ...opts,
});

export async function startServer(
  opts: Partial<ChatServerOptions> = {},
): Promise<ChatServer> {
  const server = createChatServer(baseOptions(opts));
  await server.listening();
  return server;
}

// internal core, optionally with custom frame handlers
export async function startCore(
  opts: Partial<ChatServerOptions> = {},
  factory: HandlerFactory = (c) => ({
    async onFrame(conn) {
      c.sendError(conn, 'invalid', 'unsupported frame');
    },
  }),
): Promise<{ server: ChatServer; ctx: ServerContext }> {
  const core = createServerCore(baseOptions(opts), factory);
  await core.server.listening();
  return core;
}

export function rawConnect(
  server: ChatServer,
  headers?: Record<string, string>,
  path = '/chat',
): TestSocket {
  const { port } = server.address()!;
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, {
    headers,
  }) as TestSocket;
  const queue: ServerFrame[] = [];
  const waiters: Array<() => void> = [];
  ws.on('message', (d) => {
    queue.push(JSON.parse(d.toString()));
    waiters.splice(0).forEach((w) => w());
  });
  ws.closed = new Promise((resolve) => ws.on('close', (code) => resolve(code)));
  ws.on('error', () => undefined);
  ws.nextWhere = async (match, ms = 2000) => {
    const deadline = Date.now() + ms;
    for (;;) {
      const i = queue.findIndex(match);
      if (i >= 0) return queue.splice(i, 1)[0]!;
      const left = deadline - Date.now();
      if (left <= 0) throw new Error('timeout waiting for frame');
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, left);
        waiters.push(() => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  };
  ws.next = (type, ms) =>
    ws
      .nextWhere((f) => f.type === type, ms)
      .catch(() => {
        throw new Error(`timeout waiting for ${type}`);
      });
  return ws;
}

export async function connect(
  server: ChatServer,
  token: string,
  headers?: Record<string, string>,
): Promise<TestSocket> {
  const ws = rawConnect(server, headers);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
    ws.once('unexpected-response', (_req, res) =>
      reject(new Error(`http ${res.statusCode}`)),
    );
  });
  ws.send(JSON.stringify({ v: 1, type: 'auth', token }));
  return ws;
}
