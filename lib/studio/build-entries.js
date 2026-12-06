import path from 'node:path';
const posix = path.posix;
const inside = (rel) => rel !== '..' && !rel.startsWith('../') && !posix.isAbsolute(rel);
export async function buildEntries(targets, read, files) {
  const byFile = new Map();
  for (const t of targets) {
    for (const file of new Set([t.entry, t.programFile].filter(Boolean))) {
      if (!byFile.has(file)) byFile.set(file, []);
      byFile.get(file).push(t);
    }
  }
  for (const build of targets) {
    if (files.get(build.entry)?.size > 2 * 1024 * 1024) continue;
    if (build.cmake && !build.blocked) {
      const source = (await read(build.entry))
        .replace(/#\[(=*)\[[\s\S]*?\]\1\]/g, '')
        .replace(/#[^\r\n]*/g, '');
      for (const command of source.matchAll(/\b(add_executable|add_subdirectory)\s*\(([^()]*)\)/gi)) {
        const values = (command[2].match(/"[^"]*"|[^\s"]+/g) ?? []).map((v) => v.replace(/^"|"$/g, ''));
        const sources =
          command[1].toLowerCase() === 'add_subdirectory'
            ? [values[0] && posix.join(values[0], 'CMakeLists.txt')]
            : values.slice(1);
        for (const source of sources) {
          if (!source || !inside(source) || /[$;<>]/.test(source)) continue;
          const file = posix.normalize(posix.join(build.dir, source));
          for (const t of byFile.get(file) ?? [])
            if (t !== build && (t.cmake || t.programFile === file)) t.buildMember = true;
        }
      }
    }
    if (build.blocked && /\.sln$/i.test(build.entry)) {
      const source = await read(build.entry);
      for (const m of source.matchAll(
        /^\s*Project\("[^"]+"\)\s*=\s*"[^"]+"\s*,\s*"([^"]+\.csproj)"/gim,
      )) {
        const rel = m[1].replaceAll('\\', '/');
        if (
          inside(rel) &&
          byFile.get(posix.join(build.dir, rel))?.some((t) => !t.blocked && t.adapter === 'oci')
        ) {
          build.buildMember = true;
          break;
        }
      }
    }
  }
}
export async function builtProgram(session, artifacts) {
  if (!artifacts.length) throw Error('CMake produced no executable targets.');
  const names = new Set(artifacts.map((a) => a.name));
  if (names.size !== artifacts.length) throw Error('CMake reported duplicate executable names.');
  session.executables = [...names];
  let chosen = artifacts.find((a) => a.name === session.executable);
  if (!chosen && artifacts.length === 1 && !session.executable) chosen = artifacts[0];
  if (!chosen) {
    session.signal.throwIfAborted();
    chosen = await new Promise((resolve, reject) => {
      const abort = () => {
        delete session.chooseProgram;
        reject(session.signal.reason);
      };
      session.signal.addEventListener('abort', abort, { once: true });
      session.chooseProgram = (name) => {
        const artifact = artifacts.find((a) => a.name === name);
        if (!artifact) return false;
        session.signal.removeEventListener('abort', abort);
        delete session.chooseProgram;
        session.executable = artifact.name;
        session.phase('starting');
        resolve(artifact);
        return true;
      };
      session.phase('choose-executable');
    });
  }
  session.executable = chosen.name;
  return chosen.path;
}
