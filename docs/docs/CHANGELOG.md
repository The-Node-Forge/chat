---
title: Changelog
description: A detailed changelog.
sidebar_position: 5
---

### v0.2.0 - 2026-12-17

#### Breaking Changes

- **Server:** `rateLimit` now applies per user instead of per connection, so a user's
  tabs and sockets share one budget (default still 10 messages per 10 seconds).
  Typing indicators are limited per user too.
- **Server:** new default limits can refuse traffic that 0.1.0 accepted: 200 frames
  per 10 seconds per user, 20 connections per user, 1,000 sockets waiting to
  authenticate, 1 MiB of unread output per client, and 100 queued frames per
  connection. Every limit except the queue is configurable.

#### Security

- **Server:** `frameLimit` caps every frame type per user. `rooms`, `open`,
  `history`, `catchup` and `read` had no limit, so one signed-in user could flood
  storage and `resolveUsers`. Frames over it get a `rate_limited` error.
- **Server:** a connection with more than 100 frames waiting to be processed is
  closed (1008). The queue was unbounded.
- **Server:** `maxConnectionsPerUser` (close 4008) and `maxUnauthenticated` (upgrade
  gets 503) bound connection counts.
- **Server:** `maxBufferedBytes` drops clients that stop reading instead of buffering
  their output without limit.
- **Server:** when `authorize` is given, it is rechecked for live delivery in open
  rooms, and refused visitors are dropped from the room, so bans apply at once.

#### Features

- **Server:** `disconnectUser(userId)` closes a user's connections (4003). Clients
  reconnect and authenticate again, so revoked tokens and team changes take effect.
- **Server:** `maxSessionMs` ends connections after a set time to force the same
  re-authentication. Off by default.
- **Client:** warns once when connecting to a non-local host over `ws://`.

#### Documentation

- Sessions, `wss://` and room `meta` visibility notes; options and limits updated.

### v0.1.0

- Initial release
- `createChatServer` with memory and SQLite storage, `storageConformance`
- Headless `createChatClient` with reconnect and offline catch-up
- `<node-chat>` web component, restyleable with Tailwind classes
