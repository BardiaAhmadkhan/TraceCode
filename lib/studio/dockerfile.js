import path from 'node:path';

const ident = /^[A-Za-z_]\w*$/;
const stageName = /^[a-z][a-z0-9_.-]*$/i;
const nodeBase = /(?:^|\/)(?:node(?=[:@]|$)|nodejs\d*(?:-debian\d+)?(?=[:@]|$))/i;
const metadata = new Set(['LABEL', 'USER', 'STOPSIGNAL', 'HEALTHCHECK', 'MAINTAINER']);
const posix = path.posix;

// Tokenize only Docker's literal word and variable forms. Unknown expansions remain
// unknown even when the workstation happens to define a variable of the same name.
export function dockerWords(text, vars, escape = '\\') {
  const words = [];
  let word = '',
    quote = '',
    started = false,
    known = true;
  function finish() {
    if (started) words.push(known ? word : null);
    word = '';
    started = false;
    known = true;
  }
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (!quote && /\s/.test(c)) {
      finish();
      continue;
    }
    started = true;
    if (c === quote) {
      quote = '';
      continue;
    }
    if (!quote && (c === '"' || c === "'")) {
      quote = c;
      continue;
    }
    if (c === escape && quote !== "'") {
      if (++i >= text.length) return null;
      word += text[i];
      continue;
    }
    if (c === '$' && quote !== "'" && vars) {
      const rest = text.slice(i + 1),
        m = /^(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/.exec(rest);
      if (!m) {
        known = false;
        continue;
      }
      const value = vars.get(m[1] ?? m[2]);
      if (typeof value !== 'string') known = false;
      else if (word.length + value.length > 16384) known = false;
      else word += value;
      i += m[0].length;
    } else word += c;
  }
  if (quote) return null;
  finish();
  return words;
}
function heredocs(text, escape) {
  if (!text.includes('<<')) return [];
  const ends = [];
  let q = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === escape && q !== "'") {
      i++;
      continue;
    }
    if (q) {
      if (c === q) q = '';
      continue;
    }
    if (c === "'" || c === '"') {
      q = c;
      continue;
    }
    if (!text.startsWith('<<', i)) continue;
    const m = /^<<(-?)\s*(['"]?)([A-Za-z0-9_.-]+)\2(?=$|[\s;&|])/.exec(text.slice(i));
    if (!m) return null;
    ends.push({ tabs: !!m[1], end: m[3] });
    i += m[0].length - 1;
  }
  return ends;
}
export function parseDockerfile(text) {
  const stages = [],
    globals = [];
  let current,
    escape = '\\',
    directives = true,
    custom = false,
    rows = 0;
  const invalid = () => ({ stages: [], globals: [], escape, complete: false });
  if (text.length > 2 * 1024 * 1024) return invalid();
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    if (directives) {
      const directive = /^\s*#\s*(syntax|escape|check)\s*=\s*(.*?)\s*$/i.exec(line);
      if (directive) {
        if (
          directive[1].toLowerCase() === 'syntax' &&
          !/^(?:(?:docker\.io\/)?docker\/dockerfile)(?=[:@]|$)/i.test(directive[2])
        )
          custom = true;
        if (
          directive[1].toLowerCase() === 'escape' &&
          ['\\', String.fromCharCode(96)].includes(directive[2])
        )
          escape = directive[2];
        continue;
      }
      directives = false;
    }
    if (/^\s*(?:#|$)/.test(line)) continue;
    const number = i + 1;
    while (line.trimEnd().endsWith(escape) && i + 1 < lines.length) {
      const part = line.trimEnd().slice(0, -1);
      do {
        i++;
      } while (i < lines.length && /^\s*(?:#|$)/.test(lines[i]));
      line = part + (lines[i] ?? '');
    }
    const m = /^\s*([a-z]+)(?:\s+([\s\S]*?))?\s*$/i.exec(line);
    if (!m || ++rows > 8192) return invalid();
    const op = m[1].toUpperCase(),
      arg = m[2] ?? '';
    const ends = ['RUN', 'COPY', 'ADD'].includes(op) ? heredocs(arg, escape) : [];
    if (!ends) return invalid();
    for (const h of ends) {
      do {
        i++;
      } while (i < lines.length && (h.tabs ? lines[i].replace(/^\t+/, '') : lines[i]) !== h.end);
      if (i >= lines.length) return invalid();
    }
    const row = { op, arg, line: number, heredoc: !!ends.length };
    if (op === 'FROM') {
      const from = /^(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?$/i.exec(arg);
      if (!from || stages.length >= 128 || (from[2] && !stageName.test(from[2]))) return invalid();
      current = { from: from[1], name: from[2]?.toLowerCase(), line: number, rows: [] };
      stages.push(current);
    } else if (current) current.rows.push(row);
    else if (op === 'ARG') globals.push(row);
    else return invalid();
  }
  return { stages, globals, escape, custom, complete: !!stages.length };
}
function argument(row, args, values, inherited, escape, scope = values) {
  const at = row.arg.indexOf('='),
    key = (at < 0 ? row.arg : row.arg.slice(0, at)).trim();
  if (!ident.test(key)) return;
  if (Object.hasOwn(args, key)) {
    values.set(key, String(args[key]));
    return;
  }
  if (at >= 0) {
    const v = dockerWords(row.arg.slice(at + 1), scope, escape);
    values.set(key, v?.length === 0 ? '' : v?.length === 1 ? v[0] : null);
  } else if (!values.has(key)) values.set(key, inherited.get(key) ?? null);
}
const absolute = (name, cwd) =>
  typeof name === 'string' && !/[\0\r\n]/.test(name) && (name.startsWith('/') || cwd)
    ? posix.resolve(cwd ?? '/', name)
    : null;
function commandForm(arg) {
  if (!arg.startsWith('[')) return { shell: arg };
  try {
    const v = JSON.parse(arg);
    if (Array.isArray(v) && v.every((s) => typeof s === 'string')) return { argv: v };
  } catch {}
  return null;
}
function copyRule(row, vars, cwd, escape) {
  let arg = row.arg,
    from = null,
    uncertain = row.op === 'ADD' || row.heredoc;
  for (let m; (m = /^--([a-z-]+)(?:=(\S+))?\s+/i.exec(arg));) {
    const flag = m[1].toLowerCase();
    if (flag === 'from') from = m[2] ?? '';
    else if (!['chown', 'chmod', 'link'].includes(flag)) uncertain = true;
    arg = arg.slice(m[0].length);
  }
  let list;
  if (arg.startsWith('[')) {
    const v = commandForm(arg)?.argv;
    list = v?.map((s) => (s.includes('$') ? null : s));
  } else list = dockerWords(arg, vars, escape);
  if (!list || list.length < 2) return { kind: 'barrier' };
  const dest = list.at(-1),
    to = absolute(dest, cwd);
  if (!to) return { kind: 'barrier' };
  const sources = list.slice(0, -1);
  return {
    kind: 'copy',
    from,
    sources,
    to,
    directory: dest.endsWith('/') || dest === '.' || dest === '..' || sources.length > 1,
    uncertain,
    line: row.line,
  };
}
const portOf = (v) =>
  /^\d{1,5}$/.test(v ?? '') && Number(v) > 0 && Number(v) <= 65535 && Number(v) !== 4318
    ? Number(v)
    : null;
// A custom frontend owns its instruction semantics. Retain the historical literal
// FROM/EXPOSE launch hints, without attributing a document or evaluating its commands.
function literalImageHints(parsed, selected) {
  const names = new Map(),
    stages = [];
  for (const spec of parsed.stages) {
    const parent = names.get(spec.from.toLowerCase()),
      ports = new Map(parent?.ports);
    for (const row of spec.rows)
      if (row.op === 'EXPOSE') {
        for (const item of row.arg.split(/\s+/)) {
          const port = portOf(/^(\d+)(?:\/tcp)?$/i.exec(item)?.[1]);
          if (port) ports.set(port, { port, line: row.line });
        }
      }
    const m = {
      opaque: true,
      index: stages.length,
      name: spec.name,
      line: spec.line,
      image: parent?.image ?? spec.from,
      ports,
      writes: [{ kind: 'barrier' }],
      node: parent?.node ?? nodeBase.test(spec.from),
    };
    stages.push(m);
    if (spec.name) names.set(spec.name, m);
  }
  return {
    stage: selected ? names.get(String(selected).toLowerCase()) : stages.at(-1),
    anyNode: stages.some((m) => m.node),
    bases: parsed.stages.map((s) => ({ value: s.from, line: s.line })),
    missingTarget: false,
  };
}
export function interpretDockerfile(parsed, args = {}, selected) {
  if (parsed.custom) return literalImageHints(parsed, selected);
  const { stages, escape } = parsed,
    global = new Map(),
    models = [],
    named = new Map();
  for (const row of parsed.globals) argument(row, args, global, new Map(), escape);
  let duplicate = false;
  for (const spec of stages) {
    const base = dockerWords(spec.from, global, escape)?.[0],
      parent = named.get(base?.toLowerCase());
    const image = parent?.image ?? base,
      env = new Map(parent?.env),
      vars = new Map(parent?.vars);
    const target = {
      name: spec.name,
      index: models.length,
      parent,
      image,
      base,
      line: spec.line,
      env,
      vars,
      cwd: parent?.triggers ? null : (parent?.cwd ?? (image === 'scratch' ? '/' : null)),
      cmd: parent?.cmd,
      entrypoint: parent?.entrypoint,
      mountRefs: [],
      ports: new Map(parent?.triggers ? [] : parent?.ports),
      writes: parent?.triggers ? [{ kind: 'barrier' }] : [],
      deps: new Set(),
      node: !!image && nodeBase.test(image),
      triggers: false,
      shellKnown: parent?.shellKnown ?? true,
    };
    if (parent?.triggers) {
      env.clear();
      vars.clear();
      target.cmd = null;
      target.entrypoint = null;
    }
    if (parent) target.deps.add(parent.index);
    let localCmd = false;
    for (const row of spec.rows) {
      const values = { get: (key) => (env.has(key) ? env.get(key) : vars.get(key)) };
      switch (row.op) {
        case 'ARG':
          argument(row, args, vars, global, escape, values);
          break;
        case 'ENV': {
          const parts = dockerWords(row.arg, values, escape);
          if (!parts) break;
          if (parts[0] && !parts[0].includes('=') && ident.test(parts[0])) {
            env.set(parts[0], parts.slice(1).includes(null) ? null : parts.slice(1).join(' '));
            break;
          }
          // Preserve the name even when its value cannot be resolved.
          const names = dockerWords(row.arg, null, escape) ?? [];
          for (const [i, raw] of names.entries()) {
            const k = raw?.split('=')[0];
            if (!ident.test(k ?? '') || !raw.includes('=')) continue;
            env.set(k, parts[i]?.startsWith(k + '=') ? parts[i].slice(k.length + 1) : null);
          }
          break;
        }
        case 'WORKDIR': {
          const value = dockerWords(row.arg, values, escape);
          target.cwd = value?.length === 1 ? absolute(value[0], target.cwd) : null;
          if (target.cwd) target.writes.push({ kind: 'dir', to: target.cwd });
          break;
        }
        case 'EXPOSE':
          for (const v of dockerWords(row.arg, values, escape) ?? []) {
            const m = /^(\d+)(?:\/tcp)?$/i.exec(v ?? ''),
              port = portOf(m?.[1]);
            if (port) target.ports.set(port, { port, line: row.line });
          }
          break;
        case 'RUN': {
          for (const flag of row.arg.match(/^(?:--\S+\s+)*/)?.[0].split(/\s+/) ?? []) {
            if (!flag.startsWith('--mount=')) continue;
            const from = flag
              .slice(8)
              .split(',')
              .find((k) => k.startsWith('from='));
            if (from) target.mountRefs.push(from.slice(5));
          }
          target.writes.push({ kind: 'barrier' });
          break;
        }
        case 'COPY':
        case 'ADD':
          target.writes.push(copyRule(row, values, target.cwd, escape));
          break;
        case 'CMD':
          target.cmd = { ...commandForm(row.arg), line: row.line };
          localCmd = true;
          break;
        case 'ENTRYPOINT':
          target.entrypoint = { ...commandForm(row.arg), line: row.line };
          if (!localCmd) target.cmd = null;
          break;
        case 'SHELL': {
          const v = commandForm(row.arg)?.argv;
          target.shellKnown = !!(v?.length === 2 && ['/bin/sh', 'sh'].includes(v[0]) && v[1] === '-c');
          break;
        }
        case 'ONBUILD':
          target.triggers = true;
          break;
        default:
          if (!metadata.has(row.op)) target.writes.push({ kind: 'barrier' });
      }
    }
    if (spec.name) {
      if (named.has(spec.name)) duplicate = true;
      named.set(spec.name, target);
    }
    models.push(target);
  }
  const stage = selected ? named.get(String(selected).toLowerCase()) : models.at(-1);
  function reference(ref) {
    return /^\d+$/.test(ref) ? models[Number(ref)] : named.get(ref.toLowerCase());
  }
  for (const m of models)
    for (const op of m.writes)
      if (op.kind === 'copy' && op.from) {
        const source = reference(op.from);
        if (source) m.deps.add(source.index);
      }
  for (const m of models)
    for (const ref of m.mountRefs) {
      const dependency = reference(ref);
      if (dependency) m.deps.add(dependency.index);
    }
  const reachable = new Set(),
    pending = stage ? [stage] : [];
  while (pending.length) {
    const s = pending.pop();
    if (reachable.has(s.index)) continue;
    reachable.add(s.index);
    for (const i of s.deps) pending.push(models[i]);
  }
  return {
    stage: duplicate ? undefined : stage,
    reference,
    anyNode: !duplicate && models.some((s) => s.node && reachable.has(s.index)),
    bases: models
      .filter((s) => !s.parent && reachable.has(s.index))
      .map((s) => ({ value: s.image ?? stages[s.index].from, line: s.line })),
    missingTarget: !!selected && parsed.complete && !duplicate && !stage,
  };
}
export function imagePorts(recipe, file) {
  const { stage } = interpretDockerfile(parseDockerfile(recipe));
  return Array.from(stage?.ports.values() ?? [], (v) => ({
    ...v,
    source: file,
    kind: 'Final image EXPOSE',
  }));
}
function shellInvocation(form, env, known) {
  if (!form) return null;
  if (form.argv) return form.argv;
  if (
    !known ||
    !form.shell ||
    /[;&|<>\r\n()]/.test(form.shell) ||
    form.shell.includes(String.fromCharCode(96))
  )
    return null;
  const v = dockerWords(form.shell, env);
  return v?.[0] === 'exec' ? v.slice(1) : v;
}
// These servers declare both an HTTP protocol and a document directory. Other
// programs retain their authored startup and the existing port-selection path.
export function fileServer(stage, service = {}) {
  if (!stage || stage.opaque) return null;
  // A custom base may supply a launcher that interprets CMD as its own arguments.
  const knownBase =
    /^(?:(?:docker\.io\/)?library\/)?(?:python|php|alpine|busybox|debian|ubuntu|node|scratch)(?:[:@]|$)/i.test(
      stage.image ?? '',
    );
  if (!stage.entrypoint && service.entrypoint === undefined && (!knownBase || stage.parent?.triggers))
    return null;
  const env = new Map([...stage.env, ...Object.entries(service.env ?? {})]);
  const cwd = service.workingDir ?? stage.cwd;
  const entry = service.entrypoint !== undefined ? { argv: service.entrypoint } : stage.entrypoint;
  const cmd =
    service.command !== undefined
      ? { argv: service.command }
      : service.entrypoint !== undefined
        ? null
        : stage.cmd;
  const start = shellInvocation(entry, env, stage.shellKnown),
    command = shellInvocation(cmd, env, stage.shellKnown);
  if ((entry && !start) || (cmd && !command)) return null;
  let argv = entry?.shell ? start : [...(start ?? []), ...(command ?? [])];
  if (argv.some((v) => typeof v !== 'string')) return null;
  if (['sh', '/bin/sh'].includes(argv[0]) && argv[1] === '-c' && argv.length === 3)
    argv = shellInvocation({ shell: argv[2] }, env, true);
  if (!argv?.length || argv.some((v) => typeof v !== 'string')) return null;
  const exe = posix.basename(argv[0]);
  let port,
    dir = cwd,
    kind;
  if (/^python(?:[23](?:\.\d+)?)?$/.test(exe) && argv[1] === '-m' && argv[2] === 'http.server') {
    kind = 'Python HTTP server';
    let specified = false;
    for (let i = 3; i < argv.length; i++) {
      const arg = argv[i];
      if (['--directory', '-d'].includes(arg)) {
        if (!argv[i + 1]) return null;
        dir = absolute(argv[++i], cwd);
      } else if (arg.startsWith('--directory=')) dir = absolute(arg.slice(12), cwd);
      else if (['--bind', '-b'].includes(arg)) {
        if (!argv[++i]) return null;
      } else if (arg.startsWith('--bind=')) continue;
      else if (!specified && portOf(arg)) {
        port = portOf(arg);
        specified = true;
      } else return null;
    }
    port ??= 8000;
  } else if (exe === 'php') {
    kind = 'PHP development server';
    for (let i = 1; i < argv.length; i++) {
      if (argv[i] === '-S') {
        const addr = argv[++i];
        port = portOf(/^(?:[\w.-]+|\[[\w:]+\]):(\d+)$/.exec(addr ?? '')?.[1]);
      } else if (argv[i] === '-t' && argv[i + 1]) dir = absolute(argv[++i], cwd);
      else return null;
    }
  } else if (exe === 'busybox' && argv[1] === 'httpd') {
    kind = 'BusyBox HTTP server';
    for (let i = 2; i < argv.length; i++) {
      if (argv[i] === '-p') {
        const p = argv[++i];
        port = portOf(p?.split(':').at(-1));
        if (!port) return null;
      } else if (argv[i] === '-h' && argv[i + 1]) dir = absolute(argv[++i], cwd);
      else if (!['-f', '-v', '-vv'].includes(argv[i])) return null;
    }
    port ??= 80;
  }
  return kind && port ? { kind, port, root: dir, line: cmd?.line ?? entry?.line } : null;
}

// OCI metadata supplies the inherited command only after the actual image exists.
// A numeric EXPOSE entry on its own cannot identify the protocol.
export function serverFromImageConfig(config, service) {
  const argv = (v) => v == null || (Array.isArray(v) && v.every((a) => typeof a === 'string'));
  if (!argv(config.Cmd) || !argv(config.Entrypoint)) return null;
  const env = new Map();
  for (const item of config.Env ?? []) {
    if (typeof item !== 'string') continue;
    const at = item.indexOf('=');
    if (at > 0) env.set(item.slice(0, at), item.slice(at + 1));
  }
  return fileServer(
    {
      image: service.image,
      env,
      entrypoint: { argv: config.Entrypoint ?? [] },
      cmd: { argv: config.Cmd ?? [] },
      cwd: config.WorkingDir || '/',
      shellKnown: true,
    },
    service,
  );
}
