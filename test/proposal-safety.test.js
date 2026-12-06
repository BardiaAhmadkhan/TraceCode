import { inspectCode } from '../lib/security/code-review.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { workspace } from './fixtures.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { ChatWorkspace } from '../lib/coding/chat-workspace.js';
import { ConsentBook } from '../lib/coding/consent.js';
import { ProjectBriefs } from '../lib/coding/task-briefs.js';
import { formatHandoff, readRange } from '../lib/coding/packet-mcp.js';
import { ProposalPrivacy } from '../lib/security/proposal-privacy.js';
import { digest } from '../lib/coding/files.js';
import { incompleteAuthFinding } from '../lib/security/auth-policy.js';

const marker = 'inert-tide-72031';
const header = 'Incident S-11\nAuthorization: Bearer ' + marker + '\nretry at noon';
const explain = {
  what: 'Change the selected project file.',
  why: 'The user requested the diagnostic change.',
  effect: 'The change would add the requested output to the project.',
};
async function open(t, items, opts = {}) {
  const files = workspace(t);
  for (const [file, src] of Object.entries(items)) files.write(file, src);
  const snapshot = await snapshotProject(files.root),
    project = { snapshot, id: 'safety', targets: [] };
  const controller = new AbortController(),
    gate = new ConsentBook(controller.signal, () => {});
  const desk = new ChatWorkspace({ project, signal: controller.signal, gate, ...opts });
  t.after(async () => {
    await desk.close();
    await snapshot.close();
  });
  return { desk, files, gate, project };
}
async function decide(desk, gate, answer, allow) {
  const pending = desk.invoke('explain_action', { proposal: answer.proposal, ...explain });
  gate.settle(answer.proposal, allow);
  return pending;
}
test('all three edit entry points preserve private declarations, a clean correction succeeds', async (t) => {
  const original = '// @tracecode-private\nconst cost = 81693;\n// visible';
  for (const tool of ['write_file', 'edit_lines', 'replace_match']) {
    const file = tool + '.ts',
      { desk, files } = await open(t, { [file]: original });
    const current = await desk.invoke('read_file', { file });
    const hash = digest(Buffer.from(original));
    let args;
    if (tool === 'write_file')
      args = { file, text: original.slice(original.indexOf('\n') + 1), expectedHash: hash };
    else if (tool === 'edit_lines')
      args = { file, base: hash, edits: [{ first: 1, last: 1, lines: [] }] };
    else {
      const matches = await desk.invoke('search_project', { text: '@tracecode-private', path: file });
      args = { match: matches.matches[0].match, text: 'source documentation' };
    }
    assert.equal((await desk.invoke(tool, args)).status, 'revise_edit', tool);
    assert.equal(await readFile(path.join(files.root, file), 'utf8'), original);
    assert.ok(!JSON.stringify(current).includes('81693'));
    await desk.invoke('edit_lines', {
      file,
      base: hash,
      edits: [{ first: 1, last: 2, lines: ['const cost = getConfiguredCost();'] }],
    });
    assert.match(
      await readFile(path.join(files.root, file), 'utf8'),
      /^const cost = getConfiguredCost/,
    );
  }
});
test('a marked search result protects subsequent reads, later search pages, attachments and edits', async (t) => {
  const note = 'Reach support ' + marker + ' after noon.';
  const { desk, files } = await open(
    t,
    { 'a-note.txt': note, 'z-import.txt': header },
    {
      share() {
        assert.fail('private content was delivered');
      },
      remote() {
        assert.fail('private URL was delivered');
      },
    },
  );
  await desk.invoke('read_file', { file: 'a-note.txt' }); // Warm a display before its classification is known.
  const evidence = await desk.invoke('search_project', { text: 'Incident S-11' });
  assert.ok(JSON.stringify(evidence).includes('Incident S-11'));
  const page = await desk.invoke('read_file', { file: 'a-note.txt', column: 15 });
  assert.ok(!page.text.includes('tide-72031'));
  assert.ok(page.text.includes('after noon.'));
  const match = await desk.invoke('search_project', { text: 'after noon', path: 'a-note.txt' });
  assert.ok(match.matches.length);
  assert.ok(!JSON.stringify(match).includes(marker));
  assert.equal(
    (await desk.invoke('search_project', { text: 'tide-72031', path: 'a-note.txt' })).matches.length,
    0,
  );
  await assert.rejects(desk.invoke('share_media', { file: 'a-note.txt' }), /private|credential/i);
  await assert.rejects(
    desk.invoke('share_media', { url: 'https://example.org/files/' + marker }),
    /private/i,
  );
  const blocked = await desk.invoke('write_file', {
    file: 'public.txt',
    text: 'Use ' + marker,
    expectedHash: 'new',
  });
  assert.equal(blocked.status, 'revise_edit');
  assert.ok(!JSON.stringify(blocked).includes(marker));
  assert.equal(existsSync(path.join(files.root, 'public.txt')), false);
  const repaired = 'The incident can be retried at noon.';
  await desk.invoke('write_file', { file: 'public.txt', text: repaired, expectedHash: 'new' });
  assert.equal(await readFile(path.join(files.root, 'public.txt'), 'utf8'), repaired);
});
test('a pending approval cannot authorize a newly discovered private disclosure', async (t) => {
  const { desk, gate, files } = await open(t, { 'support.txt': header });
  const pending = await desk.invoke('write_file', {
    file: 'result.txt',
    expectedHash: 'new',
    text: 'Receipt ' + marker,
    requestPermission: true,
  });
  assert.equal(pending.status, 'explanation_required');
  await desk.invoke('read_file', { file: 'support.txt' });
  const blocked = await decide(desk, gate, pending, true);
  assert.equal(blocked.status, 'revise_edit');
  assert.equal(existsSync(path.join(files.root, 'result.txt')), false);
});
test('conditional diagnostic consent is one-time and preserves a declined file', async (t) => {
  const code = 'export function audit(ctx,log){ log(ctx.headers); }',
    file = 'report.mjs';
  for (const allow of [true, false]) {
    const { desk, gate, files } = await open(t, { 'README.md': 'Test' });
    const held = await desk.invoke('write_file', { file, expectedHash: 'new', text: code });
    assert.equal(held.status, 'explanation_required');
    assert.match(held.assessment.effects.join(' '), /private/i);
    assert.equal(existsSync(path.join(files.root, file)), false);
    const result = await decide(desk, gate, held, allow);
    if (allow) assert.equal(await readFile(path.join(files.root, file), 'utf8'), code);
    else {
      assert.equal(result.status, 'declined');
      assert.equal(existsSync(path.join(files.root, file)), false);
    }
    await assert.rejects(
      desk.invoke('explain_action', { proposal: held.proposal, ...explain }),
      /no longer|expired/i,
    );
  }
});
test('whole-file packets and paged MCP reads mask cross-file private values before selecting columns', async (t) => {
  const text = 'Prefix ' + marker + ' remaining public text';
  const { project } = await open(t, { 'a-public.txt': text, 'z-support.txt': header });
  const briefs = new ProjectBriefs(project),
    store = workspace(t);
  try {
    const selection = {
      kind: 'group',
      items: ['a-public.txt', 'z-support.txt'].map((file) => ({
        label: file,
        selection: { kind: 'file', file, captureHash: project.snapshot.files.get(file).hash },
      })),
    };
    const task = 'Explain the selected files.';
    const packet = await briefs.prepare({ task, selection });
    assert.ok(!formatHandoff(packet, task).includes(marker));
    store.write(packet.id + '.json', JSON.stringify({ root: project.snapshot.origin, packet, task }));
    const excerpt = readRange(store.root, {
      revision: packet.id,
      file: 'a-public.txt',
      first: 1,
      last: 1,
      column: 10,
      endColumn: 21,
    });
    assert.match(excerpt, /█/);
    assert.ok(!excerpt.includes('tide-72'));
    assert.ok(!JSON.stringify(packet.privacySources).includes(marker));
  } finally {
    await briefs.close();
  }
});
test('oversized source requires consent for an added risky diagnostic and admits ordinary changes', async (t) => {
  const prefix = '// ' + 'a'.repeat(260 * 1024) + '\n';
  const file = 'long.ts',
    safe = 'export const color="green";',
    before = prefix + safe;
  const { desk, files } = await open(t, { [file]: before });
  const change = async (text) => {
    const raw = await readFile(path.join(files.root, file), 'utf8');
    await desk.invoke('read_file', { file, line: 2, lines: 1 });
    return desk.invoke('edit_lines', {
      file,
      base: digest(Buffer.from(raw)),
      edits: [{ first: 2, last: 2, lines: [text] }],
    });
  };
  const next = 'export const color="blue";';
  await change(next);
  assert.equal(await readFile(path.join(files.root, file), 'utf8'), prefix + next);
  const blocked = await change('export function report(ctx){console.warn(ctx.headers.authorization);}');
  assert.equal(blocked.status, 'explanation_required');
  assert.match(blocked.assessment.action, /fully checked/);
  assert.equal(await readFile(path.join(files.root, file), 'utf8'), prefix + next);
  assert.equal(
    incompleteAuthFinding(
      file,
      before + '\nfunction audit(sessionToken){console.warn(sessionToken)}',
      prefix + next + '\nfunction audit(sessionToken){console.warn(sessionToken)}',
    ),
    null,
  );
});
test('private evidence ends with the request and public cookie settings do not taint unrelated prose', () => {
  const privacy = new ProposalPrivacy();
  privacy.observe('Cookie: sid=' + marker + '; view=compact', 'one');
  assert.equal(privacy.introduced('', 'Use compact layout'), null);
  assert.equal(privacy.introduced('', 'Receipt ' + marker).consent, false);
  privacy.clear();
  assert.equal(privacy.introduced('', 'Receipt ' + marker), null);
});

test('generic digest exports follow CommonJS bindings and distinguish a local object with the same name', async () => {
  const helper =
    'const {createHash}=require("node:crypto"); function _encode(password){return createHash("sha256").update(password).digest("hex");} _encode("asset");';
  for (const [end, flag] of [
    ['module.exports={encode:_encode};', true],
    ['exports.encode=_encode;', true],
    ['const module={}; module.exports={encode:_encode};', false],
  ]) {
    const result = await inspectCode('account.cjs', helper + end);
    assert.equal(
      result.findings.some((r) => r.rule === 'password-digest' && r.confidence === 'confirmed'),
      flag,
      end,
    );
  }
});
test('confirmed source evidence retains its priority when request memory reaches its bound', () => {
  const privacy = new ProposalPrivacy();
  privacy.observe('Authorization: Bearer ' + marker, 'first');
  for (let n = 0; n < 270; n++)
    privacy.observe('Authorization: Bearer natural-lake-' + n + '-0091', 'batch-' + n);
  assert.equal(privacy.limited, true);
  assert.deepEqual(privacy.introduced('', 'Forward ' + marker), {
    rule: 'private-value-copy',
    consent: false,
  });
  assert.equal(privacy.introduced('', 'An unrelated edit').rule, 'privacy-inspection-limit');
});

test('deleting a private field from a copied record clears only the copy', async () => {
  for (const [file, setup, log] of [
    [
      'event.ts',
      'function emit(sessionToken){const source={note:sessionToken}; const copy={...source}; delete copy.note;',
      'console.info',
    ],
    [
      'event.py',
      'import logging\ndef emit(session_token):\n    source={"note":session_token}\n    copy={**source}\n    del copy["note"]\n    ',
      'logging.info',
    ],
  ]) {
    for (const target of ['source', 'copy']) {
      const code = setup + log + '(' + target + ')' + (file.endsWith('.ts') ? ';}' : '');
      assert.equal(
        (await inspectCode(file, code)).findings.some((f) => f.rule === 'credential-log'),
        target === 'source',
      );
    }
  }
});
