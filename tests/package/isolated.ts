import { createChatClient } from '@the-node-forge/chat/client';
import { defineChatElement } from '@the-node-forge/chat/element';
import { createChatServer, memoryStorage } from '@the-node-forge/chat/server';
import type { ChatClient } from '@the-node-forge/chat/client';
import type { ChatServer } from '@the-node-forge/chat/server';

const server: ChatServer = createChatServer({
  port: 0,
  storage: memoryStorage(),
  authenticate: (token) => (token ? { id: token } : null),
});
const client: ChatClient = createChatClient({ url: 'ws://localhost', token: 't' });
defineChatElement();

export default { server, client };
