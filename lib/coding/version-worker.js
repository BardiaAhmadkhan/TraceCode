import { buildRuleId } from '../studio/build-controls.js';
import { projectPrivacy } from '../security/private-paths.js';
import { changeSites } from '../reasoning/change-sites.js';
import { enableWal } from '../sqlite-journal.js';
import {
  restorePlanData,
  stageRestore,
  applyWorking,
  undoPartial,
  clearRestoreStage,
  restoreToken,
} from './restore-working.js';
import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { readFileSync, mkdirSync, writeFileSync, chmodSync } from 'node:fs';
import path from 'node:path';
import { structuredPatch } from 'diff';
import { editMap } from './edit-map.js';
import { snapshotProject, within, allowedName } from '../studio/snapshot.js';
import { sourceMedia } from '../studio/source-media.js';

const { origin, folder, baseline, owner } = workerData;
const hash = (data) => createHash('sha256').update(data).digest('hex');
if (folder) mkdirSync(folder, { recursive: true, mode: 0o700 });
const db = new DatabaseSync(folder ? path.join(folder, 'versions.sqlite') : ':memory:');
db.exec('PRAGMA busy_timeout=12000; PRAGMA foreign_keys=ON;');
if (folder) enableWal(db, 12000);
db.exec(
  'CREATE TABLE IF NOT EXISTS blobs(hash TEXT PRIMARY KEY, data BLOB NOT NULL); ' +
    'CREATE TABLE IF NOT EXISTS trees(hash TEXT PRIMARY KEY, files TEXT NOT NULL); ' +
    'CREATE TABLE IF NOT EXISTS build_rule_omissions(tree TEXT NOT NULL REFERENCES trees(hash), rule TEXT NOT NULL, PRIMARY KEY(tree,rule)); ' +
    'CREATE TABLE IF NOT EXISTS versions(id INTEGER PRIMARY KEY, tree TEXT NOT NULL REFERENCES trees(hash),stamp INTEGER NOT NULL, label TEXT NOT NULL,kind TEXT NOT NULL); ' +
    'CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY,task TEXT NOT NULL,provider TEXT NOT NULL,owner TEXT NOT NULL,pid INTEGER NOT NULL,stamp INTEGER NOT NULL,base INTEGER NOT NULL REFERENCES versions(id),outcome INTEGER NOT NULL REFERENCES versions(id),phase TEXT NOT NULL,report TEXT,reviewed INTEGER); ' +
    'CREATE TABLE IF NOT EXISTS membership(version INTEGER NOT NULL REFERENCES versions(id), request TEXT NOT NULL REFERENCES requests(id),PRIMARY KEY(version,request)); ' +
    'CREATE TABLE IF NOT EXISTS clock(id INTEGER PRIMARY KEY, generation INTEGER NOT NULL); INSERT OR IGNORE INTO clock VALUES(1,0);',
);
db.exec(
  'CREATE INDEX IF NOT EXISTS request_membership ON membership(request,version); CREATE INDEX IF NOT EXISTS request_phase ON requests(phase); CREATE INDEX IF NOT EXISTS versions_by_tree ON versions(tree)',
);
db.exec(
  'CREATE TABLE IF NOT EXISTS request_edit_tracking(request TEXT PRIMARY KEY REFERENCES requests(id), complete INTEGER NOT NULL DEFAULT 0);' +
    'CREATE TABLE IF NOT EXISTS request_file_edits(request TEXT NOT NULL REFERENCES request_edit_tracking(request),file TEXT NOT NULL,original TEXT,result TEXT NOT NULL,continuous INTEGER NOT NULL,PRIMARY KEY(request,file)) WITHOUT ROWID;',
);
const one = (sql, ...args) => db.prepare(sql).get(...args);
const all = (sql, ...args) => db.prepare(sql).all(...args);
const run = (sql, ...args) => db.prepare(sql).run(...args);
const latest = () => one('SELECT * FROM versions ORDER BY id DESC LIMIT 1');
db.exec(
  'CREATE TABLE IF NOT EXISTS followups(child TEXT PRIMARY KEY REFERENCES requests(id), parent TEXT NOT NULL REFERENCES requests(id))',
);
db.exec(
  'CREATE TABLE IF NOT EXISTS viewports(request TEXT PRIMARY KEY REFERENCES requests(id),width INTEGER NOT NULL,height INTEGER NOT NULL)',
);
db.exec(
  'CREATE TABLE IF NOT EXISTS request_targets(request TEXT PRIMARY KEY REFERENCES requests(id),choice TEXT NOT NULL)',
);
db.exec(
  'CREATE TABLE IF NOT EXISTS sandbox_restore(id INTEGER PRIMARY KEY CHECK(id=1),data TEXT NOT NULL,phase TEXT NOT NULL)',
);
const restorePlans = new Map();
function transaction(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
function describeTree(snapshot) {
  const files = [...snapshot.files]
    .map(([name, m]) => [name, m.hash, m.size, Number(m.executable), Number(m.sqlite)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const manifest = JSON.stringify(files);
  return { files, manifest, digest: hash(manifest) };
}
function storeTree(snapshot, verifyExisting = false) {
  const { files, manifest, digest } = describeTree(snapshot);
  const existing = !!one('SELECT 1 FROM trees WHERE hash=?', digest);
  if (snapshot.reusedVersionFiles?.size || verifyExisting) {
    // One indexed join validates every referenced blob under this transaction's lock.
    // A database created by another window may have a different opening baseline.
    const absent = all(
      "SELECT json_extract(p.value,'$[0]') AS file,json_extract(p.value,'$[1]') AS id,json_extract(p.value,'$[2]') AS bytes,length(b.data) AS stored FROM json_each(?) AS p LEFT JOIN blobs AS b ON b.hash=json_extract(p.value,'$[1]') WHERE b.hash IS NULL OR length(b.data)<>json_extract(p.value,'$[2]')",
      manifest,
    );
    const add = db.prepare('INSERT OR IGNORE INTO blobs VALUES(?,?)');
    for (const { file, id, bytes, stored } of absent) {
      if (stored !== null) throw Error('A saved version has an invalid source length.');
      if (snapshot.reusedVersionFiles?.has(file)) {
        const error = Error('Saved source bytes require a fresh project capture.');
        error.code = 'MISSING_VERSION_BLOB';
        throw error;
      }
      const data = readFileSync(path.join(snapshot.root, file));
      if (data.length !== bytes || hash(data) !== id)
        throw Error('The captured source changed while saving its version.');
      add.run(id, data);
    }
    if (!existing) run('INSERT INTO trees VALUES(?,?)', digest, manifest);
  } else if (!existing) {
    const known = db.prepare('SELECT 1 FROM blobs WHERE hash=?'),
      add = db.prepare('INSERT INTO blobs VALUES(?,?)');
    for (const [file, id, bytes] of files) {
      if (known.get(id)) continue;
      const contents = readFileSync(path.join(snapshot.root, file));
      if (contents.length !== bytes || hash(contents) !== id)
        throw Error('The captured source changed while saving its version.');
      add.run(id, contents);
    }
    run('INSERT INTO trees VALUES(?,?)', digest, manifest);
  }
  rememberRules(digest, snapshot.unavailableBuildRules);
  return digest;
}
function rememberRules(tree, rules) {
  if (!rules?.size) return;
  const insert = db.prepare('INSERT OR IGNORE INTO build_rule_omissions(tree,rule) VALUES(?,?)');
  for (const rule of rules) if (/^[a-f0-9]{64}$/.test(rule)) insert.run(tree, rule);
}
function addVersion(tree, label, kind) {
  return Number(
    run('INSERT INTO versions(tree,stamp,label,kind) VALUES(?,?,?,?)', tree, Date.now(), label, kind)
      .lastInsertRowid,
  );
}
transaction(() => {
  if (!latest()) addVersion(storeTree(baseline), 'Original project', 'original');
  else if (baseline.unavailableBuildRules?.size) {
    const { digest } = describeTree(baseline);
    if (one('SELECT hash FROM trees WHERE hash=?', digest))
      rememberRules(digest, baseline.unavailableBuildRules);
  }
});
function manifest(id, omittedRules) {
  if (!Number.isSafeInteger(id) || id < 1) throw Error('Choose a saved version of this project.');
  const found = one(
    'SELECT files FROM trees JOIN versions ON trees.hash=versions.tree WHERE versions.id=?',
    id,
  );
  if (!found) throw Error('This version is unavailable in the open project.');
  const policy = projectPrivacy(origin);
  return new Map(
    JSON.parse(found.files)
      .filter(([name]) => {
        const hidden = policy.hides(name);
        if (hidden && omittedRules && name.endsWith('.dockerignore'))
          omittedRules.add(buildRuleId(name));
        return !hidden;
      })
      .map(([name, ...meta]) => [name, meta]),
  );
}
const support = (file) =>
  /(?:^|\/)(?:\.qa|test-results|playwright-report|coverage|__screenshots__)(?:\/|$)/i.test(file);
function recordEdit({ id, file, before, after }) {
  const digest = /^[a-f0-9]{64}$/;
  if (
    typeof file !== 'string' ||
    file.length > 1800 ||
    file.split('/').some((s) => !s || s === '.' || s === '..' || !allowedName(s)) ||
    (before !== null && !digest.test(before)) ||
    !digest.test(after)
  )
    throw Error('Invalid project edit receipt.');
  const result = run(
    "INSERT INTO request_file_edits(request,file,original,result,continuous) SELECT t.request,?,?,?,1 FROM request_edit_tracking t JOIN requests r ON r.id=t.request WHERE t.request=? AND r.owner=? AND r.phase='open' " +
      'ON CONFLICT(request,file) DO UPDATE SET continuous=request_file_edits.continuous AND request_file_edits.result IS excluded.original,result=excluded.result',
    file,
    before,
    after,
    id,
    owner,
  );
  if (result.changes !== 1) throw Error('This request is closed for edit tracking.');
  return { recorded: true };
}
function editEvidence(id, left, right) {
  if (typeof id !== 'string') return null;
  const entry = one(
    'SELECT t.complete FROM request_edit_tracking t JOIN requests r ON r.id=t.request WHERE r.id=? AND r.base=? AND r.outcome=?',
    id,
    left,
    right,
  );
  if (!entry) return null;
  const records = all(
    'SELECT file,original,result,continuous FROM request_file_edits WHERE request=?',
    id,
  );
  return { complete: !!entry.complete, files: new Map(records.map((r) => [r.file, r])) };
}
function attributionFor(name, l, r, evidence) {
  const receipt = evidence?.files.get(name);
  let attribution;
  if (receipt) {
    const matched =
      receipt.continuous &&
      receipt.original === (l?.[0] ?? null) &&
      receipt.result === r?.[0] &&
      (!l || l[2] === r?.[2]);
    attribution = matched ? 'confirmed' : 'mixed';
  } else if (evidence?.complete) attribution = 'observed';
  return attribution;
}
const siteCache = new Map();
function reasonSites(a, rows) {
  const key = a.left + '/' + a.right + '/' + projectPrivacy(origin).revision;
  const from = manifest(a.left),
    to = manifest(a.right);
  let result = siteCache.get(key);
  if (!result) {
    result = changeSites(rows ?? differences(a.left, a.right), from, to, checkedBlob);
    for (const site of result.sites) delete site.attribution;
    if (!result.omittedFiles) siteCache.set(key, result);
    if (siteCache.size > 8) siteCache.delete(siteCache.keys().next().value);
  }
  const evidence = editEvidence(a.request, a.left, a.right);
  return {
    ...result,
    left: a.left,
    right: a.right,
    sites: result.sites.map((site) => {
      const attribution = attributionFor(site.file, from.get(site.file), to.get(site.file), evidence);
      return { ...site, ...(attribution && { attribution }) };
    }),
  };
}
function optionalSites(a, rows) {
  try {
    return reasonSites(a, rows);
  } catch {
    return { unavailable: true };
  }
}
function differences(a, b, evidence) {
  const from = manifest(a),
    to = manifest(b),
    items = [];
  for (const name of new Set([...from.keys(), ...to.keys()])) {
    const l = from.get(name),
      r = to.get(name);
    if (l && r && l[0] === r[0] && l[2] === r[2]) continue;
    const attribution = attributionFor(name, l, r, evidence);
    items.push({
      ...(attribution && { attribution }),
      file: name,
      kind: !l ? 'Added' : !r ? 'Removed' : 'Edited',
      support: support(name),
      before: l?.[1] ?? null,
      after: r?.[1] ?? null,
    });
  }
  items.sort((x, y) => Number(x.support) - Number(y.support) || x.file.localeCompare(y.file, 'en'));
  return items;
}
function storedRequests(id) {
  const rows = all(
    'SELECT r.id,r.task,r.provider,r.stamp,r.base,r.outcome,r.phase,r.report,r.reviewed,f.parent,v.width,v.height,t.choice FROM requests r LEFT JOIN followups f ON f.child=r.id LEFT JOIN viewports v ON v.request=r.id LEFT JOIN request_targets t ON t.request=r.id ' +
      (id ? 'WHERE r.id=? ' : '') +
      'ORDER BY r.stamp DESC,r.rowid DESC',
    ...(id ? [id] : []),
  );
  const records = new Map();
  for (const { width, height, report, choice, ...row } of rows)
    records.set(row.id, {
      ...row,
      targetChoice: choice ? JSON.parse(choice) : null,
      viewport: width ? [width, height] : null,
      report: report ? JSON.parse(report) : null,
      versions: [],
    });
  for (const link of all(
    'SELECT version,request FROM membership ' + (id ? 'WHERE request=? ' : '') + 'ORDER BY version',
    ...(id ? [id] : []),
  ))
    records.get(link.request)?.versions.push(link.version);
  return [...records.values()];
}
function request(id) {
  if (typeof id !== 'string' || !id) throw Error('Choose a saved request.');
  const item = storedRequests(id)[0];
  if (!item) throw Error('This request is unavailable in the open project.');
  return item;
}
function reap() {
  for (const r of all("SELECT id,pid FROM requests WHERE phase='open'")) {
    try {
      process.kill(r.pid, 0);
    } catch (e) {
      if (e.code === 'ESRCH') run("UPDATE requests SET phase='interrupted' WHERE id=?", r.id);
    }
  }
}
function capture(tree) {
  reap();
  const last = latest();
  if (last.tree === tree) return last.id;
  const open = all("SELECT id,task FROM requests WHERE phase='open' ORDER BY stamp,id");
  const id = addVersion(
    tree,
    open.length === 1
      ? open[0].task
      : open.length
        ? 'Overlapping requests'
        : 'Other working-folder changes',
    open.length === 1 ? 'request' : open.length ? 'shared' : 'other',
  );
  for (const r of open) {
    run('INSERT INTO membership VALUES(?,?)', id, r.id);
    run('UPDATE requests SET outcome=? WHERE id=?', id, r.id);
  }
  return id;
}
let workingCopy = null,
  checkAfter = 0;
function rememberWorking(snapshot, tree) {
  // Retain only the metadata validator after releasing the temporary copy.
  workingCopy = {
    tree,
    privacyRevision: snapshot.privacyRevision,
    isCurrent: snapshot.isCurrent,
    interval: Math.min(30000, Math.max(2200, snapshot.files.size * 3)),
  };
  checkAfter = performance.now() + workingCopy.interval;
}
// Version identities remain immutable. A current exclusion may nevertheless
// make two different stored trees identical in the visible working project.
let visibilityRevision;
function visibleDigest(serialized, policy) {
  const rows = JSON.parse(serialized).filter(([file]) => !policy.hides(file));
  return hash(JSON.stringify(rows));
}
function matchingVersions(tree, policy) {
  if (policy.revision === 'absent')
    return all('SELECT id FROM versions WHERE tree=? ORDER BY id DESC', tree).map((r) => r.id);
  if (visibilityRevision !== policy.revision) {
    db.exec(
      'CREATE TEMP TABLE IF NOT EXISTS visible_tree_keys(tree TEXT PRIMARY KEY, visible TEXT NOT NULL); DELETE FROM visible_tree_keys',
    );
    visibilityRevision = policy.revision;
  }
  const add = db.prepare('INSERT INTO visible_tree_keys VALUES(?,?)');
  for (const row of db
    .prepare('SELECT hash,files FROM trees WHERE hash NOT IN (SELECT tree FROM visible_tree_keys)')
    .iterate())
    add.run(row.hash, visibleDigest(row.files, policy));
  return all(
    'SELECT v.id FROM versions v JOIN visible_tree_keys k ON v.tree=k.tree WHERE k.visible=? ORDER BY v.id DESC',
    tree,
  ).map((r) => r.id);
}
async function workingVersions(force = false) {
  if (
    force ||
    performance.now() >= checkAfter ||
    workingCopy?.privacyRevision !== projectPrivacy(origin).revision
  ) {
    try {
      if (workingCopy && (await workingCopy.isCurrent())) {
        checkAfter = performance.now() + workingCopy.interval;
      } else {
        const snapshot = await snapshotProject(origin, { stable: true, retainValidation: true });
        try {
          rememberWorking(snapshot, describeTree(snapshot).digest);
        } finally {
          await snapshot.close();
        }
      }
    } catch {
      workingCopy = null;
      checkAfter = performance.now() + 2200;
    }
  }
  return workingCopy ? matchingVersions(workingCopy.tree, projectPrivacy(origin)) : null;
}
let checkpointBasis = baseline.captureStamps ? baseline : null;
function savedBasis(snapshot) {
  if (snapshot.files.size < 64) return null;
  const { origin, privacyRevision, files, captureStamps, sourceStamps, ignoredDirs } = snapshot;
  return { origin, privacyRevision, files, captureStamps, sourceStamps, ignoredDirs };
}
async function checkpoint(operation, a) {
  let recoverBlobs = false;
  const retainValidation = operation === 'checkpoint' && a.verifyWorking === true;
  recoverRestore();
  for (let attempt = 0; attempt < 4; attempt++) {
    const { generation } = one('SELECT generation FROM clock WHERE id=1');
    let fresh;
    try {
      fresh = await snapshotProject(origin, {
        stable: true,
        retainValidation,
        versionBasis: checkpointBasis,
      });
    } catch (e) {
      if (attempt < 3 && (e.code === 'ENOENT' || /changed while opening/.test(e.message))) {
        await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
        continue;
      }
      throw e;
    }
    try {
      let tree;
      const result = transaction(() => {
        if (one('SELECT id FROM sandbox_restore'))
          throw Error('A restore is in progress in another window.');
        if (one('SELECT generation FROM clock WHERE id=1').generation !== generation) return null;
        tree = storeTree(fresh, recoverBlobs);
        const head = capture(tree);
        if (operation === 'begin') {
          // A follow-up in the same terminal ends only that terminal's previous request.
          if (a.previous)
            run(
              "UPDATE requests SET phase='closed' WHERE id=? AND owner=? AND phase='open'",
              a.previous,
              owner,
            );
          run(
            "INSERT INTO requests(id,task,provider,owner,pid,stamp,base,outcome,phase) VALUES(?,?,?,?,?,?,?,?,'open')",
            a.id,
            a.task,
            a.provider,
            owner,
            process.pid,
            Date.now(),
            head,
            head,
          );
          if (
            a.viewport?.length === 2 &&
            a.viewport.every((v) => Number.isInteger(v) && v > 0 && v <= 65536)
          )
            run('INSERT INTO viewports VALUES(?,?,?)', a.id, ...a.viewport);
          if (a.targetChoice)
            run('INSERT INTO request_targets VALUES(?,?)', a.id, JSON.stringify(a.targetChoice));
          if (a.trackEdits === true) run('INSERT INTO request_edit_tracking(request) VALUES(?)', a.id);
          if (a.parent) run('INSERT INTO followups(child,parent) VALUES(?,?)', a.id, a.parent);
        } else if (operation === 'turn') {
          run(
            "UPDATE requests SET report=? WHERE id=? AND owner=? AND phase='open'",
            JSON.stringify(a.report),
            a.id,
            owner,
          );
        } else if (operation === 'finish') {
          if (a.trackingComplete === true)
            run(
              "UPDATE request_edit_tracking SET complete=1 WHERE request=? AND EXISTS (SELECT 1 FROM requests WHERE id=? AND owner=? AND phase='open')",
              a.id,
              a.id,
              owner,
            );
          run(
            "UPDATE requests SET phase=?,report=COALESCE(?,report) WHERE id=? AND owner=? AND phase='open'",
            a.phase,
            a.report ? JSON.stringify(a.report) : null,
            a.id,
            owner,
          );
        }
        run('UPDATE clock SET generation=generation+1 WHERE id=1');
        if (!a.id) return { head };
        const r = request(a.id);
        return { ...r, count: differences(r.base, r.outcome).length };
      });
      if (result) {
        checkpointBasis = savedBasis(fresh);
        if (workerData.measureCheckpoint)
          parentPort.postMessage({
            checkpointMetrics: {
              operation,
              files: fresh.files.size,
              bytes: fresh.total,
              reusedFiles: fresh.reusedVersionFiles?.size ?? 0,
              reusedBytes: fresh.reusedVersionBytes ?? 0,
            },
          });
        if (retainValidation) rememberWorking(fresh, tree);
        else if (workingCopy && workingCopy.tree !== tree) checkAfter = 0;
        return result;
      }
    } catch (error) {
      if (error.code !== 'MISSING_VERSION_BLOB' || recoverBlobs) throw error;
      checkpointBasis = null;
      recoverBlobs = true;
    } finally {
      await fresh.close();
    }
  }
  throw Error('The project changed during the version capture. Retry when the other request settles.');
}
function list() {
  return {
    versions: all('SELECT id,stamp,label,kind FROM versions ORDER BY id DESC'),
    requests: storedRequests(),
  };
}
function checkedBlob(id, length) {
  const row = one('SELECT data FROM blobs WHERE hash=?', id);
  if (!row) throw Error('A saved file is missing.');
  const data = Buffer.from(row.data.buffer, row.data.byteOffset, row.data.byteLength);
  if (data.length !== length || hash(data) !== id)
    throw Error('A saved project file failed its integrity check.');
  return data;
}
function versionMedia(version, file) {
  const item = manifest(version).get(file);
  return item ? sourceMedia(file, { hash: item[0], size: item[1] }) : null;
}
function comparison(a) {
  const rows = differences(a.left, a.right, editEvidence(a.request, a.left, a.right));
  if (a.file === undefined) {
    const start = Number.isSafeInteger(a.offset) ? Math.max(0, a.offset) : 0;
    const kinds = { Added: 0, Edited: 0, Removed: 0 };
    let supporting = 0;
    const requested =
      Array.isArray(a.references) && !start ? new Set(a.references.slice(0, 160)) : null;
    const references = [];
    for (const [i, row] of rows.entries()) {
      if (requested?.has(row.file)) references.push({ file: row.file, offset: i - (i % 80) });
      kinds[row.kind]++;
      if (row.support) supporting++;
    }
    return {
      total: rows.length,
      kinds,
      ...(requested?.size && { references }),
      support: supporting,
      rows: rows.slice(start, start + 80),
      offset: start,
      ...(a.withEvidence && start === 0 && rows.length && { changeBasis: optionalSites(a, rows) }),
    };
  }
  const row = rows.find((r) => r.file === a.file);
  if (!row) throw Error('Choose a changed file in this pair.');
  const leftMedia = versionMedia(a.left, a.file),
    rightMedia = versionMedia(a.right, a.file);
  if (leftMedia || rightMedia) {
    row.media = { left: leftMedia, right: rightMedia };
    if ((rightMedia ?? leftMedia).mime !== 'image/svg+xml') return { ...row, format: 'media' };
  }
  if (Math.max(row.before ?? 0, row.after ?? 0) > 2 * 1024 * 1024) return { ...row, format: 'large' };
  function bytes(id) {
    const m = manifest(id).get(row.file);
    return m ? checkedBlob(m[0], m[1]) : Buffer.alloc(0);
  }
  const left = bytes(a.left),
    right = bytes(a.right);
  if (left.includes(0) || right.includes(0)) return { ...row, format: 'binary' };
  const before = left.toString('utf8'),
    after = right.toString('utf8');
  const diff = structuredPatch(row.file, row.file, before, after, undefined, undefined, {
    context: 3,
    timeout: 850,
  });
  if (!diff) return { ...row, format: 'large' };
  const lines = [],
    visibleRows = [];
  let partial = false;
  for (const h of diff.hunks) {
    if (lines.length >= 900) {
      partial = true;
      break;
    }
    lines.push('@@ -' + h.oldStart + ',' + h.oldLines + ' +' + h.newStart + ',' + h.newLines + ' @@');
    let shown = 0;
    for (const line of h.lines) {
      if (lines.length >= 900) {
        partial = true;
        break;
      }
      lines.push(line.slice(0, 800));
      if (line[0] !== '\\') shown++;
    }
    visibleRows.push(shown);
  }
  return { ...row, format: 'text', lines, partial, editMap: editMap(before, after, diff, visibleRows) };
}
function restore(a) {
  const omitted = new Set(
    all(
      'SELECT rule FROM build_rule_omissions JOIN versions ON versions.tree=build_rule_omissions.tree WHERE versions.id=?',
      a.version,
    ).map((row) => row.rule),
  );
  const entries = manifest(a.version, omitted);
  // The caller allocates an empty comparison lease. Only captured relative, allowed paths can be materialized.
  mkdirSync(a.root, { recursive: false, mode: 0o700 });
  for (const [name, [id, length, executable]] of entries) {
    const parts = name.split('/'),
      full = path.join(a.root, ...parts);
    if (parts.some((p) => !p || p === '.' || p === '..' || !allowedName(p)) || !within(a.root, full))
      throw Error('Invalid stored project path.');
    const data = checkedBlob(id, length);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, data, { flag: 'wx', mode: 0o600 });
    if (executable) chmodSync(full, 0o700);
  }
  return { files: entries.size, ...(omitted.size && { unavailableBuildRules: [...omitted] }) };
}
function running(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code !== 'ESRCH';
  }
}
function recoverRestore() {
  const record = one('SELECT phase,data FROM sandbox_restore WHERE id=1');
  if (!record) return;
  const job = JSON.parse(record.data);
  if (['staging', 'applying'].includes(record.phase) && job.owner !== owner && running(job.pid))
    throw Error('A restore is in progress in another TraceCode window.');
  transaction(() => {
    const current = one('SELECT phase,data FROM sandbox_restore');
    if (!current || JSON.parse(current.data).token !== job.token) return;
    if (['applying', 'recovering'].includes(current.phase)) undoPartial(origin, job);
    clearRestoreStage(origin, job, current.phase === 'staging');
    run('DELETE FROM sandbox_restore WHERE id=1');
  });
}
function assertIdle() {
  reap();
  if (one("SELECT id FROM requests WHERE phase='open' AND report IS NULL LIMIT 1"))
    throw Error('Finish or end the active assistant request before restoring a version.');
}
async function planRestore(version) {
  manifest(version);
  assertIdle();
  const { head } = await checkpoint('checkpoint', {});
  const entries = restorePlanData(origin, manifest(head), manifest(version));
  const token = entries.length ? restoreToken() : null;
  restorePlans.clear();
  if (token)
    restorePlans.set(token, {
      token,
      base: head,
      target: version,
      entries,
      owner,
      pid: process.pid,
      privacyRevision: projectPrivacy(origin).revision,
    });
  const counts = { added: 0, edited: 0, removed: 0 };
  for (const e of entries) counts[!e.before ? 'added' : !e.after ? 'removed' : 'edited']++;
  return {
    token,
    base: head,
    target: version,
    count: entries.length,
    counts,
    files: entries.slice(0, 100).map((e) => e.file),
  };
}
async function applyRestore(token) {
  const job = restorePlans.get(token);
  if (!job) throw Error('Open the restore review again.');
  restorePlans.delete(token);
  recoverRestore();
  assertIdle();
  const snap = await snapshotProject(origin, { stable: true });
  try {
    transaction(() => {
      assertIdle();
      if (
        snap.privacyRevision !== job.privacyRevision ||
        latest().id !== job.base ||
        storeTree(snap) !== one('SELECT tree FROM versions WHERE id=?', job.base).tree
      )
        throw Error('Your working folder changed. Review the restore again.');
      const now = restorePlanData(origin, manifest(job.base), manifest(job.target));
      if (JSON.stringify(now) !== JSON.stringify(job.entries))
        throw Error('Your working files changed. Review the restore again.');
      run("INSERT INTO sandbox_restore VALUES(1,?,'staging')", JSON.stringify(job));
    });
  } finally {
    await snap.close();
  }
  let id;
  try {
    stageRestore(origin, job, checkedBlob);
    transaction(() => run("UPDATE sandbox_restore SET phase='applying' WHERE id=1"));
    applyWorking(origin, job);
    const actual = await snapshotProject(origin, { stable: true });
    try {
      id = transaction(() => {
        const policy = projectPrivacy(origin);
        const stored = one(
          'SELECT t.hash,t.files FROM trees t JOIN versions v ON v.tree=t.hash WHERE v.id=?',
          job.target,
        );
        const target = storeTree(actual);
        const expected =
          policy.revision === 'absent' ? stored.hash : visibleDigest(stored.files, policy);
        if (
          policy.revision !== job.privacyRevision ||
          actual.privacyRevision !== policy.revision ||
          target !== expected
        )
          throw Error('Files changed during restore. The restore was stopped.');
        const version = addVersion(target, 'Restored version ' + job.target, 'restore');
        run("UPDATE sandbox_restore SET phase='committed' WHERE id=1");
        run('UPDATE clock SET generation=generation+1 WHERE id=1');
        return version;
      });
    } finally {
      await actual.close();
    }
  } catch (e) {
    if (!id) {
      transaction(() =>
        run("UPDATE sandbox_restore SET phase='recovering' WHERE id=1 AND phase='applying'"),
      );
      recoverRestore();
      throw e;
    }
  }
  recoverRestore();
  checkAfter = 0;
  return { version: id, restored: job.target, backup: job.base, count: job.entries.length };
}
let queue = Promise.resolve();
parentPort.on('message', ({ id, op, args }) => {
  queue = queue.then(async () => {
    try {
      let result;
      if (op === 'recoverRestore') {
        recoverRestore();
        result = {};
      } else if (op === 'restorePlan') result = await planRestore(args.version);
      else if (op === 'restoreApply') result = await applyRestore(args.token);
      else if (['begin', 'finish', 'checkpoint', 'turn'].includes(op))
        result = await checkpoint(op, args);
      else if (op === 'list') {
        const generation = one('SELECT generation FROM clock WHERE id=1').generation;
        if (generation === args.knownGeneration) result = { generation, unchanged: true };
        else {
          recoverRestore();
          result = { ...list(), generation };
          if (args.checked || args.knownGeneration !== undefined)
            result.workingVersions = await workingVersions(!args.checked);
        }
      } else if (op === 'workingVersions') result = await workingVersions(args.force === true);
      else if (op === 'resume') {
        const pending = one(
          "SELECT id FROM requests WHERE (reviewed IS NULL OR reviewed<>outcome) AND (phase<>'open' OR report IS NOT NULL) AND (outcome<>base OR report IS NOT NULL) ORDER BY stamp DESC,rowid DESC LIMIT 1",
        );
        if (pending) {
          const row = request(pending.id);
          result = { ...row, count: differences(row.base, row.outcome).length };
        } else result = null;
      } else if (op === 'request') result = request(args.id);
      else if (op === 'recordEdit') result = recordEdit(args);
      else if (op === 'diff') result = comparison(args);
      else if (op === 'reasonSites') result = optionalSites(args);
      else if (op === 'media') result = versionMedia(args.version, args.file);
      else if (op === 'workingMedia') {
        const head = latest();
        result = versionMedia(head.id, args.file)?.hash === args.hash ? head.id : null;
      } else if (op === 'mediaPart') {
        if (
          !Number.isSafeInteger(args.first) ||
          args.first < 0 ||
          !Number.isSafeInteger(args.count) ||
          args.count < 1 ||
          args.count > 524288
        )
          throw Error('Invalid media range.');
        const row = one(
          'SELECT substr(data,?,?) AS part FROM blobs WHERE hash=?',
          args.first + 1,
          args.count,
          args.hash,
        );
        if (!row || row.part.length !== args.count) throw Error('The saved media is incomplete.');
        result = row.part;
      } else if (op === 'restore') result = restore(args);
      else if (op === 'reviewed')
        result = transaction(() => {
          const r = request(args.id);
          if (args.version !== r.outcome)
            throw Error('This request has a newer version. Review it before marking it reviewed.');
          if (r.reviewed !== r.outcome) {
            run('UPDATE requests SET reviewed=? WHERE id=?', r.outcome, r.id);
            run('UPDATE clock SET generation=generation+1 WHERE id=1');
          }
          return request(r.id);
        });
      else if (op === 'close') {
        transaction(() => {
          run("UPDATE requests SET phase='interrupted' WHERE owner=? AND phase='open'", owner);
          run('UPDATE clock SET generation=generation+1 WHERE id=1');
        });
        db.close();
        parentPort.postMessage({ id, result: {} });
        parentPort.close();
        return;
      } else throw Error('Unknown version operation.');
      parentPort.postMessage({ id, result });
    } catch (e) {
      parentPort.postMessage({ id, error: e.message });
    }
  });
});
