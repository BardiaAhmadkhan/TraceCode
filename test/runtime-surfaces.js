import assert from 'node:assert/strict';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { Studio } from '../lib/studio/manager.js';
import { call } from '../lib/studio/engine.js';
import { RenderedTemplates } from '../lib/coding/template-index.js';
import { visualEvidence } from '../lib/coding/visual-evidence.js';
const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-runtime-parity-'));
const page =
  '<html><head><link rel="stylesheet" href="/assets/site.css"></head><body><button id="reserve">Reserve</button></body></html>';
const cases = {
  html: { 'guide.htm': page },
  ts: { 'main.ts': 'const receipt: number=37;console.log("verified "+receipt);' },
  js: { 'main.js': 'console.log("verified 37");' },
  c: { 'launch.c': '#include <stdio.h>\nint main(void){puts("verified 37");}' },
  cpp: {
    'launch.cpp':
      '#include <cstdio>\nextern "C" int value();\nint main(){std::printf("verified %d\\n",value());}',
    'other.c': 'int value(void){int class=37;return class;}',
  },
  rust: { 'main.rs': 'fn main(){println!("verified 37");}' },
  cargo: {
    'Cargo.toml': '[package]\nname="root"\nversion="0.1.0"\ndefault-run="worker"\nedition="2021"',
    'src/main.rs': 'fn main(){println!("wrong executable");}',
    'src/bin/worker.rs': 'fn main(){println!("verified 37");}',
  },
  go: { 'main.go': 'package main\nimport "fmt"\nfunc main(){fmt.Println("verified 37")}' },
  java: {
    'Main.java':
      'package receipts; class Main {public static void main(String[] args){System.out.println("verified "+Value.number());}}',
    'Value.java': 'package receipts; class Value {static int number(){return 37;}}',
  },
  phpcli: { 'main.php': '<?php echo "verified 37";' },
  phpweb: {
    'public/index.php': '<?php $v=1;?>\n' + page,
    'public/assets/site.css': '#reserve {color:#223344;}',
  },
  duckdb: {
    'schema.duckdb.sql':
      'CREATE TABLE depot(id HUGEINT PRIMARY KEY); CREATE TABLE parcel(id INTEGER PRIMARY KEY,depot_id HUGEINT REFERENCES depot(id)); INSERT INTO depot VALUES (37); INSERT INTO parcel VALUES(1,37);',
  },
  tsql: { 'schema.tsql': 'CREATE TABLE [dbo].[orders]([id] INT IDENTITY(1,1) PRIMARY KEY);' },
  oracle: { 'oracle/schema.sql': 'CREATE TABLE jobs(id NUMBER(9) PRIMARY KEY, label VARCHAR2(120));' },
  styles: { 'theme.css': '@media (min-width:32rem) { .ticket { color:#123456; } }' },
};
function request(url, route, headers = {}) {
  const u = new URL(url);
  return new Promise((resolve, reject) =>
    http
      .get(
        { host: '127.0.0.1', port: u.port, path: route, headers: { host: u.host, ...headers } },
        (res) => {
          const data = [];
          res.on('data', (b) => data.push(b));
          res.on('end', () => resolve([res.statusCode, Buffer.concat(data).toString()]));
          res.on('error', reject);
        },
      )
      .on('error', reject),
  );
}
let failed = false;
try {
  for (const name of process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(cases)) {
    const dir = path.join(root, name);
    const studio = new Studio('http://127.0.0.1:4250');
    let snap;
    try {
      for (const [f, data] of Object.entries(cases[name])) {
        await mkdir(path.dirname(path.join(dir, f)), { recursive: true });
        await writeFile(path.join(dir, f), data);
      }
      await studio.open(dir);
      const p = studio.current,
        r = p.run;
      snap = p.snapshot;
      assert.ok(r, JSON.stringify(p.targets.map((t) => [t.kind, t.blocked])));
      await r.job;
      assert.ifError(r.error ? Error(r.error + ' ' + r.output.slice(-800)) : null);
      if (name === 'duckdb') {
        assert.equal(r.schema.engine, 'DuckDB');
        assert.equal(r.schema.edges.length, 1);
        const row = await r.rows({ table: r.schema.tables.find((t) => t.name === 'parcel').id });
        assert.deepEqual(row.rows, [[1, 37]]);
        assert.ok(r.security.checks.some((c) => c.engine === 'OSV'));
      } else if (['tsql', 'oracle'].includes(name)) {
        assert.ok(r.schema.declaredOnly);
        assert.ok(r.schema.tables[0].source.file.endsWith(name === 'tsql' ? '.tsql' : '.sql'));
        assert.ok((await r.rows({ table: r.schema.tables[0].id })).declaredOnly);
      } else if (name === 'styles') {
        assert.equal(r.styles.rules[0].selector, '.ticket');
        assert.equal(r.styles.rules[0].properties[0].value, '#123456');
      } else if (name === 'html') {
        const [status, html] = await request(r.preview.origin, '/');
        assert.equal(status, 200);
        assert.match(html, /data-tracecode-file="guide.htm"/);
      } else if (name === 'phpweb') {
        const trace = 'a'.repeat(32),
          parent = 'b'.repeat(16);
        const [status, body] = await request(r.preview.origin, '/', {
          traceparent: '00-' + trace + '-' + parent + '-01',
        });
        assert.equal(status, 200);
        assert.match(body, /<button id="reserve"/);
        const report = studio.trace(p.id, trace);
        assert.ok(
          report.spans.some(
            (s) =>
              s.parentId === parent && s.name === 'GET at sandbox boundary' && s.httpStatus === 200,
          ),
        );
        await request(r.preview.origin, '/assets/site.css');
        assert.equal(
          visualEvidence(p, {
            tag: 'button',
            viewport: [1000, 700],
            box: [100, 30],
            rules: [{ file: 'assets/site.css', selector: '#reserve' }],
          }).rules[0].file,
          'public/assets/site.css',
        );
        p.templates = new RenderedTemplates(snap);
        assert.equal(
          (await p.templates.match([{ tag: 'button', attrs: { id: 'reserve' }, label: 'Reserve' }]))
            .file,
          'public/index.php',
        );
      } else {
        for (let i = 0; i < 70 && r.status === 'running'; i++)
          await new Promise((d) => setTimeout(d, 150));
        assert.equal(r.status, 'completed', r.output);
        assert.match(r.output, /verified 37/);
      }
    } catch (e) {
      failed = true;
      console.error(name + ' failed: ' + e.message);
    } finally {
      try {
        await studio.close();
        if (snap) {
          await assert.rejects(stat(snap.parent), { code: 'ENOENT' });
          if (snap.provider)
            for (const prefix of [
              ['ps', '-aq'],
              ['network', 'ls', '-q'],
              ['volume', 'ls', '-q'],
              ['image', 'ls', '-q'],
            ])
              assert.equal(
                (
                  await call(snap.provider, [
                    ...prefix,
                    '--filter',
                    'label=org.tracecode.session=' + snap.lease.id,
                  ])
                )
                  .toString()
                  .trim(),
                '',
              );
        }
        console.log(name + ' cleanup verified');
      } catch (e) {
        failed = true;
        console.error(name + ' cleanup failed: ' + e.message);
      }
    }
  }
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
if (failed) process.exitCode = 1;
