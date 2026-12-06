import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createPageSession } from '../lib/studio/page-session.js';
import { readBody } from '../lib/studio/preview.js';

test('page sessions bind each role to its own origin and key, deliver once and retire with the run', async (t) => {
  let room;
  const server = http.createServer((req, res) =>
    room.handle(req, res, new URL(req.url, room.origin), readBody),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  room = createPageSession(
    'http://p-12345678901234567890.localhost:' + port,
    'http://127.0.0.1:8642',
    () => [{ path: '/team', file: 'ui/team.tsx', label: 'Team' }],
  );
  t.after(async () => {
    room.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });
  const keys = Object.fromEntries(
    Object.entries(room.urls).map(([role, url]) => [role, new URL(url).hash.slice(1)]),
  );
  const clients = { dock: randomUUID(), window: randomUUID() };
  const rpc = (role, body, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/channel',
          headers: {
            host: room.host,
            origin: room.origin,
            'content-type': 'application/json',
            'x-tracecode-role': role,
            'x-tracecode-channel': keys[role],
            ...headers,
          },
        },
        (res) => {
          let text = '';
          res.on('data', (chunk) => (text += chunk));
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
        },
      );
      req.on('error', reject);
      req.end(JSON.stringify({ client: clients[role], ...body }));
    });
  assert.equal(
    (await rpc('window', { action: 'join' }, { origin: 'http://127.0.0.1:8642' })).status,
    403,
  );
  assert.equal(
    (await rpc('dock', { action: 'join' }, { 'x-tracecode-channel': keys.window })).status,
    403,
  );
  await rpc('dock', { action: 'join' });
  await rpc('window', { action: 'join' });
  const first = await rpc('dock', { action: 'read', after: 0 });
  assert.equal(first.body.messages.at(-1).role, 'window');
  const msg = { type: 'tracecode.session-action', action: 'pick' };
  const batch = { action: 'send', sequence: 1, messages: [msg] };
  assert.equal((await rpc('window', batch)).status, 200);
  assert.equal((await rpc('window', batch)).status, 200);
  assert.deepEqual((await rpc('dock', { action: 'read', after: first.body.after })).body.messages, [
    msg,
  ]);
  assert.equal(
    (
      await rpc('window', {
        action: 'send',
        sequence: 2,
        messages: [{ type: 'tracecode.session-config' }],
      })
    ).status,
    400,
  );
  assert.equal((await rpc('window', { action: 'send', sequence: 3, messages: [msg] })).status, 409);
  // Only Studio's dock may tell the window that a finished choice reached TraceCode.
  const handoff = { type: 'tracecode.session-handoff' };
  assert.equal((await rpc('window', { action: 'send', sequence: 2, messages: [handoff] })).status, 400);
  assert.equal((await rpc('dock', { action: 'send', sequence: 1, messages: [handoff] })).status, 200);
  assert.deepEqual((await rpc('window', { action: 'read', after: 0 })).body.messages.at(-1), handoff);
  assert.deepEqual((await rpc('window', { action: 'pages' })).body, [
    { path: '/team', label: 'Team', hasSource: true },
  ]);
  assert(room.allows(new URL(room.urls.window)));
  assert(!room.allows(new URL(room.urls.dock)));
  room.close();
  assert.equal((await rpc('window', { action: 'join' })).status, 403);
});
test('session transport bounds structured messages before serializing them', async () => {
  const { sessionMessageBytes } = await import('../lib/studio/session-protocol.js');
  assert.equal(
    sessionMessageBytes({ type: 'tracecode.session-action', action: 'pick' }),
    Buffer.byteLength(JSON.stringify({ type: 'tracecode.session-action', action: 'pick' })),
  );
  assert.equal(sessionMessageBytes({ label: 'x'.repeat(240000) }), null);
  assert.equal(sessionMessageBytes({ label: '界'.repeat(80000) }), null);
  const cyclic = {};
  cyclic.value = cyclic;
  assert.equal(sessionMessageBytes(cyclic), null);
  assert.equal(sessionMessageBytes(Array.from({ length: 14500 }, (_, i) => i)), null);
});
