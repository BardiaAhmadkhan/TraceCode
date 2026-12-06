import { projectPrivacy } from '../security/private-paths.js';
import path from 'node:path';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import {
  fileObjectId,
  fileStamp,
  generatedDirectories,
  inspectionLimits as limits,
} from '../studio/snapshot.js';
import { fileLimit, readText, sourceName } from './files.js';
import { projectPath } from './project-path.js';

const permitted = (name) => {
  try {
    return !!projectPath(name);
  } catch {
    return false;
  }
};

// One worker owns this catalog. Metadata avoids hashing unchanged files during discovery.
// A packet, citation or edit always verifies the actual bytes against the chosen digest.
export class WorkingSources {
  constructor(capture) {
    this.capture = capture;
    this.entries = new Map();
    this.generation = 0;
  }

  // An exact range needs the identity of its path and the directories that made
  // it eligible. Unrelated changes cannot affect that answer. Discovery still
  // takes the full stable inventory whenever any of these witnesses changed.
  knownWindows(files, revision) {
    if (
      !this.folders ||
      !this.snapshot ||
      this.snapshot.partial ||
      this.snapshot.privacyRevision !== revision ||
      projectPrivacy(this.capture.origin).revision !== revision
    )
      return false;
    const root = this.capture.origin,
      dirs = new Set();
    try {
      for (const file of files) {
        const item = this.entries.get(file);
        if (!item?.meta || !sourceName.test(file)) return false;
        const full = path.join(root, projectPath(file)),
          stat = lstatSync(full, { bigint: true });
        if (
          !stat.isFile() ||
          stat.nlink !== 1n ||
          stat.size > fileLimit ||
          path.relative(full, realpathSync.native(full)) !== ''
        )
          return false;
        // A window asks for this path's current bytes. The broker checks its digest
        // and encoding independently. Defer global reranking until discovery is requested.
        if (fileStamp(stat) !== item.key) this.needsDiscovery = true;
        let dir = path.dirname(full);
        for (;;) {
          if (dirs.has(dir)) break;
          dirs.add(dir);
          if (dir === root) break;
          if (!this.folders.has(dir)) return false;
          dir = path.dirname(dir);
        }
      }
      for (const dir of dirs)
        if (this.folders.get(dir) !== fileStamp(lstatSync(dir, { bigint: true }))) return false;
    } catch {
      return false;
    }
    return projectPrivacy(root).revision === revision;
  }
  refresh({ drafting = false, extra = [] } = {}, retry = true) {
    const privacy = projectPrivacy(this.capture.origin);
    if (
      drafting &&
      !this.needsDiscovery &&
      this.snapshot?.privacyRevision === privacy.revision &&
      this.snapshot &&
      performance.now() - this.scanned < 1500 &&
      extra.every((f) => sourceName.test(f) || this.snapshot.files.has(f))
    )
      return this.snapshot;
    const root = this.capture.origin,
      files = new Map(),
      objectIds = new Map(),
      unexamined = new Set(),
      entries = new Map(),
      requested = new Set(extra),
      folders = new Map();
    let seen = 0,
      bytes = 0,
      partial = false,
      exhausted = false;
    const walk = (folder, prefix, depth) => {
      if (depth > limits.depth) {
        partial = true;
        return;
      }
      let names;
      try {
        if (path.relative(folder, realpathSync.native(folder)) !== '') {
          partial = true;
          return;
        }
        folders.set(folder, fileStamp(lstatSync(folder, { bigint: true })));
        names = readdirSync(folder, { withFileTypes: true }).sort((a, b) =>
          a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
        );
      } catch {
        partial = true;
        return;
      }
      const generated = generatedDirectories(names);
      for (const entry of names) {
        if (++seen > limits.files * 4 || files.size >= limits.files) {
          exhausted = partial = true;
          break;
        }
        if (!permitted(entry.name) || entry.isSymbolicLink()) continue;
        const full = path.join(folder, entry.name),
          file = prefix + entry.name;
        if (privacy.hides(file)) continue;
        if (file.length > 1800) {
          partial = true;
          continue;
        }
        try {
          if (entry.isDirectory()) {
            if (
              generated.has(entry.name) ||
              this.capture.ignoredDirs?.has(file) ||
              (entry.name === 'venv' &&
                lstatSync(path.join(full, 'pyvenv.cfg'), { throwIfNoEntry: false })?.isFile())
            )
              continue;
            walk(full, file + '/', depth + 1);
            if (exhausted) break;
          } else if (entry.isFile() && (sourceName.test(file) || requested.has(file))) {
            const stat = lstatSync(full, { bigint: true });
            if (!stat.isFile() || stat.nlink !== 1n) continue;
            if (stat.size > fileLimit) {
              if (this.capture.sourceStamps?.get(file) !== fileStamp(stat)) unexamined.add(file);
              continue;
            }
            bytes += Number(stat.size);
            if (bytes > limits.bytes) {
              exhausted = partial = true;
              break;
            }
            const key = fileStamp(stat),
              stored = this.entries.get(file);
            let meta =
              stored?.key === key
                ? stored.meta
                : this.capture.sourceStamps?.get(file) === key
                  ? this.capture.files.get(file)
                  : undefined;
            if (meta === undefined) {
              try {
                const { hash, size } = readText(root, file, { singleLink: true });
                if (fileStamp(lstatSync(full, { bigint: true })) !== key) {
                  partial = true;
                  continue;
                }
                meta = { hash, size };
              } catch (e) {
                if (!/UTF-8|encoded data was not valid/i.test(e.message)) {
                  partial = true;
                  continue;
                }
                meta = null;
              }
            }
            entries.set(file, { key, meta });
            if (meta) {
              files.set(file, meta);
              const object = fileObjectId(stat);
              if (object) objectIds.set(file, object);
            }
          }
        } catch {
          partial = true;
        }
      }
    };
    walk(root, '', 0);
    // A second directory check detects additions to an already visited folder. Check
    // file identities as well: equal lengths alone do not establish a stable inventory.
    const stable = (name, key) => {
      try {
        return fileStamp(lstatSync(name, { bigint: true })) === key;
      } catch {
        return false;
      }
    };
    let changed = false;
    for (const [name, key] of folders)
      if (!stable(name, key)) {
        changed = true;
        break;
      }
    for (const [file, entry] of entries)
      if (!stable(path.join(root, file), entry.key)) {
        changed = true;
        files.delete(file);
        entries.delete(file);
      }
    if (projectPrivacy(root).revision !== privacy.revision) {
      if (retry) return this.refresh({ extra }, false);
      throw Error('Project privacy settings changed during source discovery.');
    }
    if (changed && retry) return this.refresh({ extra }, false);
    if (changed) partial = true;
    const prior = this.snapshot;
    if (
      !prior ||
      prior.privacyRevision !== privacy.revision ||
      prior.partial !== partial ||
      unexamined.size !== prior.unexamined.size ||
      [...unexamined].some((f) => !prior.unexamined.has(f)) ||
      objectIds.size !== prior.objectIds.size ||
      [...objectIds].some(([f, id]) => prior.objectIds.get(f) !== id) ||
      files.size !== prior.files.size ||
      [...files].some(([f, m]) => m.hash !== prior.files.get(f)?.hash)
    )
      this.generation++;
    this.entries = entries;
    this.needsDiscovery = false;
    this.folders = files.size >= 64 ? folders : null;
    this.scanned = performance.now();
    this.snapshot = {
      root,
      origin: root,
      files,
      partial,
      objectIds,
      unexamined,
      generation: this.generation,
      privacyRevision: privacy.revision,
    };
    return this.snapshot;
  }
}
