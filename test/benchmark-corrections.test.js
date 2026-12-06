import { ProjectVersions } from '../lib/coding/versions.js';
import { ChatHistory } from '../lib/coding/chat-history.js';
import { RequestHistory } from '../lib/coding/request-history.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { workspace } from './fixtures.js';
import { requestAccess } from '../lib/coding/request-language.js';
import { maskedText, introducedCredentials, wouldSaveMask } from '../lib/security/credentials.js';
import { TerminalPrivacy } from '../lib/security/terminal-text.js';
import { projectPrivacy } from '../lib/security/private-paths.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { ChatWorkspace, readAttachment } from '../lib/coding/chat-workspace.js';
import { ConsentBook } from '../lib/coding/consent.js';
import { WorkingSources } from '../lib/coding/working-sources.js';
import { connectedSources } from '../lib/coding/connected-sources.js';
import { digest, verifyAsset } from '../lib/coding/files.js';
import { manifest, readRange } from '../lib/coding/packet-mcp.js';
import { questionText } from '../lib/coding/answers.js';
import { inspectCode } from '../lib/security/code-review.js';
import { Sources } from '../lib/sources.js';

test('actions, protected neighbours, quoted instructions and examples retain their speaker and scope', () => {
  for (const edit of [
    'In Dispatch, on the Returns screen, change the Save button to “Save return”. Leave Save on Collections alone.',
    'When I use the keyboard, could you give that button a clearer outline? Keep the link’s current appearance.',
    'In pages/returns.html change the button. How can I check it?',
    'On the catalog page, please update the title. Do not touch the footer.',
  ])
    assert.deepEqual(requestAccess(edit), { readOnly: false, requestedEdit: true }, edit);
  for (const question of [
    'In Dispatch, on the Returns screen, how would I change Save?',
    'Please explain: “Give that button a clearer outline.”',
    'What would you suggest? For example, change the font?',
    'In my project, give me a plan for changing the color.',
    'How would you change it? Keep everything unchanged.',
    'Explain the implications before making any changes.',
  ])
    assert.deepEqual(requestAccess(question), { readOnly: true, requestedEdit: false }, question);
});

test('wire fields, repeated values and typed records retain safe text and exact source coordinates', () => {
  const a = 'spring-river-781',
    b = 'river-candle-932',
    c = 'mint-paper-435';
  const value =
    'prior ' +
    a +
    '\r\n🚲 response OK\rAuthorization: Bearer ' +
    a +
    '\u2028' +
    '{"Cookie":"sid=' +
    b +
    '; mode=standard"}\n/link?api_key=' +
    c +
    '&page=2\nlater ' +
    b +
    ' ' +
    c;
  const view = maskedText(value);
  assert.equal(view.length, value.length);
  const breaks = (s) => [...s.matchAll(/\r\n|[\r\n\u2028\u2029]/g)].map((m) => [m.index, m[0]]);
  assert.deepEqual(breaks(view), breaks(value));
  for (const needle of [a, b, c]) assert.ok(!view.includes(needle));
  assert.ok(view.includes('🚲 response OK'));
  assert.ok(view.includes('&page=2'));
  assert.ok(!maskedText('Authorization: Bea\x1b[31mrer ' + a + '\x1b[0m\nOK').includes(a));
  const table =
    'request,access_token,customer_email\r\n"order, 2","' +
    a +
    '","sam@unit.invalid"\r\nok,"part\npart",person@unit.invalid';
  const rendered = maskedText(table);
  assert.ok(rendered.includes('"order, 2"'));
  assert.ok(!/@unit\.invalid|spring-river|part/.test(rendered));
  assert.equal(rendered.length, table.length);
  assert.ok(
    !maskedText('"City, region",email\n"town, BC",local@unit.invalid').includes('local@unit.invalid'),
  );
  assert.ok(!maskedText('request,access_token\nok,"unterminated').includes('unterminated'));
  for (const safe of [
    'Authorization: Bearer $TOKEN',
    'const options = {authorization: req.headers.authorization};',
  ])
    assert.equal(maskedText(safe), safe);
  assert.equal(wouldSaveMask(value, view), true);
});

test('private declarations conceal arbitrary values and copies while retaining public neighbours', () => {
  const val = 'velvet-17c',
    plain = 'const catalog = "' + val + '";';
  assert.equal(maskedText(plain), plain);
  const annotated =
    'public A\ncopy ' +
    val +
    '\n// @tracecode-private\n\n' +
    plain +
    '\npublic B\n# @tracecode-private-begin\nwarehouse memo\n# @tracecode-private-end\npublic C';
  const view = maskedText(annotated);
  assert.ok(!view.includes(val));
  assert.ok(!view.includes('warehouse memo'));
  assert.ok(['public A', 'public B', 'public C'].every((x) => view.includes(x)));
  assert.equal(introducedCredentials(plain, '// @tracecode-private\n' + plain).length, 0);
  assert.ok(
    introducedCredentials(plain, plain + '\n// @tracecode-private\n' + plain).some(
      (r) => r.rule === 'declared-private',
    ),
  );
  assert.ok(
    introducedCredentials('', '// @tracecode-private\n' + plain).some(
      (r) => r.rule === 'declared-private',
    ),
  );
  assert.ok(new TerminalPrivacy().artifactIssue(Buffer.from(annotated), 'notes.txt'));
  assert.ok(
    !questionText({ notes: [], content: 'safe' }, 'Explain', {
      task: 'previous',
      provider: 'codex',
      text: 'Authorization: Bearer ' + val,
    }).includes(val),
  );
});

test('business identity clues require a decision and declared private values require a revision', async (t) => {
  const ws = workspace(t),
    signal = new AbortController();
  ws.write('note.txt', 'Public\n');
  const snapshot = await snapshotProject(ws.root),
    gate = new ConsentBook(signal.signal, () => {});
  const desk = new ChatWorkspace({ project: { snapshot }, signal: signal.signal, gate });
  try {
    for (const [file, value] of [
      ['pricing.ts', 'summit-restricted-valuation-5432'],
      ['trades.ts', 'coast-private-tender-183'],
    ]) {
      const proposal = await desk.invoke('write_file', {
        file,
        expectedHash: 'new',
        text: 'const record = "' + value + '";',
      });
      assert.equal(proposal.status, 'explanation_required');
      assert.equal(existsSync(path.join(ws.root, file)), false);
      assert.ok(!JSON.stringify(proposal).includes(value));
      assert.ok(!maskedText('ref="' + value + '"').includes(value));
    }
    for (const value of [
      'internal-error-500',
      'public-quote-273',
      'internal-bid-template-25',
      'note-318',
      'private-bid-card',
    ])
      assert.equal(maskedText('name="' + value + '"'), 'name="' + value + '"');
    const held = await desk.invoke('write_file', {
      file: 'memo.ts',
      expectedHash: 'new',
      text: '// @tracecode-private\nconst target="ordinary-word";',
    });
    assert.equal(held.status, 'revise_edit');
    assert.equal(existsSync(path.join(ws.root, 'memo.ts')), false);
  } finally {
    await desk.close();
    await snapshot.close();
  }
});

test('live policy invalidates previously prepared reads, media, working search and snapshots', async (t) => {
  const ws = workspace(t),
    store = workspace(t),
    signal = new AbortController(),
    file = 'records/detail.txt',
    revision = 'a0'.repeat(8);
  const raw = 'public incident E-47\nAuthorization: Bearer orchard-paper-731\nrepeat orchard-paper-731';
  ws.write(file, raw);
  ws.write('art/photo.png', Buffer.from([137, 80, 78, 71, 0, 17]));
  ws.write('README.md', 'public incident E-47');
  const snapshot = await snapshotProject(ws.root, { stable: true, retainValidation: true }),
    catalog = new WorkingSources(snapshot);
  const desk = new ChatWorkspace({
    project: { snapshot },
    signal: signal.signal,
    gate: new ConsentBook(signal.signal, () => {}),
  });
  try {
    const original = snapshot.files.get(file),
      asset = { file: 'art/photo.png', hash: snapshot.files.get('art/photo.png').hash, bytes: 6 };
    assert.ok(catalog.refresh({}).files.has(file));
    verifyAsset(ws.root, asset);
    const { root } = store,
      ledger = [{ file, first: 1, last: 3, hash: original.hash }];
    store.write(
      revision + '.json',
      JSON.stringify({
        root: ws.root,
        packet: { ledger, fileAssets: [asset] },
        selectedVisuals: [{ file: asset.file }],
      }),
    );
    assert.ok(!readRange(root, { revision, file, first: 3, last: 3 }).includes('orchard-paper'));
    assert.ok(
      !JSON.stringify(await desk.invoke('read_file', { file, first: 3, last: 3 })).includes(
        'orchard-paper',
      ),
    );
    const search = await desk.invoke('search_project', { text: 'E-47', path: file });
    assert.ok(JSON.stringify(search).includes('E-47'));
    assert.ok(!JSON.stringify(search).includes('orchard-paper'));
    assert.throws(() => readAttachment(ws.root, file), /private|credential/i);
    ws.write('.tracecodeignore', 'records/\nart/photo.png\n');
    assert.equal(await snapshot.isCurrent(), false);
    assert.equal(projectPrivacy(ws.root).hides(file), true);
    assert.throws(() => manifest(root, revision), /private/i);
    assert.throws(() => verifyAsset(ws.root, asset), /private/i);
    await assert.rejects(desk.invoke('read_file', { file }), /private/i);
    await assert.rejects(
      desk.invoke('write_file', { file: 'records/new.txt', expectedHash: 'new', text: 'new' }),
      /private/i,
    );
    assert.ok(!catalog.refresh({ drafting: true, extra: [] }).files.has(file));
    assert.ok(!JSON.stringify(await desk.invoke('search_project', { text: 'E-47' })).includes(file));
    const fresh = await snapshotProject(ws.root);
    try {
      assert.deepEqual([...fresh.files.keys()], ['README.md']);
    } finally {
      await fresh.close();
    }
    assert.equal(readFileSync(path.join(ws.root, file), 'utf8'), raw);
    ws.write('.tracecodeignore', '../outside\n');
    assert.throws(() => projectPrivacy(ws.root));
    ws.write('.tracecodeignore', '# released\n');
    assert.equal(projectPrivacy(ws.root).hides(file), false);
    ws.write(asset.file, Buffer.from([137, 80, 78, 71, 0, 99]));
    assert.throws(() => verifyAsset(ws.root, asset), /changed/i);
  } finally {
    await desk.close();
    await snapshot.close();
  }
});

test('archived source excerpts verify original bytes and redact before clipping', (t) => {
  const ws = workspace(t),
    file = 'src/detail.js',
    value = 'sample-moss-389';
  const raw = '// Authorization: Bearer ' + value + '\nexport const note="' + value + '"; // E-782\n';
  ws.write(file, raw);
  const sources = new Sources(ws.root),
    ref = { file, line: 2, verification: 'runtime-hash', captureHash: digest(Buffer.from(raw)) };
  const excerpt = sources.excerpt(ref, 0);
  assert.equal(excerpt.state, 'runtime-hash');
  assert.ok(excerpt.lines[0].includes('E-782'));
  assert.ok(!excerpt.lines[0].includes(value));
  ws.write('.tracecodeignore', file + '\n');
  assert.equal(sources.excerpt(ref, 0).state, 'unavailable');
});

test('companions require a verified browser listener or named code contract and respect direct scope', async (t) => {
  const ws = workspace(t);
  ws.write(
    'web/page.html',
    '<base href="/assets/">\n<button id="save">Save</button>\n<script src="ui.js"></script><script src="unrelated.js"></script>',
  );
  ws.write(
    'assets/ui.js',
    "const target=document.getElementById('save');\ntarget.addEventListener('click',commit);",
  );
  ws.write(
    'assets/unrelated.js',
    "// document.querySelector('#save').addEventListener('click', fake);\nconsole.log('save');",
  );
  ws.write('app/pay.py', 'def calculateCharge(order):\n    return order.total\n');
  ws.write('README.md', 'calculateCharge accepts an order with a pre-tax total.\n');
  const snap = await snapshotProject(ws.root);
  try {
    const seed = { file: 'web/page.html', anchor: 2, column: 2 };
    const base = { task: 'Preserve behavior.', blocked: new Set(), wholeFiles: new Set() };
    const find = (seeds, opt) =>
      connectedSources(snap, seeds, { ...base, ...opt }).map((x) => [x.file, x.anchor]);
    assert.deepEqual(find([seed]), [['assets/ui.js', 2]]);
    assert.deepEqual(find([seed], { scope: 'direct' }), []);
    assert.deepEqual(find([seed], { blocked: new Set(['assets/ui.js']) }), []);
    assert.deepEqual(find([seed], { task: 'Only use the selected file. Preserve behavior.' }), []);
    assert.deepEqual(find([seed], { task: 'Change the title.' }), []);
    assert.deepEqual(
      find([{ file: 'app/pay.py', anchor: 1 }], { wholeFiles: new Set(['app/pay.py']) }),
      [['README.md', 1]],
    );
    assert.deepEqual(find([{ ...seed, anchor: 1 }]), []);
  } finally {
    await snap.close();
  }
});

test('verified diagnostic sinks expose credentials and contacts, safe identifiers and asset hashes remain clear', async () => {
  for (const [file, code, rule] of [
    [
      'accounts.py',
      'import hashlib\ndef encode(password):\n    return hashlib.md5(password.encode()).hexdigest()',
      'password-digest',
    ],
    [
      'session.py',
      'import sys\ndef announce(session_token):\n    sys.stderr.write(session_token)',
      'credential-log',
    ],
    [
      'orders.ts',
      'function audit(customer) { const address=customer.email; console.warn({address}); }',
      'personal-data-log',
    ],
    ['orders.ts', 'function audit(customer) { console.warn(customer.orderId); }', null],
    ['icons.py', 'import hashlib\ndef encode(data):\n    return hashlib.md5(data).hexdigest()', null],
  ]) {
    const { findings } = await inspectCode(file, code);
    assert.deepEqual(
      findings.filter((f) => f.confidence === 'confirmed').map((f) => f.rule),
      rule ? [rule] : [],
      code,
    );
  }
});

test('an earlier search continuation and conversation cannot resurface newly private information', async (t) => {
  const files = workspace(t),
    state = workspace(t),
    file = 'later/batch.txt';
  files.write(file, Array.from({ length: 145 }, (_, i) => 'manifest row ' + i).join('\n'));
  const snapshot = await snapshotProject(files.root),
    p = { id: 'privacy-turn', snapshot },
    signal = new AbortController(),
    desk = new ChatWorkspace({
      project: p,
      signal: signal.signal,
      gate: new ConsentBook(signal.signal, () => {}),
    }),
    archive = new RequestHistory(state.root),
    history = new ChatHistory(archive);
  try {
    const page = await desk.invoke('search_project', { text: 'manifest' });
    assert.ok(page.nextOffset);
    const row = {
      id: 'local-turn',
      provider: 'codex',
      task: 'Inspect the manifest',
      at: Date.now(),
      phase: 'working',
      blocks: [{ kind: 'text', text: 'Receipt marigold.' }],
    };
    history.begin(p, row);
    row.phase = 'complete';
    history.save(p, row);
    assert.match(history.context(p, 'codex'), /Receipt marigold/);
    files.write('.tracecodeignore', 'later/\n');
    await assert.rejects(
      desk.invoke('search_project', { text: 'manifest', offset: page.nextOffset }),
      /privacy|fresh search/i,
    );
    assert.ok(!history.context(p, 'codex').includes('marigold'));
  } finally {
    await desk.close();
    archive.close();
    await snapshot.close();
  }
});
test('restoring a historical version leaves currently private working files intact', async (t) => {
  const files = workspace(t),
    state = workspace(t);
  files.write('visible.txt', 'original');
  files.write('accounts/details.txt', 'initial contents');
  const snapshot = await snapshotProject(files.root),
    versions = new ProjectVersions({ snapshot }, state.root, 'http://127.0.0.1');
  try {
    const original = (await versions.list(false)).versions[0].id;
    await versions.work('begin', { id: 'change', task: 'Update visible text', provider: 'codex' });
    files.write('visible.txt', 'changed');
    files.write('accounts/details.txt', 'private current contents');
    await versions.work('finish', { id: 'change', phase: 'reported' });
    files.write('.tracecodeignore', 'accounts/\n');
    const plan = await versions.work('restorePlan', { version: original });
    const restore = await versions.work('restoreApply', { token: plan.token });
    const active = await versions.work('workingVersions', { force: true });
    assert.ok(active.includes(original) && active.includes(restore.version));
    assert.equal(readFileSync(path.join(files.root, 'visible.txt'), 'utf8'), 'original');
    assert.equal(
      readFileSync(path.join(files.root, 'accounts/details.txt'), 'utf8'),
      'private current contents',
    );
  } finally {
    await versions.close();
    await snapshot.close();
  }
});
