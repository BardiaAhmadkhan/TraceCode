import { readFile } from 'node:fs/promises';
import path from 'node:path';
const field = (text, key) => new RegExp('(?:^|\\s)' + key + '="([^"]*)"').exec(text)?.[1];
export async function inspectScene(snapshot, dir, project) {
  const scenes = [...snapshot.files.keys()].filter(
    (n) => (!dir || n.startsWith(dir + '/')) && n.endsWith('.tscn'),
  );
  const value = /^run\/main_scene\s*=\s*"([^"]+)"/m.exec(project)?.[1];
  const resource = (p) => (p?.startsWith('res://') ? path.posix.join(dir, p.slice(6)) : null);
  let file = resource(value);
  if (!file && value?.startsWith('uid://')) {
    for (const s of scenes.slice(0, 150)) {
      if (snapshot.files.get(s).size > 1024 * 1024) continue;
      const text = await readFile(path.join(snapshot.root, s), 'utf8');
      if (field(text.split('\n')[0], 'uid') === value) {
        file = s;
        break;
      }
    }
  }
  if (!file || !snapshot.files.has(file) || snapshot.files.get(file).size > 2 * 1024 * 1024)
    return { file: null, nodes: [], connections: [] };
  const lines = (await readFile(path.join(snapshot.root, file), 'utf8')).split(/\r?\n/),
    resources = new Map(),
    nodes = [],
    connections = [];
  let current;
  for (const [index, line] of lines.entries()) {
    if (line.startsWith('[ext_resource ')) {
      resources.set(field(line, 'id'), resource(field(line, 'path')));
      current = null;
    } else if (line.startsWith('[node ')) {
      const name = field(line, 'name'),
        parent = field(line, 'parent');
      if (!name) continue;
      current = {
        name,
        type: field(line, 'type') ?? 'Instance',
        path: parent === undefined ? '.' : parent === '.' ? name : parent + '/' + name,
        line: index + 1,
      };
      nodes.push(current);
    } else if (/^script\s*=\s*ExtResource\(/.test(line) && current) {
      const ref = /ExtResource\(\s*"([^"]+)"/.exec(line)?.[1];
      const f = resources.get(ref);
      if (f && snapshot.files.has(f)) current.script = f;
    } else if (line.startsWith('[connection ')) {
      connections.push({
        signal: field(line, 'signal'),
        from: field(line, 'from'),
        to: field(line, 'to'),
        method: field(line, 'method'),
        line: index + 1,
      });
      current = null;
    } else if (line.startsWith('[')) current = null;
  }
  return {
    file,
    nodes: nodes.slice(0, 600),
    connections: connections.slice(0, 600),
    nodeCount: nodes.length,
    connectionCount: connections.length,
  };
}
export async function godotRecipe(version, arch, signal) {
  if (!/^4\.\d+(?:\.\d+)?$/.test(version)) throw new Error('Unsupported Godot release.');
  const cpu =
    arch === 'x86_64' || arch === 'amd64'
      ? 'x86_64'
      : arch === 'aarch64' || arch === 'arm64'
        ? 'arm64'
        : null;
  if (!cpu) throw new Error('No official Godot binary for sandbox architecture ' + arch);
  const base = 'https://github.com/godotengine/godot-builds/releases/download/' + version + '-stable/',
    name = 'Godot_v' + version + '-stable_linux.' + cpu + '.zip';
  const res = await fetch(base + 'SHA512-SUMS.txt', {
    signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
  });
  if (!res.ok) throw new Error('Godot ' + version + ' release checksums are unavailable.');
  const match = (await res.text())
    .split(/\r?\n/)
    .map((l) => l.trim().split(/\s+\*?/))
    .find(([, f]) => f === name);
  if (!match || !/^([a-f0-9]{128})$/.test(match[0]))
    throw new Error('The Godot release does not publish a matching Linux checksum.');
  return (
    'FROM debian:bookworm-slim\nRUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates curl unzip xvfb xdotool ffmpeg libgl1-mesa-dri libgl1 libx11-6 libxcursor1 libxi6 libxinerama1 libxrandr2 libasound2 libpulse0 libfontconfig1 libdbus-1-3 && rm -rf /var/lib/apt/lists/*\nRUN curl -fL --retry 2 ' +
    base +
    name +
    ' -o /tmp/godot.zip && echo "' +
    match[0] +
    '  /tmp/godot.zip" | sha512sum -c - && unzip -p /tmp/godot.zip ' +
    name.slice(0, -4) +
    ' > /usr/local/bin/godot && chmod 755 /usr/local/bin/godot && rm /tmp/godot.zip\n'
  );
}
