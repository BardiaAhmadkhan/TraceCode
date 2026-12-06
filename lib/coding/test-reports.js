import { createHmac, randomBytes } from 'node:crypto';
import { testRunner } from './verification-programs.js';

const limit = 256;
const reports = new WeakMap();
const cleanName = (s) =>
  typeof s === 'string' && s.length > 0 && s.length <= 300 && !/[\x00-\x1f\x7f]/.test(s);

export function reportFormat(argv) {
  if (!Array.isArray(argv) || !testRunner(argv)) return null;
  if (
    argv[0] === 'node' &&
    argv.some(
      (v, i) => v === '--test-reporter=tap' || (v === 'tap' && argv[i - 1] === '--test-reporter'),
    )
  )
    return 'TAP';
  if (argv[0] === 'go' && argv.includes('-json')) return 'Go test JSON';
  if (argv.includes('unittest') && (argv.includes('-v') || argv.includes('--verbose')))
    return 'Python unittest';
  return null;
}

function add(rows, id, status, line) {
  if (!cleanName(id) || rows.has(id) || rows.size >= limit) return false;
  rows.set(id, { status, line });
  return true;
}

function tap(lines) {
  if (!/^TAP version 1[34]$/.test(lines[0])) return;
  const rows = new Map();
  let plan,
    finalPlan = false;
  for (const line of lines.slice(1)) {
    if (/^Bail out!/i.test(line.trimStart())) return;
    if (!line.trim() || /^\s|^#/.test(line)) continue;
    const count = /^1\.\.(\d+)(?:\s+#.*)?$/.exec(line);
    if (count) {
      if (plan !== undefined) return;
      plan = Number(count[1]);
      finalPlan = rows.size > 0;
      continue;
    }
    const m = /^(ok|not ok) (\d+)(?: -)? (.+?)\s*$/.exec(line);
    if (finalPlan || !m || Number(m[2]) !== rows.size + 1) return;
    const split = /^(.*?)(?:\s+#\s*(SKIP|TODO)\b.*)?$/i.exec(m[3]);
    const label = split[1].trim();
    if (
      label.includes('#') ||
      !add(rows, label, split[2] ? 'skip' : m[1] === 'ok' ? 'pass' : 'fail', line)
    )
      return;
  }
  if (plan === rows.size && plan > 0) return rows;
}

function go(lines) {
  const rows = new Map(),
    started = new Set(),
    packages = new Set(),
    failedPackages = new Set(),
    closed = new Set();
  for (const line of lines) {
    if (!line.trim()) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      return;
    }
    if (
      !e ||
      !cleanName(e.Package) ||
      !['start', 'run', 'pause', 'cont', 'output', 'bench', 'pass', 'fail', 'skip'].includes(e.Action)
    )
      return;
    if (e.Action === 'start') {
      if (e.Test !== undefined || packages.has(e.Package) || packages.size >= limit) return;
      packages.add(e.Package);
      continue;
    }
    if (!packages.has(e.Package) || closed.has(e.Package)) return;
    if (e.Test === undefined) {
      if (['pass', 'fail', 'skip'].includes(e.Action)) {
        if (failedPackages.has(e.Package) !== (e.Action === 'fail')) return;
        closed.add(e.Package);
      } else if (e.Action !== 'output') return;
      continue;
    }
    if (!cleanName(e.Test)) return;
    const id = JSON.stringify([e.Package, e.Test]);
    if (e.Action === 'run') {
      if (started.has(id) || started.size >= limit) return;
      started.add(id);
    } else {
      if (!started.has(id)) return;
      if (['pass', 'fail', 'skip'].includes(e.Action)) {
        if (!add(rows, id, e.Action, line)) return;
        if (e.Action === 'fail') failedPackages.add(e.Package);
      }
    }
  }
  if (rows.size && rows.size === started.size && packages.size === closed.size) return rows;
}

function unittest(lines) {
  const rows = new Map();
  const counts = new Map();
  let total,
    final,
    diagnostics = false;
  for (const line of lines) {
    if (final && line.trim()) return;
    if (/^={10,}$|^-{10,}$/.test(line)) {
      diagnostics = true;
      continue;
    }
    const count = /^Ran (\d+) tests? in [0-9.]+s$/.exec(line);
    if (count) {
      if (total !== undefined) return;
      total = Number(count[1]);
      continue;
    }
    const summary = total !== undefined && /^(OK|FAILED)(?: \(([^()]+)\))?$/.exec(line);
    if (summary) {
      if (final) return;
      const remaining = new Map(counts);
      for (const part of summary[2]?.split(', ') ?? []) {
        const item = /^([a-z ]+)=(\d+)$/.exec(part);
        if (!item || remaining.get(item[1]) !== Number(item[2])) return;
        remaining.delete(item[1]);
      }
      if (remaining.size) return;
      final = summary[1] === 'OK' ? 'pass' : 'fail';
      continue;
    }
    if (!line.trim() || diagnostics) continue;
    const m =
      /^([\w.]+) \(([\w.]+)\) \.\.\. (ok|FAIL|ERROR|expected failure|unexpected success|skipped .+)$/.exec(
        line,
      );
    if (
      !m ||
      !add(
        rows,
        JSON.stringify([m[1], m[2]]),
        m[3] === 'ok'
          ? 'pass'
          : m[3].startsWith('skipped') || m[3] === 'expected failure'
            ? 'skip'
            : 'fail',
        line,
      )
    )
      return;
    const key =
      {
        FAIL: 'failures',
        ERROR: 'errors',
        'expected failure': 'expected failures',
        'unexpected success': 'unexpected successes',
      }[m[3]] ?? (m[3].startsWith('skipped ') ? 'skipped' : null);
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const failed = [...rows.values()].some((r) => r.status === 'fail');
  if (total === rows.size && total > 0 && final === (failed ? 'fail' : 'pass')) return rows;
}

// Parse only complete, already-disclosable runner text. The labels are
// observations made by project-owned code and have no authorization role.
export function parseReportedTests(format, text, exitCode) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > 16000 || !Number.isInteger(exitCode))
    return;
  const lines = text.replace(/\r\n/g, '\n').trimEnd().split('\n');
  const records =
    format === 'TAP'
      ? tap(lines)
      : format === 'Go test JSON'
        ? go(lines)
        : format === 'Python unittest'
          ? unittest(lines)
          : undefined;
  if (!records || [...records.values()].some((r) => r.status === 'fail') !== (exitCode !== 0)) return;
  return records;
}

export function registerReportedTests(result, argv, runtime, stdout, stderr, privacy) {
  const format = reportFormat(argv);
  if (!format || privacy.sensitive || !/^sha256:[a-f0-9]{64}$/.test(runtime)) return;
  const selected = format === 'Python unittest' ? stderr : stdout;
  if (!selected || selected.length > 16000) return;
  let text;
  try {
    text = privacy.text(new TextDecoder('utf-8', { fatal: true }).decode(selected)).trimEnd();
  } catch {
    return;
  }
  if (privacy.sensitive || !text || !result.output.includes(text)) return;
  const records = parseReportedTests(format, text, result.exitCode);
  if (records) reports.set(result, { format, runtime, records });
}

export class TestReportHistory {
  #key = randomBytes(32);
  #runs = new Map();
  #sequence = 0;
  prepare() {
    return ++this.#sequence;
  }
  #digest(value) {
    return createHmac('sha256', this.#key).update(value).digest('base64');
  }
  compare(op, result) {
    const report = reports.get(result);
    reports.delete(result);
    if (!report || !Number.isSafeInteger(op.reportOrder)) return;
    const key = this.#digest(
      JSON.stringify([report.format, report.runtime, op.cwd, op.argv, op.snapshot?.privacyRevision]),
    );
    const previous = this.#runs.get(key);
    if (previous && previous.order >= op.reportOrder) return;
    const now = new Map(),
      counts = {
        matched: 0,
        newlyFailing: 0,
        recovered: 0,
        stillFailing: 0,
        added: 0,
        absent: 0,
        skipped: 0,
      };
    const lines = result.output.split(/\r?\n/),
      references = [];
    for (const [name, row] of report.records) {
      const id = this.#digest(name);
      now.set(id, row.status);
      if (!previous) continue;
      const old = previous.cases.get(id);
      if (!old) {
        counts.added++;
        continue;
      }
      counts.matched++;
      if (old === 'skip' || row.status === 'skip') {
        counts.skipped++;
        continue;
      }
      if (old === 'pass' && row.status === 'fail') {
        counts.newlyFailing++;
        const at = lines.indexOf(row.line);
        if (references.length < 3 && at >= 0 && lines.lastIndexOf(row.line) === at)
          references.push(at + 1);
      } else if (old === 'fail' && row.status === 'pass') counts.recovered++;
      else if (row.status === 'fail') counts.stillFailing++;
    }
    if (previous) counts.absent = previous.cases.size - counts.matched;
    this.#runs.delete(key);
    this.#runs.set(key, { order: op.reportOrder, cases: now });
    if (this.#runs.size > 8) this.#runs.delete(this.#runs.keys().next().value);
    if (previous)
      return {
        reporter: report.format,
        ...counts,
        ...(references.length && { newlyFailingOutputLines: references }),
      };
  }
}
