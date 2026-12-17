---
title: API Reference
description: Server options, limits and exports.
sidebar_position: 4
---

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

## Sessions

`authenticate` runs once, when the socket connects. The user, including `teams`, is
fixed for the life of that connection, so a revoked token or a team change does not
take effect on its own. Two ways to make it take effect:

- `chat.disconnectUser(userId)` closes that user's connections (code 4003). The
  client reconnects and calls `authenticate` again, so a revoked token is refused and
  new teams are picked up.
- `maxSessionMs` closes every connection after that long, forcing the same
  re-authentication. Off by default.

## Entry points

| Import                            | Use                                                                                                                                                       |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@the-node-forge/chat/server`     | `createChatServer`, `memoryStorage`, `sqliteStorage`, `storageConformance`, `ChatError`, `canAccess`, `readerKeyFor`, `MAX_TEXT_LENGTH`, `SYSTEM_USER_ID` |
| `@the-node-forge/chat/client`     | `createChatClient`, `ChatRequestError`, `reconnectDelay`, `MAX_TEXT_LENGTH`, `SYSTEM_USER_ID`                                                             |
| `@the-node-forge/chat/element`    | `defineChatElement`, `PARTS`                                                                                                                              |
| `@the-node-forge/chat/element.js` | Alias for the single-file bundle (`dist/browser/element.js`) for `<script>` tags (unpkg, jsDelivr)                                                        |

`defineChatElement(tagName = 'node-chat')` registers the element and does nothing if
the name is taken or no DOM exists, so importing it in Node is safe.

## Errors

Server-side `ChatError` and client-side `ChatRequestError` carry a `code`: `invalid`,
`unauthorized`, `forbidden`, `not_found`, `too_long`, `empty`, `rate_limited`,
`timeout` or `internal`.

Generated type documentation for every export is in the **API** section.
