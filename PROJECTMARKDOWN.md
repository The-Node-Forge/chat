<div align="center">

# @the-node-forge/chat

[![CI](https://github.com/The-Node-Forge/chat/actions/workflows/ci.yaml/badge.svg)](https://github.com/The-Node-Forge/chat/actions/workflows/ci.yaml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

[Documentation](https://the-node-forge.github.io/chat/)

</div>

Live chat for your own app: a WebSocket server you attach to your Node server, a
headless browser client, and a `<node-chat>` web component that is styled by default
and restyleable with Tailwind classes.

- Runs on your server and site: no hosted service, accounts or cost
- Login stays with you: you decide who a token belongs to
- Private rooms, team inboxes with shared read state, and open rooms
- History, typing, seen, unread counts, reconnect with catch-up
- Memory or SQLite storage, or write your own adapter
- `ws` is the only runtime dependency

## Installation

```sh
npm install @the-node-forge/chat
```

Requires Node.js 22 or later. The server needs a long-running Node process.

## Usage

```ts
import { createServer } from 'node:http';
import { createChatServer } from '@the-node-forge/chat/server';

const http = createServer();
const chat = createChatServer({
  server: http,
  authenticate: async (token) => lookupUser(token), // { id, name } or null
});
await chat.createRoom({ id: 'lobby', kind: 'open' });
http.listen(3000);
```

```html
<script src="https://unpkg.com/@the-node-forge/chat/dist/browser/element.js"></script>
<node-chat url="wss://example.com/chat" room="lobby"></node-chat>
```

See the [Usage guide](docs/USAGE) for recipes and styling.
