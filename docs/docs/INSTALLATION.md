---
title: Installation
description: Installation details.
sidebar_position: 2
---

### Prerequisites

- Node.js 22 or later for the server
- A long-running Node process to host it. Serverless functions can't hold WebSocket
  connections.

### Install

```sh
npm install @the-node-forge/chat
```

TypeScript users who use the server types also need `@types/node` and `@types/ws`.

### Entry points

- `@the-node-forge/chat/server`: Node only
- `@the-node-forge/chat/client`: headless browser client
- `@the-node-forge/chat/element`: registers `<node-chat>`
- `https://unpkg.com/@the-node-forge/chat/dist/browser/element.js`: single file for
  `<script>` tags

For examples, see [Usage](USAGE.md).
