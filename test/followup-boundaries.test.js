import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { ChatWorkspace } from '../lib/coding/chat-workspace.js';
import { openChatBridge } from '../lib/coding/chat-tools.js';
import { ConsentBook } from '../lib/coding/consent.js';
import { ProposalPrivacy } from '../lib/security/proposal-privacy.js';

test('expired and cancelled proposed follow-up edits leave the working file unmodified', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-followup-expiry-'));
  const file = 'schedule.txt',
    data = 'arrivals\n';
  await fs.writeFile(path.join(root, file), data);
  try {
    for (const disposition of ['expired', 'cancelled']) {
      const controller = new AbortController();
      let waiting;
      const wait = new Promise((r) => {
        waiting = r;
      });
      const gate = new ConsentBook(
        controller.signal,
        (change) => {
          if (change.phase === 'waiting') waiting();
        },
        { timeout: 35 },
      );
      const ws = new ChatWorkspace({
        project: { snapshot: { origin: root } },
        signal: controller.signal,
        gate,
        readOnly: true,
        allowEditProposals: true,
        confirmEdits: true,
      });
      try {
        const basis = await ws.invoke('read_file', { file });
        const op = await ws.invoke('edit_lines', {
          file,
          base: basis.hash,
          edits: [{ first: 1, last: 1, lines: ['arrivals and diversions'] }],
        });
        assert.equal(op.status, 'explanation_required');
        const result = ws.invoke('explain_action', {
          proposal: op.proposal,
          what: 'Change the timetable heading.',
          why: 'Name the two operating conditions.',
          effect: 'Update the heading in schedule.txt.',
        });
        await wait;
        if (disposition === 'cancelled') controller.abort();
        else await new Promise((r) => setTimeout(r, 75));
        assert.equal((await result).status, disposition);
        assert.equal(await fs.readFile(path.join(root, file), 'utf8'), data);
        assert.equal(gate.settle(op.proposal, true), false);
      } finally {
        controller.abort();
        await ws.close();
      }
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
test('tool failure explanations conceal private values already learned elsewhere in the request', async () => {
  const secret = 'synthetic-private-artifact-pine-298',
    privacy = new ProposalPrivacy();
  privacy.observe('Authorization: Bearer ' + secret, 'fixture');
  assert.notEqual(privacy.conceal(secret), secret);
  const ac = new AbortController();
  const bridge = await openChatBridge(
    {
      privacy,
      invoke: async () => {
        throw Error('Source unavailable while reading ' + secret);
      },
    },
    ac.signal,
  );
  try {
    const r = await fetch(bridge.url, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.key, 'content-type': 'application/json' },
      body: JSON.stringify({ tool: 'list_files', args: {} }),
    });
    assert.equal(r.status, 409);
    const body = await r.json();
    assert.match(body.error, /Source unavailable/);
    assert(!body.error.includes(secret));
  } finally {
    ac.abort();
    await bridge.close();
  }
});
