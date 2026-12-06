import { enableWal } from '../sqlite-journal.js';
import { useSqlEngine } from './sql-source.js';
import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { InputError } from '../otlp.js';
export function projectKey(folder) {
  return createHash('sha256')
    .update(process.platform === 'win32' ? folder.toLowerCase() : folder)
    .digest('hex');
}
export function launchChoice(run) {
  if (!run?.target) return null;
  const t = run.target;
  return {
    id: t.id,
    entry: t.entry,
    ...(run.manualChoice && { manual: true }),
    ...(t.browserBuild?.receipt && {
      browserReceipt: t.browserBuild.receipt,
      browserOutput: t.browserBuild.outputHash,
    }),
    program: t.programFile ?? null,
    kind: t.kind,
    ...(t.kind === 'Compose application' &&
      t.composition?.port && { service: t.composition.primary, port: t.composition.port }),
    dialect: t.scripts ? (t.dialect ?? null) : null,
    executable: run.executable ?? null,
  };
}
export function matchChoice(targets, choice) {
  if (!choice) return null;
  const usable = targets.filter((t) => !t.blocked && t.adapter !== 'source');
  const sameEndpoint = (t) =>
    !choice.service ||
    (t.composition?.primary === choice.service && t.composition?.port === choice.port);
  let hit = usable.find(
    (t) =>
      t.id === choice.id &&
      sameEndpoint(t) &&
      (!choice.program || t.programFile === choice.program) &&
      t.kind === choice.kind,
  );
  // A presentation-only canvas can change the display kind of the same HTML
  // file between releases. Historical selections still refer to that document.
  if (!hit && ['Browser game', 'Static website'].includes(choice.kind) && choice.entry)
    hit = usable.find((t) => t.adapter === 'static' && t.entry === choice.entry);
  if (!hit && choice.service) {
    const matches = usable.filter(
      (t) =>
        !t.composeAggregate &&
        !t.composeMember &&
        t.kind === choice.kind &&
        t.entry === choice.entry &&
        sameEndpoint(t),
    );
    if (matches.length === 1) hit = matches[0];
  }
  if (!hit && choice.program) {
    const same = usable.filter((t) => t.programFile === choice.program && t.kind === choice.kind);
    if (same.length === 1) hit = same[0];
  }
  if (!hit) return null;
  if (
    choice.dialect &&
    hit.scripts &&
    ['sqlite', 'mysql', 'postgres', 'duckdb', hit.dialect].includes(choice.dialect)
  )
    hit = useSqlEngine(hit, choice.dialect);
  return hit;
}
export class ProjectLibrary {
  constructor(folder) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path.join(folder, 'projects.sqlite'));
    try {
      this.db.exec('PRAGMA busy_timeout=4000');
      enableWal(this.db, 4000);
      this.db.exec(
        'CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY,folder TEXT NOT NULL,opened INTEGER NOT NULL,choice TEXT)',
      );
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  list() {
    return this.db
      .prepare('SELECT id,folder,opened FROM projects ORDER BY opened DESC,id LIMIT 12')
      .all()
      .map((r) => ({ ...r, name: path.basename(r.folder) }));
  }
  get(id) {
    const r = this.db.prepare('SELECT folder,choice FROM projects WHERE id=?').get(id);
    return r && { folder: r.folder, choice: r.choice && JSON.parse(r.choice) };
  }
  remember(folder, choice) {
    const id = projectKey(folder);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          'INSERT INTO projects(id,folder,opened,choice) VALUES(?,?,max(?,coalesce((SELECT max(opened)+1 FROM projects),0)),?) ON CONFLICT(id) DO UPDATE SET folder=excluded.folder,opened=excluded.opened,choice=coalesce(excluded.choice,projects.choice)',
        )
        .run(id, folder, Date.now(), choice ? JSON.stringify(choice) : null);
      this.db.exec(
        'DELETE FROM projects WHERE id NOT IN (SELECT id FROM projects ORDER BY opened DESC,id LIMIT 12); COMMIT',
      );
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  forget(id) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new InputError('Choose a recent project.');
    this.db.prepare('DELETE FROM projects WHERE id=?').run(id);
  }
  close() {
    this.db.close();
  }
}
