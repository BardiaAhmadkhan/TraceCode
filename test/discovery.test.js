import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { Store } from '../lib/store.js';
import { query } from '../lib/queries.js';
import { field, pack, span, tid, sid, memory, workspace } from './fixtures.js';

const ids = (t, s) => ({ traceId: tid(t), spanId: sid(s) });
const links = (store, t, s, extra = {}) => query('get_span_links', store, { ...ids(t, s), ...extra });
const search = (store, filters) => query('search_spans', store, filters);
const response = (code, type) => [field('http.response.status_code', code), field('error.type', type)];

test('finds the operation that reported the symptom and preserves independent HTTP, status and exception evidence', (t) => {
  const { store, write } = memory(t);
  write('worker.js', 'export function run() { return 1; }');
  store.ingest(
    pack(
      [
        span(1, {
          name: 'Schedule',
          status: { code: 1 },
          attributes: [field('tracecode.feature', 'send')],
        }),
        span(3, { status: { code: 2 }, attributes: response(503, 'OtherError') }),
      ],
      'api',
    ),
  );
  store.ingest(
    pack(
      [
        span(2, {
          parentSpanId: sid(1),
          status: { code: 2, message: 'private-status' },
          attributes: [
            ...response(503, 'TimeoutError'),
            field('code.file.path', 'worker.js'),
            field('code.line.number', 1),
            field('http.url', 'private-url'),
          ],
          events: [
            {
              name: 'exception',
              attributes: [
                field('exception.type', 'TimeoutError'),
                field('exception.message', 'private-message'),
                field('exception.stacktrace', 'private-stack'),
              ],
            },
          ],
        }),
        span(4, {
          attributes: [field('http.status_code', 404), field('error.type', 'private message')],
          events: [{ name: 'exception', attributes: [field('exception.type', 'RecoveredError')] }],
        }),
      ],
      'worker',
    ),
  );
  const hit = search(store, {
    feature: 'send',
    service: 'worker',
    status: 'error',
    httpStatus: 503,
    errorType: 'TimeoutError',
  }).spans;
  assert.deepEqual(
    hit.map((s) => s.spanId),
    [sid(2)],
  );
  assert.deepEqual(hit[0].source, { file: 'worker.js', line: 1 });
  assert.deepEqual(hit[0].exceptionTypes, ['TimeoutError']);
  assert.deepEqual(search(store, { service: 'api', errorType: 'TimeoutError' }).spans, []);
  assert.deepEqual(search(store, { httpStatus: 404, status: 'error' }).spans, []);
  const [recovered] = search(store, { httpStatus: 404, status: 'unset' }).spans;
  assert.deepEqual(recovered.exceptionTypes, ['RecoveredError']);
  assert.equal(recovered.errorType, undefined);
  assert.doesNotMatch(JSON.stringify(store.records(tid(1))), /private-/);
  const context = query('get_context', store, { ...ids(1, 2), maxChars: 1200 });
  assert.equal(context.spans[0].httpStatus, 503);
  assert.ok(JSON.stringify(context).length <= 1200);
  assert.throws(() => search(store, {}), /Choose/);
  assert.throws(() => search(store, { httpStatus: 600 }));
  assert.deepEqual(links(store, 1, 2).summary, { outgoing: 0, incoming: 0, capture: 'recorded' });
});

test('resolves forward and reverse links by both IDs on arrival, reports loss, and handles eviction and retries', (t) => {
  const { store } = memory(t, { maxTraces: 3 });
  const a = ids(2, 3),
    b = ids(3, 3),
    local = ids(1, 7);
  const raw = span(1, {
    links: [
      { ...a, attributes: [field('private', 'private-link')] },
      a,
      b,
      local,
      ids(1, 1),
      ids(0, 1),
    ],
    droppedLinksCount: 2,
  });
  store.ingest(pack([raw, span(7)]));
  store.ingest(pack([span(5, { traceId: tid(2) })]));
  const report = links(store, 1, 1);
  assert.deepEqual(
    report.links.map((l) => l.availability),
    ['retained', 'span-missing', 'trace-missing'],
  );
  assert.deepEqual(report.summary, {
    outgoing: 3,
    incoming: 0,
    capture: 'recorded',
    loss: { upstream: 2, invalid: 2, capped: 0 },
  });
  assert.deepEqual(store.ingest(pack([{ ...raw, links: [...raw.links].reverse() }])), {});
  assert.equal(store.ingest(pack([{ ...raw, links: [] }])).partialSuccess.rejectedSpans, '1');
  assert.equal(links(store, 1, 1, { offset: 1, limit: 1 }).nextOffset, 2);
  store.ingest(pack([span(3, { traceId: tid(2) }), span(3, { traceId: tid(3) })]));
  assert.ok(links(store, 1, 1).links.every((l) => l.availability === 'retained'));
  assert.deepEqual(
    links(store, 2, 3, { direction: 'incoming' }).links.map((l) => [l.traceId, l.spanId]),
    [[tid(1), sid(1)]],
  );
  assert.equal(links(store, 2, 5, { direction: 'incoming' }).links.length, 0);
  assert.deepEqual(query('get_graph', store, {}).edges, []);
  store.ingest(pack([span(8)])); // keep the span declaring the link longer than its target
  store.ingest(pack([span(8, { traceId: tid(4) })]));
  assert.equal(
    links(store, 1, 1).links.find((l) => l.traceId === a.traceId).availability,
    'trace-missing',
  );
  store.ingest(pack([span(10, { traceId: tid(5) }), span(10, { traceId: tid(6) })]));
  assert.equal(store.sql.prepare('SELECT count(*) AS n FROM span_links').get().n, 0);
  assert.deepEqual(store.sql.prepare('PRAGMA foreign_key_check').all(), []);
});

test('bounded fan-in and fan-out have deterministic pages with explicit capture losses', (t) => {
  const { store } = memory(t);
  const refs = Array.from({ length: 140 }, (_, i) => ids(2, i + 1));
  store.ingest(pack([span(1, { links: refs.toReversed() }), span(2, { links: 'invalid' })]));
  assert.equal(links(store, 1, 1).summary.loss.capped, 12);
  assert.equal(links(store, 1, 2).summary.loss.invalid, 1);
  assert.equal(links(store, 1, 1, { limit: 100, offset: 100 }).links.at(-1).spanId, sid(128));
  assert.deepEqual(store.ingest(pack([span(1, { links: refs })])), {});
  store.ingest(
    pack(Array.from({ length: 170 }, (_, i) => span(i + 1, { traceId: tid(3), links: [ids(1, 1)] }))),
  );
  const incoming = links(store, 1, 1, { direction: 'incoming', offset: 100, limit: 100 });
  assert.equal(incoming.summary.incoming, 170);
  assert.equal(incoming.links.length, 70);
  assert.equal(incoming.nextOffset, null);
});

test('migrates a v1 archive and enriches only a faithful replay while preserving original source and retention', (t) => {
  const { root, write } = workspace(t),
    other = workspace(t),
    file = path.join(root, 'legacy.sqlite');
  const original = span(1),
    source = {
      file: 'legacy.ts',
      line: 1,
      captureHash: 'original',
      verification: 'workspace-at-ingest',
    };
  const stored = {
    ...ids(1, 1),
    parentId: null,
    name: 'op-1',
    start: original.startTimeUnixNano.padStart(20, '0'),
    end: original.endTimeUnixNano.padStart(20, '0'),
    kind: 1,
    status: 'unset',
    layer: 'internal',
    service: 'app',
    version: 'test',
  };
  const claim = { file: 'legacy.ts', line: 1, generated: false };
  const digest = createHash('sha256')
    .update(JSON.stringify({ ...stored, sourceClaim: claim }))
    .digest('hex');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE traces(id TEXT PRIMARY KEY,started TEXT NOT NULL,touched INTEGER NOT NULL,count INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE spans(trace TEXT NOT NULL REFERENCES traces(id) ON DELETE CASCADE,id TEXT NOT NULL,parent TEXT,start TEXT NOT NULL,finish TEXT NOT NULL,feature TEXT,file TEXT,symbol TEXT,status TEXT NOT NULL,service TEXT NOT NULL,layer TEXT NOT NULL,digest TEXT NOT NULL,record TEXT NOT NULL,PRIMARY KEY(trace,id));
    CREATE INDEX traces_started ON traces(started DESC,id); CREATE INDEX traces_touched ON traces(touched,id);
    CREATE INDEX spans_feature ON spans(feature,trace) WHERE feature IS NOT NULL;
    CREATE INDEX spans_file ON spans(file,symbol,trace) WHERE file IS NOT NULL;
    PRAGMA application_id=0x54524345;PRAGMA user_version=1`);
  db.prepare('INSERT INTO metadata VALUES(?,?)').run('root', root);
  db.prepare('INSERT INTO traces VALUES(?,?,42,1)').run(tid(1), stored.start);
  db.prepare('INSERT INTO spans VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
    tid(1),
    sid(1),
    null,
    stored.start,
    stored.end,
    null,
    'legacy.ts',
    null,
    'unset',
    'app',
    'internal',
    digest,
    JSON.stringify({ ...stored, source }),
  );
  db.close();
  assert.throws(() => new Store({ root: other.root, db: file }), /another source root/);
  const untouched = new DatabaseSync(file, { readOnly: true });
  assert.equal(untouched.prepare('PRAGMA user_version').get().user_version, 1);
  assert.equal(untouched.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
  untouched.close();
  write('legacy.ts', '// changed checkout');
  let store = new Store({ root, db: file });
  try {
    const raw = {
      ...original,
      attributes: [
        field('code.file.path', 'legacy.ts'),
        field('code.line.number', 1),
        ...response(503, '503'),
      ],
      links: [ids(2, 2)],
    };
    assert.equal(links(store, 1, 1).summary.capture, 'legacy');
    assert.equal(
      search(store, { service: 'app', httpStatus: 503 }).coverage.olderSpansMayLackSignals,
      true,
    );
    assert.equal(
      search(store, { service: 'other', httpStatus: 503 }).coverage.olderSpansMayLackSignals,
      false,
    );
    assert.equal(
      store.ingest(pack([{ ...raw, name: 'another operation' }])).partialSuccess.rejectedSpans,
      '1',
    );
    assert.equal(links(store, 1, 1).summary.capture, 'legacy');
    assert.deepEqual(store.ingest(pack([raw, raw])), {});
    assert.equal(store.sql.prepare('SELECT touched FROM traces').get().touched, 42);
    assert.deepEqual(store.records(tid(1))[0].source, source);
    assert.equal(store.ingest(pack([{ ...raw, links: [] }])).partialSuccess.rejectedSpans, '1');
  } finally {
    store.close();
  }
  store = new Store({ root, db: file, readOnly: true });
  try {
    assert.equal(links(store, 1, 1).summary.capture, 'recorded');
    assert.equal(links(store, 1, 1).links[0].availability, 'trace-missing');
    assert.equal(search(store, { httpStatus: 503 }).spans.length, 1);
    assert.equal(search(store, { httpStatus: 503 }).coverage.olderSpansMayLackSignals, false);
    assert.equal(store.sql.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally {
    store.close();
  }
});

test('paged same-span queries agree with an independent branch-by-branch oracle', (t) => {
  const { store } = memory(t);
  const rows = [];
  for (let run = 1; run <= 64; run++) {
    const traceId = tid(run);
    for (let i = 0; i < 4; i++) {
      const service = ['api', 'worker', 'mail', 'db'][i],
        status = (run >> (i % 3)) % 2 ? 'error' : 'ok';
      const httpStatus = [200, 404, 500, 503][(run * 3 + i * 5) % 4];
      const item = span(i + 1, {
        traceId,
        parentSpanId: i ? sid(1) : '',
        status: { code: status === 'error' ? 2 : 1 },
        attributes: [
          ...response(httpStatus, String(httpStatus)),
          ...(i ? [] : [field('tracecode.feature', 'checkout')]),
        ],
      });
      store.ingest(pack([item], service));
      rows.push({ traceId, spanId: item.spanId, service, status, httpStatus });
    }
  }
  for (const service of ['api', 'worker', 'mail', 'db'])
    for (const status of ['ok', 'error'])
      for (const httpStatus of [200, 404, 500, 503]) {
        const expected = rows
          .filter((r) => r.service === service && r.status === status && r.httpStatus === httpStatus)
          .map((r) => r.traceId + r.spanId)
          .sort();
        const found = [];
        let offset = 0;
        do {
          const page = search(store, {
            service,
            status,
            httpStatus,
            feature: 'checkout',
            limit: 3,
            offset,
          });
          found.push(...page.spans.map((r) => r.traceId + r.spanId));
          offset = page.nextOffset;
        } while (offset !== null);
        assert.deepEqual(found.sort(), expected);
      }
});
