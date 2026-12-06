import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { readText, digest } from './files.js';
import { projectPath } from './project-path.js';
import { assertPublicPath } from '../security/private-paths.js';
import { limits } from '../studio/snapshot.js';
import { testPath } from './module-context.js';

const asksTests =
  /\b(?:add|write|include|create|update|modify|fix|repair|improve|implement|maintain|extend|refactor|keep|commit|deliver|ship|save|adjust|adapt|change|cover)\b(?:\s+[\w-]+){0,5}\s+(?:tests?|specs?|coverage|assertions?|test suite|test cases?)\b|\b(?:tests?|specs?|test suite)\s+(?:must|should|need to)\s+(?:cover|include|be (?:added|updated|fixed))\b/i;
const leaveTests =
  /\b(?:do not|don't|never|without)\s+(?:add(?:ing)?|writ(?:e|ing)|chang(?:e|ing)|edit(?:ing)?|touch(?:ing)?|modify(?:ing)?|commit(?:ting)?)\b(?:\s+[\w-]+){0,3}\s+tests?\b|\bleave\s+(?:the\s+)?tests?\s+(?:alone|unchanged|intact)\b/i;
const policyRequires =
  /\b(?:must|should|always|required to|please)\s+(?:also\s+)?(?:include|add|update|write)\s+(?:[\w-]+\s+){0,4}(?:tests?|coverage)\b|\b(?:new features|bug fixes|changes|pull requests)\s+(?:must|should|require)\s+(?:[\w-]+\s+){0,4}tests?\b|\b(?:add|include|write)\s+(?:a\s+)?(?:regression|unit|integration)\s+tests?\s+(?:for|with)\s+(?:each|every|any|all)\b/i;
export class VerificationFiles {
  constructor(root, task, selected = []) {
    this.root = root;
    this.task = task;
    this.selected = new Set(selected);
    this.files = new Map();
    this.revision = 0;
    this.bytes = 0;
  }
  ephemeral(file) {
    if (!this.task || !testPath(file)) return false;
    if (leaveTests.test(this.task)) return true;
    if (this.selected.has(file) || this.task.includes(file) || asksTests.test(this.task)) return false;
    // Scoped project conventions may require durable tests. Read at the point of use.
    let dir = path.posix.dirname(file);
    const policies = ['CONTRIBUTING.md'];
    for (;;) {
      policies.push(dir === '.' ? 'AGENTS.md' : dir + '/AGENTS.md');
      if (dir === '.') break;
      dir = path.posix.dirname(dir);
    }
    for (const name of policies) {
      try {
        if (policyRequires.test(readText(this.root, name, { singleLink: true, maxBytes: 65536 }).text))
          return false;
      } catch {
        /* Optional guidance. */
      }
    }
    return true;
  }
  base(file) {
    assertPublicPath(this.root, projectPath(file));
    try {
      return readText(this.root, file, { singleLink: true });
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  }
  current(file) {
    const item = this.files.get(file);
    if (!item) return null;
    if ((this.base(file)?.hash ?? null) !== item.base)
      throw Error('A verification file changed in the project. Prepare a fresh check.');
    return item;
  }
  stage(op) {
    const current = this.current(op.file),
      base = this.base(op.file);
    if (op.create ? !!(current || base) : (current ?? base)?.hash !== op.hash)
      throw Error('The verification source changed. Read it again.');
    const size = Buffer.byteLength(op.text),
      next = this.bytes - (current?.size ?? 0) + size;
    if ((!current && this.files.size >= 24) || next > 4 * 1024 * 1024)
      throw Error('The temporary verification files exceed the per-request limit.');
    const hash = digest(Buffer.from(op.text));
    this.files.set(op.file, { text: op.text, hash, size, base: base?.hash ?? null });
    this.bytes = next;
    this.revision++;
    return {
      saved: false,
      status: 'verification_only',
      hash,
      message: 'Available in this request’s isolated checks. The project test file was left unchanged.',
    };
  }
  async apply(snapshot) {
    if (!this.files.size) return;
    if (snapshot.root === snapshot.origin || path.relative(snapshot.parent, snapshot.root) !== 'source')
      throw Error('Verification files require a private project copy.');
    const revision = this.revision,
      entries = [...this.files];
    const total = entries.reduce(
      (n, [f, i]) => n + i.size - (snapshot.files.get(f)?.size ?? 0),
      snapshot.total,
    );
    const count = snapshot.files.size + entries.filter(([f]) => !snapshot.files.has(f)).length;
    if (total > limits.bytes || count > limits.files)
      throw Error('The verification copy exceeds the project limits.');
    for (const [file, item] of entries) {
      const base = snapshot.files.get(file);
      assertPublicPath(this.root, projectPath(file));
      if ((base?.hash ?? null) !== item.base)
        throw Error('Verification source changed while preparing a check.');
      const dest = path.join(snapshot.root, file);
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, item.text, { flag: base ? 'w' : 'wx', mode: 0o600 });
      snapshot.files.set(file, {
        ...base,
        ...(base?.stored && { stored: false }),
        size: item.size,
        hash: item.hash,
        searchable: true,
        sqlite: false,
      });
      snapshot.captureStamps?.delete(file);
      snapshot.sourceStamps?.delete(file);
      snapshot.objectIds?.delete(file);
    }
    if (this.revision !== revision)
      throw Error('The verification files changed while preparing a check.');
    snapshot.total = total;
  }
  clear() {
    this.files.clear();
    this.bytes = 0;
    this.revision++;
  }
}

// Enforce a shape only when the person explicitly names a JSON destination and closed field list.
export function deliverableContract(task = '') {
  const m =
    /\b(?:write|create|save|update)\s+[\x60"']?([\w./-]+\.json)[\x60"']?[^.!?\n]{0,140}?\b(?:exactly|only)\s+(?:these |the )?(?:fields|keys)\s*:\s*([\w ,\x60-]+)/i.exec(
      task,
    );
  if (!m) return null;
  const keys = m[2]
    .replace(/\x60/g, '')
    .trim()
    .split(/\s*,\s*(?:and\s+)?|\s+and\s+/);
  if (
    !keys.length ||
    keys.length > 24 ||
    keys.some((k) => !/^[-\w]+$/.test(k)) ||
    new Set(keys).size !== keys.length
  )
    return null;
  const output = keys.filter((k) =>
    /^(?:implementation|answer|result|value|duration|url|path|address|elapsed)$/i.test(k),
  );
  return {
    file: m[1],
    keys,
    output: output.length === 1 ? output[0] : null,
    compact:
      /\b(?:compact|short|formatted)\s+(?:display\s+)?(?:duration|time)\b|\b(?:duration|time)\s+.{0,22}\b(?:compact|short)\b/i.test(
        task,
      ),
    pathAnswer: /\b(?:urls?|permalinks?|pretty links?|site-relative|relative (?:path|link))\b/i.test(
      task,
    ),
    absolute: /\b(?:absolute|fully[- ]qualified|canonical) (?:address|url|link)\b/i.test(task),
    origins: [...task.matchAll(/https?:\/\/[^\s<>]+/gi)].flatMap((m) => {
      try {
        return [new URL(m[0]).origin];
      } catch {
        return [];
      }
    }),
  };
}
export function contractIssue(contract, file, text, basis) {
  if (!contract || contract.file !== file) return null;
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return 'The requested deliverable must be valid JSON.';
  }
  if (
    !value ||
    Array.isArray(value) ||
    typeof value !== 'object' ||
    Object.keys(value).length !== contract.keys.length ||
    contract.keys.some((k) => !Object.hasOwn(value, k))
  )
    return 'Use exactly these requested JSON fields: ' + contract.keys.join(', ') + '.';
  const scalar = value[contract.output];
  if (
    typeof scalar === 'string' &&
    contract.compact &&
    /\b\d{1,3}:\d{2}(?::\d{2})?\b/.test(scalar) &&
    /\b(?:returns?|displays?|prints?|shows?|formats?|renders?)\b/i.test(scalar)
  )
    return 'Put the displayed duration itself in the answer field. Keep the explanation in your reply.';
  if (
    typeof scalar === 'string' &&
    contract.pathAnswer &&
    !contract.absolute &&
    /^https?:\/\//i.test(scalar)
  ) {
    let origin;
    try {
      origin = new URL(scalar).origin;
    } catch {
      return 'Check the URL syntax in the requested result.';
    }
    if (!contract.origins.includes(origin) && !basis?.(origin))
      return 'The request supplies no base for this URL. Use the path returned by the implementation, or cite the project line establishing this origin with valueSource.';
  }
  return null;
}
