import { execFileSync } from 'node:child_process';
import { copyFile } from 'node:fs/promises';
import { TrackedConfig, trackedConfig } from '../lib/security/tracked-config.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, mkdir, writeFile, readFile, rename, rm, link } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import {
  credentialSpans,
  maskedText,
  maskUnit,
  introducedCredentials,
} from '../lib/security/credentials.js';
import { basicFindings } from '../lib/security/rules.js';
import { inventory, manifestSignals, securityBrief } from '../lib/security/profile.js';
import { inspectCode, newCodeFindings } from '../lib/security/code-review.js';
import { SourceMonitor } from '../lib/security/source-monitor.js';
import { ProjectSecurity } from '../lib/security/project-security.js';
import { ChatWorkspace } from '../lib/coding/chat-workspace.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { buildSelection } from '../lib/coding/selection.js';
import { formatHandoff, readRange } from '../lib/coding/packet-mcp.js';
import { digest } from '../lib/coding/files.js';

// Inert generated strings, never sourced from a credential store.
const token = ['gh', 'p_', 'Ab17'.repeat(9)].join('');
const generic = 'zT5'.repeat(3) + 'Ak9nQ384gL2dW7vY';
const privateDoc = [
  '-----BEGIN ' + 'PRIVATE KEY-----',
  'synthetic body for this test only',
  '-----END ' + 'PRIVATE KEY-----',
].join('\r\n');
async function project(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-local-checks-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const put = async (file, text) => {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  };
  return { root, put };
}
async function eventually(fn, ms = 8000) {
  const end = Date.now() + ms;
  let v;
  while (Date.now() < end) {
    if ((v = fn())) return v;
    await wait(30);
  }
  assert.fail('Local security state did not converge');
}

test('credential rules preserve coordinates, distinguish public settings and compare occurrences', () => {
  const src =
    '🌙\r\nconst a="' +
    token +
    '";\napi_key: "' +
    generic +
    '"\n' +
    privateDoc +
    '\npostgres://member:demonstration42@db/notes';
  const spans = credentialSpans(src),
    masked = maskedText(src),
    rows = basicFindings('app.ts', src);
  assert.equal(spans.length, 4);
  assert.deepEqual(
    rows.map((r) => r.line),
    [2, 3, 4, 7],
  );
  assert.equal(masked.length, src.length);
  assert.deepEqual(
    masked.split(/[\r\n]/).map((x) => x.length),
    src.split(/[\r\n]/).map((x) => x.length),
  );
  for (const v of [token, generic, 'synthetic body', 'demonstration42']) {
    assert.ok(!masked.includes(v));
    assert.ok(!JSON.stringify(rows).includes(v));
  }
  assert.deepEqual(introducedCredentials(src, '# Heading\n' + src), []);
  assert.equal(introducedCredentials(src, src + '\n' + token)[0].rule, 'service-key');
  assert.ok(credentialSpans('API_KEY=' + generic)[0].strong);
  assert.deepEqual(credentialSpans('API_KEY="' + 'pk_live_' + 'Ab123'.repeat(6) + '"'), []);
  assert.deepEqual(credentialSpans('API_KEY="' + 'sb_publishable_' + 'Ab123'.repeat(6) + '"'), []);
  assert.equal(
    credentialSpans('apiKey="' + 'AI' + 'za' + 'Abc23'.repeat(7) + '"')[0].rule,
    'key-restrictions',
  );
  for (const s of [
    'PUBLIC_KEY = "config-browser-identifier"',
    'const n=process.env.API_KEY;',
    'password: "replace-me"',
    'HASH = "' + digest('text') + '"',
  ])
    assert.deepEqual(credentialSpans(s), []);
});

test('scoped profile distinguishes a stylesheet, an API with storage and a native parser', () => {
  const caps = inventory([
    'ui/package.json',
    'ui/view.tsx',
    'ui/view.css',
    'service/package.json',
    'service/api/read.ts',
    'native/Cargo.toml',
    'native/parser.rs',
  ]);
  for (const flag of manifestSignals(
    'service/package.json',
    JSON.stringify({ dependencies: { pg: '1', passport: '2' } }),
  ))
    caps.get('service').add(flag);
  const brief = (f, task) => securityBrief(caps, { selection: { file: f } }, task);
  const css = brief('ui/view.css', 'Change the button color');
  assert.ok(css.length < 150);
  assert.equal(brief('ui/view.css', 'Change the login button color'), css);
  assert.match(brief('ui/view.css', 'Change the button color and require authentication'), /session/i);
  assert.doesNotMatch(css, /database|session/i);
  assert.match(brief('service/api/read.ts', 'Update this database query'), /parameter/i);
  assert.match(brief('native/parser.rs', 'Change parser bounds'), /lengths/);
  assert.doesNotMatch(brief('ui/view.tsx', 'Update this label'), /database/i);
  assert.deepEqual(
    manifestSignals(
      'pyproject.toml',
      '[project]\ndescription="express"\ndependencies=["SQLAlchemy>=2"]',
    ),
    ['database'],
  );
  assert.deepEqual(
    manifestSignals('Cargo.toml', '[dependencies]\nstore={package="sqlx",version="1"}'),
    ['database'],
  );
  assert.deepEqual(
    manifestSignals(
      'pom.xml',
      '<project><dependency><artifactId>postgresql</artifactId></dependency></project>',
    ),
    ['database'],
  );
  assert.deepEqual(
    manifestSignals(
      'package.json',
      '{"scripts":{"start":"pretend pg passport"},"description":"express"}',
    ),
    [],
  );
});

test('syntax-aware checks follow local input and binding and separate parameterized calls from query construction', async () => {
  const js = [
    'function display(req, node, db){',
    'const label = req.query.label;',
    'const copy = label;',
    'node.innerHTML = copy;',
    'db.query("SELECT title FROM notes WHERE id = ?", [copy]);',
    'db.query("SELECT title FROM notes WHERE id = " + copy);',
    'node.textContent=copy;',
    'const opts = {rejectUnauthorized: false};',
    '}',
  ].join('\n');
  const out = await inspectCode('page.ts', js);
  assert.deepEqual(
    out.findings.map((r) => [r.rule, r.line, r.sourceLine]),
    [
      ['html-input', 4, 2],
      ['sql-input', 6, 2],
      ['tls-verification', 8, undefined],
    ],
  );
  assert.deepEqual(await newCodeFindings('page.ts', js, '// unrelated heading\n' + js), []);
  const safe = 'function f(req,n){let x=req.body.label; x="fixed";n.innerHTML=x;}';
  assert.deepEqual((await inspectCode('view.js', safe)).findings, []);
  assert.deepEqual(
    (
      await inspectCode(
        'view.js',
        '// req.query goes to node.innerHTML\nconst note="rejectUnauthorized:false";',
      )
    ).findings,
    [],
  );
  const py = [
    'def show(request, db):',
    '    title = request.args.get("title")',
    '    statement = f"SELECT title FROM notes WHERE title = {title}"',
    '    db.execute(statement)',
    '    db.execute("SELECT title FROM notes WHERE title = ?", (title,))',
    '    return httpx.get(url, verify=False)',
  ].join('\n');
  assert.deepEqual(
    (await inspectCode('handler.py', py)).findings.map((r) => [r.rule, r.line, r.sourceLine]),
    [
      ['sql-input', 4, 2],
      ['tls-verification', 6, undefined],
    ],
  );
});

test('all managed write methods hold a new credential and let the assistant complete a safe edit', async (t) => {
  const { root, put } = await project(t);
  await put('notes.ts', 'const label = "before";\n');
  const controller = new AbortController(),
    desk = new ChatWorkspace({ project: { snapshot: { origin: root } }, signal: controller.signal });
  t.after(async () => {
    controller.abort();
    await desk.close();
  });
  const receipts = [];
  desk.recordEdit = (e) => receipts.push(e);
  const old = await desk.invoke('read_file', { file: 'notes.ts' });
  const hit = (await desk.invoke('search_project', { text: 'before' })).matches[0];
  const edits = [
    ['write_file', { file: 'new.ts', expectedHash: 'new', text: 'const value="' + token + '";' }],
    [
      'edit_lines',
      {
        file: 'notes.ts',
        base: old.hash,
        edits: [{ first: 1, last: 1, lines: ['const value="' + token + '";'] }],
      },
    ],
    ['replace_match', { match: hit.match, text: token }],
  ];
  for (const [tool, args] of edits) {
    const answer = await desk.invoke(tool, args);
    assert.equal(answer.status, 'revise_edit');
    assert.equal(answer.saved, false);
    assert.ok(!JSON.stringify(answer).includes(token));
  }
  assert.ok(desk.heldFiles.has('notes.ts'));
  assert.ok(desk.heldFiles.has('new.ts'));
  assert.equal(receipts.length, 0);
  await assert.rejects(readFile(path.join(root, 'new.ts')), { code: 'ENOENT' });
  assert.equal((await desk.invoke('replace_match', { match: hit.match, text: 'after' })).saved, true);
  assert.equal(desk.heldFiles.has('notes.ts'), false);
  assert.equal(receipts.length, 1);
  assert.match(await readFile(path.join(root, 'notes.ts'), 'utf8'), /after/);
});

test('credentials stay concealed across partial reads, initial evidence, searching and legacy MCP ranges', async (t) => {
  const { root, put } = await project(t);
  const file = 'settings.ts',
    value = 'const secret = "' + generic + '";\nconst visible = "day";\n' + privateDoc + '\n';
  await put(file, value);
  const snap = await snapshotProject(root);
  const projectRow = { id: 'example', snapshot: snap };
  const ctl = new AbortController(),
    desk = new ChatWorkspace({ project: projectRow, signal: ctl.signal });
  t.after(async () => {
    ctl.abort();
    await desk.close();
    await snap.close();
  });
  const column = value.indexOf(generic) + 5;
  const read = await desk.invoke('read_file', { file, line: 1, column, lines: 1 });
  assert.ok(read.text.startsWith(maskUnit));
  assert.ok(!read.text.includes(generic.slice(4, 10)));
  const partialKey = await desk.invoke('read_file', { file, line: 4, lines: 1 });
  assert.ok(!partialKey.text.includes('synthetic body'));
  assert.equal((await desk.invoke('search_project', { text: generic.slice(5, 12) })).matches.length, 0);
  const packet = buildSelection(projectRow, { kind: 'source', file, line: 4 });
  for (const s of [packet.content, formatHandoff(packet, 'Explain this setting')])
    for (const v of [generic, 'synthetic body']) assert.ok(!s.includes(v));
  const loc = await mkdtemp(path.join(os.tmpdir(), 'tracecode-mcp-evidence-'));
  t.after(() => rm(loc, { recursive: true, force: true }));
  const revision = 'a'.repeat(16);
  await writeFile(path.join(loc, revision + '.json'), JSON.stringify({ root, packet }));
  assert.ok(!readRange(loc, { revision, file, first: 4, last: 4 }).includes('synthetic body'));
  const h = await desk.invoke('read_file', { file, line: 2, lines: 1 });
  await desk.invoke('edit_lines', {
    file,
    base: h.hash,
    edits: [{ first: 2, last: 2, lines: ['const visible = "night";'] }],
  });
  assert.ok((await readFile(path.join(root, file), 'utf8')).includes(generic));
});

test('watcher tracks atomic replacement, new directories, removal and manifest changes without a model', async (t) => {
  const { root, put } = await project(t);
  await put('client/app.js', 'export const hello=1;');
  await put('client/package.json', '{"dependencies":{"react":"1"}}');
  const snap = await snapshotProject(root),
    scanner = new ProjectSecurity({ snapshot: snap });
  t.after(async () => {
    await scanner.close();
    await snap.close();
  });
  await eventually(() => scanner.report.phase === 'watching');
  await put('client/temp.txt', token);
  await rename(path.join(root, 'client/temp.txt'), path.join(root, 'client/key.txt'));
  await eventually(() => scanner.report.items.some((x) => x.file === 'client/key.txt'));
  assert.ok(!JSON.stringify(scanner.report).includes(token));
  await put('lib/sub/key.php', '<?php /* ' + token + ' */');
  await eventually(() => scanner.report.total === 2);
  await rm(path.join(root, 'client/key.txt'));
  await put('client/package.json', '{"dependencies":{"pg":"1"}}');
  await eventually(() => scanner.scopes.get('client')?.has('database'));
  await eventually(() => scanner.report.total === 1);
  await rm(path.join(root, 'lib'), { recursive: true });
  await eventually(() => scanner.report.total === 0);
});

test('scheduled reconciliation covers dropped notifications and discloses skipped files', async (t) => {
  const { root, put } = await project(t);
  await put('.env', token);
  await put('node_modules/private/index.js', token);
  await put('linked.txt', token);
  await link(path.join(root, 'linked.txt'), path.join(root, 'also.txt'));
  await put('large.txt', Buffer.alloc(2 * 1024 * 1024 + 1));
  let state;
  const monitor = new SourceMonitor(
    root,
    (s) => {
      state = s;
    },
    {
      interval: 100,
      debounce: 12,
      watchDir() {
        throw Error('unavailable');
      },
    },
  );
  t.after(() => monitor.close());
  await eventually(() => state?.phase === 'watching');
  assert.equal(state.total, 0);
  assert.equal(state.skipped, 1);
  assert.equal(state.polling, true);
  await put('visible.txt', token);
  await eventually(() => state?.total === 1);
  await put('visible.txt', 'fixed');
  await eventually(() => state?.total === 0 && state.checked === 1);
});

test('Git tracking metadata distinguishes local secrets from staged configuration across index formats', async (t) => {
  const { root, put } = await project(t);
  const run = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'safe.directory=' + root.replaceAll('\\', '/'),
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.hooksPath=/dev/null',
        '-C',
        root,
        ...args,
      ],
      { stdio: 'pipe' },
    );
  run('init', '-q');
  await put('.env', token);
  await put('.env.example', 'sample');
  await put('sub/.env.production', '');
  await put('sub/.env.local', 'private local data');
  run('add', '--', '.env', '.env.example', 'sub/.env.production');
  const tracked = new TrackedConfig(() => {});
  t.after(() => tracked.close());
  for (const version of ['2', '4']) {
    run('update-index', '--index-version', version);
    await tracked.update(root);
    assert.equal(tracked.result.tracking, 'checked');
    assert.deepEqual(
      tracked.result.items.map((r) => r.file),
      ['.env', 'sub/.env.production'],
    );
    assert.ok(!JSON.stringify(tracked.result).includes(token));
  }
  const origin = path.join(root, 'linked'),
    dir = path.join(root, '.git', 'worktrees', 'sample');
  await mkdir(origin);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(origin, '.git'), 'gitdir: ' + dir);
  await writeFile(path.join(dir, 'gitdir'), path.join(origin, '.git'));
  await copyFile(path.join(root, '.git', 'index'), path.join(dir, 'index'));
  await tracked.update(origin);
  assert.equal(tracked.result.total, 2);
  await writeFile(path.join(dir, 'gitdir'), path.join(root, 'different', '.git'));
  await tracked.update(origin);
  assert.equal(tracked.result.tracking, 'partial');
  const bad = await readFile(path.join(root, '.git', 'index'));
  bad[15] ^= 1;
  assert.equal(trackedConfig(bad).tracking, 'partial');
  run('rm', '--cached', '-q', '--', '.env', 'sub/.env.production');
  await tracked.update(root);
  assert.equal(tracked.result.total, 0);
  assert.equal(await readFile(path.join(root, '.env'), 'utf8'), token);
});
