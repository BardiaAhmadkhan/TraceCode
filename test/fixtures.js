import { mkdirSync, mkdtempSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../lib/store.js';

export const tid = (n) => n.toString(16).padStart(32, '0');
export const sid = (n) => n.toString(16).padStart(16, '0');
export const field = (key, value) => ({
  key,
  value:
    typeof value === 'boolean'
      ? { boolValue: value }
      : typeof value === 'number'
        ? { intValue: String(value) }
        : { stringValue: value },
});
export function span(n, overrides = {}) {
  return {
    traceId: tid(1),
    spanId: sid(n),
    name: 'op-' + n,
    kind: 1,
    startTimeUnixNano: String(1700000000000000000n + BigInt(n)),
    endTimeUnixNano: String(1700000000000100000n + BigInt(n)),
    ...overrides,
  };
}
export const pack = (spans, service = 'app') => ({
  resourceSpans: [
    {
      resource: { attributes: [field('service.name', service), field('service.version', 'test')] },
      scopeSpans: [{ spans }],
    },
  ],
});

export function workspace(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'tracecode-test-'));
  t.after(() => {
    if (
      path.dirname(realpathSync(dir)) === realpathSync(tmpdir()) &&
      path.basename(dir).startsWith('tracecode-test-')
    )
      rmSync(dir, { recursive: true, force: true });
  });
  return {
    root: dir,
    write(file, content) {
      const target = path.join(dir, file);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    },
  };
}
export function memory(t, options = {}) {
  const files = workspace(t);
  const store = new Store({ root: files.root, db: ':memory:', ...options });
  t.after(() => store.close());
  return { store, ...files };
}
