# @the-node-forge/chat

Live chat for your own app. A WebSocket server you attach to your Node server, a
headless browser client, and a `<node-chat>` web component that looks fine out of the
box and can be restyled with your own Tailwind classes.

- Runs entirely on your server and site. No hosted service, no accounts, no cost.
- Login stays with you: you decide who a token belongs to, the package never sees
  passwords.
- One package, three entry points: `/server`, `/client`, `/element`.
- `ws` is the only runtime dependency.

Everything is a **room with members**:

| Use case         | Shape                                                          |
| ---------------- | -------------------------------------------------------------- |
| Marketplace chat | Private room for two users, with metadata such as the listing. |
| Support chat     | One private room per customer, shared with a team of agents.   |
| Chat room        | One open room that any signed-in user can enter.               |

## Install

```sh
npm install @the-node-forge/chat
```

Requires Node 22 or newer. TypeScript users who use the server types also need
`@types/node`.

## Quick start

Server (Node):

```ts
import { createServer } from 'node:http';
import { createChatServer } from '@the-node-forge/chat/server';

const http = createServer(app); // your existing server

const chat = createChatServer({
  server: http,
  path: '/chat',
  // called once per connection with the token the browser sends
  authenticate: async (token) => {
    const session = await lookupSession(token); // your own auth
    return session ? { id: session.userId, name: session.name } : null;
  },
});

http.listen(3000);

// rooms are always created by your server code, never by clients
await chat.createRoom({ id: 'welcome', kind: 'open' });
```

Browser (ESM):

```html
<node-chat url="wss://example.com/chat" room="welcome"></node-chat>

<script type="module">
  import { defineChatElement } from '@the-node-forge/chat/element';

  defineChatElement();
  document.querySelector('node-chat').token = await fetchChatToken();
</script>
```

Browser (script tag, no build step):

```html
<script src="https://unpkg.com/@the-node-forge/chat/dist/browser/element.js"></script>
<node-chat id="chat" url="wss://example.com/chat" room="welcome"></node-chat>
<script>
  document.getElementById('chat').token = 'the-token-from-your-app';
</script>
```

The bundle registers `<node-chat>` as soon as it loads. The token is a JavaScript
property, not an attribute, so it never shows up in your HTML. In `url` mode the
element waits until `token` is set before it connects.

## Recipes

### Marketplace: a private room per buyer and seller

```ts
const chat = createChatServer({
  server: http,
  authenticate: async (token) => lookupUser(token),
});

// when a buyer contacts a seller; calling it again returns the same room
const { room } = await chat.createRoom({
  id: `listing-${listing.id}:${buyer.id}`,
  kind: 'private',
  members: [buyer.id, seller.id],
  meta: { listingId: listing.id, title: listing.title },
});
```

```html
<node-chat url="wss://example.com/chat" room="listing-42:buyer-9"></node-chat>
```

Show every conversation a user is in with the inbox view:

```html
<node-chat url="wss://example.com/chat" view="inbox"></node-chat>
```

### Support: a team inbox

Each customer gets one private room tagged with a team. Anyone whose `authenticate`
result lists that team can see, read and reply in all of the team's rooms without
being a member. Read state is shared: when one agent reads a room it counts as read
for all agents, and the customer sees "Seen by Support".

```ts
const chat = createChatServer({
  server: http,
  teams: { support: { name: 'Support' } }, // display name for the team
  authenticate: async (token) => {
    const u = await lookupUser(token);
    if (!u) return null;
    return {
      id: u.id,
      name: u.name,
      teams: u.isAgent ? ['support'] : [],
    };
  },
});

// when a customer opens the support widget
await chat.createRoom({
  id: `support-${customer.id}`,
  kind: 'private',
  members: [customer.id],
  team: 'support',
  meta: { title: customer.name },
});
```

```html
<!-- customer -->
<node-chat url="wss://example.com/chat" room="support-123"></node-chat>

<!-- agent: all team rooms, most recent first, with unread counts -->
<node-chat url="wss://example.com/chat" view="inbox"></node-chat>
```

### Open room: a public chat room

```ts
await chat.createRoom({ id: 'lobby', kind: 'open', meta: { title: 'Lobby' } });
```

```html
<node-chat url="wss://example.com/chat" room="lobby"></node-chat>
```

Open rooms are visitor style. A connection is in the room only while it has the room
open. There is no lasting membership, no unread count and no "seen". People get live
messages plus recent history. By default any signed-in user may enter; use
`authorize` to narrow that. When you pass `authorize`, it is checked again for each
live message, and a visitor it refuses is dropped from the room until they reopen it.

## Authentication

1. Your page gets a token from your own app (cookie, session, JWT, anything).
2. The browser passes it to the element (`el.token = ...`) or the client
   (`token: () => getToken()`).
3. The first frame on the socket is `auth`. The server calls your `authenticate`
   function. Returning `null` (or throwing) closes the connection.

`authenticate` returns `{ id, name?, avatarUrl?, teams? }`. The ids `system` and
anything starting with `team:` are reserved: a user with one is refused (4001) and
`createRoom` / `addMember` reject them. The package keeps a display snapshot (`id`,
`name`, `avatarUrl`) of each user who connects, never credentials. If someone has
never connected (for example the other side of a marketplace room you created from
the server), supply `resolveUsers(ids)`.

By default only members can access a private room, and anyone signed in can enter an
open room. To change that, pass `authorize`:

```ts
createChatServer({
  // ...
  authorize: ({ user, room, action, allowed }) => {
    // action is 'view' | 'send' | 'join'; allowed is the built-in answer
    if (room.meta?.['banned'] === user.id) return false;
    return allowed;
  },
});
```

`origins: ['https://example.com']` rejects browsers whose `Origin` header is not in
the list. Clients without an `Origin` header (non-browser clients) are allowed, so
this is protection against other websites, not a replacement for `authenticate`.

Use `wss://` in production. Over `ws://` the token travels unencrypted; the client
logs a warning when it connects to a non-local host that way.

Room `meta` is sent to everyone who can see the room. Don't put secrets or private
notes in it.

### Sessions

`authenticate` runs once, when the socket connects. The user, including `teams`, is
fixed for the life of that connection, so a revoked token or a team change does not
take effect on its own. Two ways to make it take effect:

- `chat.disconnectUser(userId)` closes that user's connections (code 4003). The
  client reconnects and calls `authenticate` again, so a revoked token is refused and
  new teams are picked up.
- `maxSessionMs` closes every connection after that long, forcing the same
  re-authentication. Off by default.

## Server options

| Option                  | Description                                                                            |
| ----------------------- | -------------------------------------------------------------------------------------- |
| `server`                | Existing `http.Server` to attach to. Give either `server` or `port`.                   |
| `port`                  | Start a standalone server on this port.                                                |
| `path`                  | WebSocket path. Default `/chat`.                                                       |
| `authenticate`          | `(token) => ChatUser \| null` (sync or async). Required.                               |
| `authorize`             | `({ user, room, action, allowed }) => boolean`. Optional.                              |
| `storage`               | A `ChatStorage`. Default `memoryStorage()`.                                            |
| `resolveUsers`          | `(ids) => UserProfile[]` for users who have not connected yet.                         |
| `teams`                 | `{ [team]: { name } }` display names for teams.                                        |
| `origins`               | Allowed browser `Origin` values.                                                       |
| `authTimeoutMs`         | How long a socket may stay unauthenticated. Default 5000.                              |
| `rateLimit`             | `{ messages, perMs }` per user. Default 10 messages per 10 seconds.                    |
| `frameLimit`            | `{ frames, perMs }` per user, for every frame. Default 200 per 10 seconds.             |
| `maxConnectionsPerUser` | Further connections are closed with 4008. Default 20.                                  |
| `maxUnauthenticated`    | Sockets waiting to authenticate; above this, upgrades get 503. Default 1000.           |
| `maxBufferedBytes`      | A client that stops reading is dropped past this much queued output. Default 1 MiB.    |
| `maxSessionMs`          | Close connections after this long so clients re-authenticate. Off by default.          |
| `maxTextLength`         | Lower the message length limit (cannot exceed 4,000).                                  |
| `hooks`                 | `onMessage({ message, room, offlineUserIds })`, `onRoomCreated(room)`, `onError(err)`. |

The returned server has `createRoom`, `getRoom`, `addMember`, `removeMember`,
`sendSystemMessage`, `disconnectUser`, `listening()`, `address()` and `close()`.

`onMessage` fires after a message is stored and lists the room members who are not
connected, so you can send your own email or push notification. Open rooms report no
offline members. System messages (`sendSystemMessage`) use the user id `system` and
are shown as centered notes.

`close()` stops the server and its connections. It does not close a storage object
you passed in; close that yourself.

### Hosting

The server needs a long-running Node process. Serverless functions can't hold
WebSocket connections, so deploy it on a VM, container or any always-on Node host.
One server process serves all connections; running several instances is not supported
in v1.

### Limits

- Messages are plain text, trimmed, 1 to 4,000 characters. Length counts UTF-16 code
  units, so an emoji counts as 2.
- 10 messages per 10 seconds per user by default (`rateLimit`), shared across that
  user's tabs.
- 200 frames of any kind per 10 seconds per user (`frameLimit`); frames over it get a
  `rate_limited` error. A connection with more than 100 frames waiting to be
  processed is closed (1008).
- Up to 20 connections per user (`maxConnectionsPerUser`).
- Frames larger than 32 KB get a `too_long` error reply; frames larger than 64 KB
  close the connection (1009). A 4,000 character message always fits.
- Duplicate-send protection: each send carries a temporary id, and the server
  remembers the last 10,000 sends for 5 minutes, server-wide. A message retried after
  a reconnect is delivered once.

## Storage

```ts
import { memoryStorage, sqliteStorage } from '@the-node-forge/chat/server';

createChatServer({ /* ... */ storage: memoryStorage() }); // default, lost on restart
createChatServer({ /* ... */ storage: sqliteStorage({ file: 'chat.db' }) });
```

`sqliteStorage` needs Node 22.5 or newer. It uses Node's built-in `node:sqlite`,
loaded only when you call it. Notes:

- On Node 22 and 24 `node:sqlite` is still flagged experimental and Node prints a
  warning when it loads. Other users never see it.
- It is single-process: run one server process per database file.
- Omit `file` for an in-memory database.

### Writing your own adapter

Implement the `ChatStorage` interface (see `src/server/storage/types.ts`):

```ts
import type { ChatStorage } from '@the-node-forge/chat/server';

export function postgresStorage(pool: Pool): ChatStorage {
  return {
    async createRoom(room) {
      /* insert, return false if the id exists */
    },
    async getRoom(id) {
      /* ... */
    },
    async setMembers(roomId, members) {
      /* ... */
    },
    async listRooms({ userId, teams, limit, before }) {
      /* ... */
    },
    async saveMessage(message) {
      /* also bump the room's lastMessageAt */
    },
    async getMessages(roomId, { limit, before, after }) {
      /* oldest first */
    },
    async countUnread(roomId, { after, excludeUserId, onlyFromUserIds }) {
      /* ... */
    },
    async setRead(state) {
      /* ignore if older than the stored one */
    },
    async getReads(roomId) {
      /* ... */
    },
    async saveProfiles(profiles) {
      /* upsert */
    },
    async getProfiles(ids) {
      /* unknown ids omitted */
    },
    async close() {
      /* optional */
    },
  };
}
```

`storageConformance(create)` returns a list of `{ name, run }` cases that check an
adapter against the behavior the server relies on. Plug it into any test runner:

```ts
import { storageConformance } from '@the-node-forge/chat/server';

describe('postgresStorage', () => {
  for (const { name, run } of storageConformance(() =>
    postgresStorage(testPool()),
  )) {
    it(name, run);
  }
});
```

## The `<node-chat>` element

Attributes:

| Attribute     | Description                                           |
| ------------- | ----------------------------------------------------- |
| `url`         | WebSocket URL of your server.                         |
| `room`        | Room id to open.                                      |
| `view`        | `inbox` shows the room list instead of a single room. |
| `placeholder` | Input placeholder text.                               |
| `unstyled`    | Turns the default stylesheet off entirely.            |

Properties:

| Property     | Description                                                                                                                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `token`      | Token for `authenticate`: a string, or a function returning one (may be async), called on every connect. In `url` mode the element waits for it. |
| `classNames` | Classes per part, see below.                                                                                                                     |
| `client`     | A `ChatClient` to use instead of `url` and `token`.                                                                                              |

Events (all bubble): `chat-ready` (`{ user }`), `chat-message` (the message),
`chat-error` (`{ code, message }`), and a cancelable `room-select` (`{ roomId }`)
fired in inbox view before a room opens.

The element renders in the normal page DOM (no shadow DOM), sets message text with
`textContent` only, and shows failed sends with a retry button.

### Restyling with Tailwind

Default styles use `:where(...)` selectors with zero specificity, so any class you
add wins without `!important`. Pass classes per part:

```js
const chat = document.querySelector('node-chat');
chat.classNames = {
  root: 'rounded-2xl shadow-lg h-[600px]',
  bubbleOwn: 'bg-emerald-600 text-white',
  bubbleOther: 'bg-slate-100 text-slate-900',
  input: 'border-slate-300 focus:ring-2 focus:ring-emerald-500',
  sendButton: 'bg-emerald-600 hover:bg-emerald-700',
};
```

Tailwind only generates classes it finds in your source files. Class names written in
your own code, like the object above, are picked up by Tailwind's scanner, so they
work as you would expect. The package's own files are not scanned, which is why
classes are passed in rather than built in.

Parts (also the `data-part` attribute on each element, for plain CSS):

`root`, `header`, `title`, `back`, `list`, `empty`, `loadMore`, `bubble`,
`bubbleOwn`, `bubbleOther`, `system`, `author`, `time`, `status`, `seen`, `typing`,
`form`, `input`, `sendButton`, `error`, `inbox`, `roomList`, `roomItem`, `roomName`,
`roomPreview`, `unreadBadge`.

The list is exported as `PARTS`, with the `ClassNames` and `Part` types, from
`@the-node-forge/chat/element`.

### CSS variables

Set these on the element or any ancestor for quick theming:

| Variable           | Default (light)   | Meaning                          |
| ------------------ | ----------------- | -------------------------------- |
| `--chat-accent`    | `#4f46e5`         | Own bubbles, send button, links. |
| `--chat-accent-fg` | `#ffffff`         | Text on top of the accent color. |
| `--chat-bg`        | `#ffffff`         | Background.                      |
| `--chat-fg`        | `#111827`         | Text color.                      |
| `--chat-muted`     | `#f3f4f6`         | Other people's bubbles.          |
| `--chat-radius`    | `12px`            | Corner radius.                   |
| `--chat-font`      | system font stack | Font family.                     |
| `--chat-height`    | `480px`           | Height of the box.               |

Colors follow `prefers-color-scheme`. Add the `unstyled` attribute to drop all
default styles and bring your own.

## Headless client

Build your own UI on the client, which has no DOM dependency and works anywhere
`WebSocket` exists.

```ts
import { createChatClient } from '@the-node-forge/chat/client';

const client = createChatClient({
  url: 'wss://example.com/chat',
  token: () => getToken(), // string or function, may be async; re-read on reconnect
});
await client.connect();

const { rooms } = await client.listRooms(); // [{ room, lastMessage, unread }]
const room = await client.openRoom('support-123');

room.on('change', () => render(room.messages));
await room.loadOlder(); // page back through history
// optimistic; status 'sending' or 'failed'. Throws ChatRequestError
// ('empty' or 'too_long') synchronously for bad text
const pending = room.send('hello');
room.retry(pending.tempId);
room.typing();
room.markRead();
room.unread();
room.close();
```

Client options: `url`, `token`, `WebSocket` (custom implementation), `reconnect`
(`{ minDelayMs, maxDelayMs }` or `false`) and `requestTimeoutMs`. It reconnects
automatically with backoff, re-authenticates, and fetches messages missed while
offline. Events on the client: `status`, `message`, `read`, `error`. Failed requests
reject with `ChatRequestError`, which has a `code`.

## Entry points

| Import                            | Use                                                                                                                                                       |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@the-node-forge/chat/server`     | `createChatServer`, `memoryStorage`, `sqliteStorage`, `storageConformance`, `ChatError`, `canAccess`, `readerKeyFor`, `MAX_TEXT_LENGTH`, `SYSTEM_USER_ID` |
| `@the-node-forge/chat/client`     | `createChatClient`, `ChatRequestError`, `reconnectDelay`, `MAX_TEXT_LENGTH`, `SYSTEM_USER_ID`                                                             |
| `@the-node-forge/chat/element`    | `defineChatElement`, `PARTS`                                                                                                                              |
| `@the-node-forge/chat/element.js` | Alias for the single-file bundle (`dist/browser/element.js`) for `<script>` tags (unpkg, jsDelivr)                                                        |

`defineChatElement(tagName = 'node-chat')` registers the element and does nothing if
the name is taken or no DOM exists, so importing it in Node is safe.

## License

MIT
