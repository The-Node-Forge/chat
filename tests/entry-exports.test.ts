import * as client from '../src/client/index.js';
import * as server from '../src/server/index.js';

test.each([
  ['server', server],
  ['client', client],
])('%s entry re-exports shared constants', (_n, mod) => {
  expect(mod.SYSTEM_USER_ID).toBe('system');
  expect(mod.MAX_TEXT_LENGTH).toBe(4000);
});
