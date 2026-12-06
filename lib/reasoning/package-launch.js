import path from 'node:path';
import { portableStartup, capturedTypes } from './portable-start.js';
import { readFile } from 'node:fs/promises';
import { parse as parseYaml } from 'yaml';
import semver from 'semver';
import ts from 'typescript';
import { dependencyComponents } from './dependency-components.js';
import { shellShape } from '../coding/command-shape.js';
const posix = path.posix;
const join = (dir, name) => (dir ? dir + '/' + name : name);
const parent = (dir) => {
  const p = posix.dirname(dir);
  return p === '.' ? '' : p;
};
const safeName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;
const outside = (p) =>
  p === '..' || p.startsWith('../') || posix.isAbsolute(p) || /[\\:\x00-\x1f]/.test(p);
const object = (x) => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});

function entryFiles(manifest, subpath, mode, generatedOnly = true) {
  const paths = new Set();
  function select(value, depth, pattern = '') {
    if (depth > 10 || paths.size >= 64) return;
    if (typeof value === 'string') {
      const name = posix.normalize(value.replace(/^\.\//, '').replaceAll('*', pattern));
      if (!outside(name)) paths.add(name);
    } else if (Array.isArray(value)) {
      for (const alternative of value) select(alternative, depth + 1, pattern);
    } else
      for (const [key, branch] of Object.entries(object(value))) {
        if (!['node', 'import', 'require', 'default', 'browser'].includes(key)) continue;
        if (mode !== 'bundled' && !['node', mode, 'default'].includes(key)) continue;
        select(branch, depth + 1, pattern);
        if (mode !== 'bundled') break;
      }
  }
  if (manifest.exports) {
    const map = object(manifest.exports);
    if (Object.keys(map).some((k) => k.startsWith('.'))) {
      if (Object.hasOwn(map, subpath)) select(map[subpath], 0);
      else {
        const pattern = Object.keys(map)
          .filter((k) => k.split('*').length === 2)
          .map((k) => ({ k, parts: k.split('*') }))
          .filter(
            ({ parts: [a, b] }) =>
              subpath.startsWith(a) && subpath.endsWith(b) && subpath.length > a.length + b.length,
          )
          .sort((a, b) => b.parts[0].length - a.parts[0].length || b.k.length - a.k.length)[0];
        if (pattern) {
          const [a, b] = pattern.parts;
          select(map[pattern.k], 0, subpath.slice(a.length, subpath.length - b.length));
        }
      }
    } else if (subpath === '.') select(manifest.exports, 0);
  } else if (subpath === '.') {
    select(manifest.main, 0);
    if (mode === 'bundled') select(manifest.module, 0);
  }
  const result = [...paths].sort();
  if (!generatedOnly) return result;
  return result.every(
    (name) =>
      /^(?:dist|build|out|lib|output)\//.test(name) &&
      !name.includes('*') &&
      /\.(?:[cm]?js|node|jsx)$/i.test(name),
  )
    ? result
    : [];
}
function packageImports(text, file) {
  const names = new Map();
  const remember = (specifier, mode) => names.set(mode + ' ' + specifier, { specifier, mode });
  const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  function visit(n) {
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
      const clause = n.importClause;
      const bound = clause?.namedBindings?.elements ?? n.exportClause?.elements;
      if (
        !n.isTypeOnly &&
        !clause?.isTypeOnly &&
        !(bound?.length && !clause?.name && bound.every((e) => e.isTypeOnly)) &&
        n.moduleSpecifier &&
        ts.isStringLiteral(n.moduleSpecifier)
      )
        remember(
          n.moduleSpecifier.text,
          /\.[cm]?[jt]sx?$/.test(file) && !/[jt]sx$|\.ts$/.test(file) ? 'import' : 'bundled',
        );
    } else if (
      ts.isCallExpression(n) &&
      (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(n.expression) && n.expression.text === 'require')) &&
      n.arguments.length === 1 &&
      ts.isStringLiteral(n.arguments[0])
    )
      remember(n.arguments[0].text, ts.isIdentifier(n.expression) ? 'require' : 'import');
    ts.forEachChild(n, visit);
  }
  visit(ast);
  return names;
}

// Resolve only literal configuration objects and unambiguous local constants.
// A plug-in, spread, computed property or conditional can replace an output path.
function previewOutput(code, file, program) {
  const ast = ts.createSourceFile(file, code, ts.ScriptTarget.Latest),
    declarations = new Map();
  let config;
  if (ast.parseDiagnostics.length) return null;
  for (const statement of ast.statements) {
    if (ts.isVariableStatement(statement) && statement.declarationList.flags & ts.NodeFlags.Const) {
      for (const d of statement.declarationList.declarations)
        if (ts.isIdentifier(d.name)) declarations.set(d.name.text, d.initializer);
      continue;
    }
    if (
      ts.isImportDeclaration(statement) ||
      ts.isInterfaceDeclaration(statement) ||
      ts.isTypeAliasDeclaration(statement) ||
      ts.isEmptyStatement(statement)
    )
      continue;
    if (ts.isExpressionStatement(statement) && ts.isStringLiteral(statement.expression)) continue;
    if (ts.isExportAssignment(statement)) {
      config = statement.expression;
      continue;
    }
    if (ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression)) {
      const e = statement.expression;
      if (
        e.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isPropertyAccessExpression(e.left) &&
        ts.isIdentifier(e.left.expression) &&
        e.left.expression.text === 'module' &&
        e.left.name.text === 'exports'
      )
        config = e.right;
      else return null;
      continue;
    }
    return null;
  }
  function unwrap(v, depth = 0) {
    if (!v || depth > 12) return null;
    if (ts.isIdentifier(v)) return unwrap(declarations.get(v.text), depth + 1);
    if (ts.isAsExpression(v) || ts.isSatisfiesExpression(v) || ts.isParenthesizedExpression(v))
      return unwrap(v.expression, depth + 1);
    if (
      program === 'vite' &&
      ts.isCallExpression(v) &&
      ts.isIdentifier(v.expression) &&
      v.expression.text === 'defineConfig' &&
      v.arguments.length === 1
    )
      return unwrap(v.arguments[0], depth + 1);
    return v;
  }
  const root = unwrap(config);
  if (!root || !ts.isObjectLiteralExpression(root)) return null;
  function property(obj, key) {
    let value;
    for (const p of obj.properties) {
      if (!p.name || ts.isComputedPropertyName(p.name)) return null;
      if (p.name.text === key) {
        if (!ts.isPropertyAssignment(p) || value !== undefined) return null;
        value = unwrap(p.initializer);
      }
    }
    return value;
  }
  let value;
  if (program === 'next') value = property(root, 'distDir');
  else {
    if (property(root, 'root') !== undefined) return null;
    const build = property(root, 'build');
    if (build === undefined) return '';
    if (!build || !ts.isObjectLiteralExpression(build)) return null;
    value = property(build, 'outDir');
  }
  if (value === undefined) return '';
  if (
    !value ||
    !ts.isStringLiteralLike(value) ||
    !value.text ||
    outside(value.text) ||
    value.text.split('/').includes('..')
  )
    return null;
  return posix.normalize(value.text);
}

function literalSteps(code) {
  if (typeof code !== 'string' || code.length > 8192) return null;
  const shape = shellShape(code);
  if (
    shape.unsupported ||
    shape.uncertain ||
    shape.redirects.length ||
    shape.steps.some((s) => !['', '&&', ';', '\n'].includes(s.join))
  )
    return null;
  return shape.steps.map((s) => {
    let words = [...s.words];
    if (words[0] === 'cross-env' || words[0] === 'env') words = words.slice(1);
    while (/^[A-Za-z_]\w*=/.test(words[0] ?? '')) words.shift();
    return words;
  });
}

// Follow literal, same-package script aliases only. The original manager runs
// scripts (including their pre/post hooks) inside the disconnected guest.
function launchEvidence(manifest, script) {
  const seen = new Set(),
    steps = [],
    hooks = manifest.scripts ?? {};
  let hasHooks = false;
  function visit(name, depth) {
    if (depth > 12 || steps.length > 48 || seen.has(name)) return false;
    const commands = literalSteps(hooks[name]);
    if (!commands?.length) return false;
    hasHooks ||= !!hooks['pre' + name];
    seen.add(name);
    for (const words of commands) {
      if (['npm', 'pnpm', 'yarn'].includes(words[0]) && words[1] === 'run' && words.length === 3) {
        if (!visit(words[2], depth + 1)) return false;
      } else steps.push(words);
    }
    seen.delete(name);
    return steps.length <= 48;
  }
  if (!visit(script, 0)) return { steps: [], managed: true };
  return {
    steps,
    managed:
      hasHooks ||
      steps.length !== 1 ||
      steps.some(([word]) =>
        ['turbo', 'nx', 'concurrently', 'npm-run-all', 'run-p', 'lerna'].includes(word),
      ),
  };
}

function workspaceInvocation(words) {
  if (!words) return null;
  const [program, ...tokens] = words,
    rest = [...tokens];
  let ref;
  if (program === 'yarn' && rest[0] === 'workspace') {
    ref = rest[1];
    rest.splice(0, 2);
  } else if (['npm', 'pnpm'].includes(program)) {
    const flags = program === 'npm' ? ['--workspace', '-w'] : ['--filter', '-F'];
    const index = rest.findIndex((v) => flags.some((k) => v === k || v.startsWith(k + '=')));
    if (index < 0) return null;
    if (rest[index].includes('=')) {
      ref = rest[index].split('=').slice(1).join('=');
      rest.splice(index, 1);
    } else {
      ref = rest[index + 1];
      rest.splice(index, 2);
    }
  } else return null;
  if (rest[0] === 'run' || rest[0] === 'run-script') rest.shift();
  if (rest.length !== 1 || !/^[a-zA-Z0-9:_-]+$/.test(rest[0]) || !safeName.test(ref ?? '')) return null;
  return { name: ref, script: rest[0] };
}

export function packageIndex(snapshot, read) {
  const files = snapshot.files,
    units = new Map(),
    groups = new Map(),
    locks = new Map(),
    imports = new Map(),
    installScopes = new Map();
  const startupType = capturedTypes(files);
  let indexed;
  function index() {
    return (indexed ??= (async () => {
      for (const name of files.keys())
        if (posix.basename(name) === 'package.json') {
          const dir = parent(name);
          try {
            const m = JSON.parse(await read(name));
            if (m && typeof m === 'object' && !Array.isArray(m)) units.set(dir, { dir, m });
          } catch {
            /* The individual target reports an invalid manifest. */
          }
        }
      const owners = new Map();
      for (const { dir, m } of units.values()) {
        let rules = Array.isArray(m.workspaces) ? m.workspaces : m.workspaces?.packages;
        const pnpm = join(dir, 'pnpm-workspace.yaml');
        if (files.has(pnpm)) {
          try {
            rules = parseYaml(await read(pnpm))?.packages;
          } catch {
            owners.set(dir, { invalid: true });
            continue;
          }
        }
        if (Array.isArray(rules))
          owners.set(dir, { patterns: rules.filter((x) => typeof x === 'string' && x.length <= 500) });
      }
      for (const unit of units.values()) {
        let up = unit.dir,
          owner = unit.dir;
        while (up) {
          up = parent(up);
          const scope = owners.get(up);
          if (!scope) continue;
          if (scope.invalid) {
            unit.error = 'Invalid pnpm-workspace.yaml in ' + (up || 'the project root') + '.';
            break;
          }
          const rel = posix.relative(up || '.', unit.dir);
          if (
            scope.patterns.some(
              (p) => !p.startsWith('!') && posix.matchesGlob(rel, p.replace(/^\.\//, '')),
            ) &&
            !scope.patterns.some(
              (p) => p.startsWith('!') && posix.matchesGlob(rel, p.slice(1).replace(/^\.\//, '')),
            )
          ) {
            owner = up;
            break;
          }
        }
        unit.owner = owner;
        let group = groups.get(owner);
        if (!group) {
          group = new Map();
          groups.set(owner, group);
        }
        if (safeName.test(unit.m.name ?? '')) {
          const same = group.get(unit.m.name) ?? [];
          same.push(unit);
          group.set(unit.m.name, same);
        }
      }
    })());
  }
  const partialImports = new Set();
  let sources,
    inspectedSourceBytes = 0;
  const parsedSources = new Map();
  function resolveSource(dir, from, specifier, mode = 'bundled') {
    const base = posix.normalize(posix.join(from, specifier));
    if (outside(base) || (dir && !base.startsWith(dir + '/'))) return null;
    let owner = parent(base);
    while (owner && !units.has(owner)) owner = parent(owner);
    if (owner !== dir) return null;
    const extensions =
      mode === 'require'
        ? ['.js', '.json', '.node']
        : ['.js', '.ts', '.tsx', '.jsx', '.cjs', '.mjs', '.cts', '.mts'];
    const candidates = [base];
    const ext = posix.extname(base);
    if (!ext && mode !== 'import') {
      for (const extension of extensions) candidates.push(base + extension);
      for (const extension of extensions) candidates.push(base + '/index' + extension);
    } else if (mode === 'bundled') {
      for (const extension of { '.js': ['.ts', '.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] }[ext] ?? [])
        candidates.push(base.slice(0, -ext.length) + extension);
    }
    const resolved = candidates.find((f) => files.has(f));
    return resolved && /\.[cm]?[jt]sx?$/.test(resolved) ? resolved : null;
  }
  function librarySources(dep, subpath, mode, missing) {
    const roots = new Set();
    function add(relative) {
      if (typeof relative !== 'string' || outside(relative)) return;
      const file = resolveSource(dep.dir, dep.dir, relative);
      if (file) roots.add(file);
    }
    for (const file of entryFiles(dep.m, subpath, mode, false)) add(file);
    if (!dep.m.exports && !dep.m.main && subpath === '.') add('index');
    if (missing) {
      if (subpath === '.') add(dep.m.source);
      const build = launchEvidence(dep.m, 'build'),
        words = build.steps.at(-1);
      if (
        !build.managed &&
        ['node', 'tsx', 'ts-node'].includes(words?.[0]) &&
        words[1] &&
        !words[1].startsWith('-')
      )
        add(words[1]);
      // A conventional compiler projection is evidence only when it resolves to
      // a real source file. No package-wide scan is needed for a library.
      for (const output of entryFiles(dep.m, subpath, mode)) {
        const candidate = output.replace(/^(?:dist|build|out|lib|output)\//, 'src/');
        add(candidate);
      }
    }
    return roots;
  }
  async function importsFor(dir, entry) {
    const inventoryKey = JSON.stringify([dir, entry ?? null]);
    if (imports.has(inventoryKey)) return imports.get(inventoryKey);
    if (!entry && !sources) {
      sources = new Map();
      for (const [file, meta] of files) {
        if (
          !/\.[cm]?[jt]sx?$/.test(file) ||
          /\.d\.[cm]?ts$|\.(?:spec|test)\.[^.]+$|(?:^|\/)(?:tests?|fixtures|__tests__)\//.test(file)
        )
          continue;
        let owning = parent(file);
        while (owning && !units.has(owning)) owning = parent(owning);
        if (!units.has(owning)) continue;
        if (meta.size > 256 * 1024) {
          partialImports.add(owning);
          continue;
        }
        if (!sources.has(owning)) sources.set(owning, []);
        sources.get(owning).push(file);
      }
    }
    const found = new Map(),
      seen = new Set();
    let bytes = 0,
      count = 0;
    const pending = entry ? [entry] : (sources.get(dir) ?? []);
    const enqueued = new Set(pending);
    for (const file of pending) {
      const size = files.get(file).size;
      if (size > 256 * 1024) {
        partialImports.add(dir);
        continue;
      }
      if (
        count >= 180 ||
        bytes + size > 2 * 1024 * 1024 ||
        (!parsedSources.has(file) && inspectedSourceBytes + size > 16 * 1024 * 1024)
      ) {
        partialImports.add(dir);
        break;
      }
      count++;
      bytes += size;
      let references = parsedSources.get(file);
      if (!references) {
        inspectedSourceBytes += size;
        try {
          references = packageImports(await readFile(path.join(snapshot.root, file), 'utf8'), file);
        } catch {
          partialImports.add(dir);
          continue;
        }
        parsedSources.set(file, references);
      }
      for (const [key, ref] of references) {
        if (ref.specifier.startsWith('.')) {
          if (entry) {
            const next = resolveSource(
              dir,
              parent(file),
              ref.specifier,
              /\.[cm]?tsx?$/.test(file) ? 'bundled' : ref.mode,
            );
            if (next && !enqueued.has(next)) {
              enqueued.add(next);
              pending.push(next);
            }
          }
          continue;
        }
        if (seen.has(key)) continue;
        seen.add(key);
        const name = ref.specifier
          .split('/')
          .slice(0, ref.specifier.startsWith('@') ? 2 : 1)
          .join('/');
        if (!found.has(name)) found.set(name, []);
        found.get(name).push({ ...ref, file });
      }
    }
    imports.set(inventoryKey, found);
    return found;
  }
  async function owner(dir) {
    await index();
    const unit = units.get(dir);
    if (unit?.error) throw Error(unit.error);
    return unit?.owner ?? dir;
  }
  async function npmLock(name) {
    if (!name || !name.endsWith('.json')) return null;
    if (!locks.has(name)) {
      const result = (async () => {
        if (files.get(name)?.size > 16 * 1024 * 1024) return null;
        try {
          const data = JSON.parse(await readFile(path.join(snapshot.root, name), 'utf8'));
          return data.lockfileVersion >= 2 &&
            data.packages &&
            typeof data.packages === 'object' &&
            Object.keys(data.packages).length <= 60000
            ? data.packages
            : null;
        } catch {
          return null;
        }
      })();
      if (locks.size >= 4) locks.delete(locks.keys().next().value);
      locks.set(name, result);
    }
    return locks.get(name);
  }
  function locked(packages, from, name) {
    for (let dir = from; ; dir = parent(dir)) {
      const key = join(dir, 'node_modules/' + name);
      if (Object.hasOwn(packages, key)) return key;
      if (!dir) return null;
    }
  }
  async function installInputs(root, lock) {
    if (!lock || !/\/?(?:package-lock|npm-shrinkwrap)\.json$/.test(lock)) return null;
    if (installScopes.has(lock)) return installScopes.get(lock);
    const data = await npmLock(lock);
    if (!data || !Object.hasOwn(data, '')) return null;
    const dirs = new Set([root]);
    for (const u of units.values()) if (u.owner === root) dirs.add(u.dir);
    for (const row of Object.values(data)) {
      if (!row?.link) {
        if (
          typeof row?.resolved === 'string' &&
          row.resolved.startsWith('file:') &&
          !/\.tgz$/i.test(row.resolved)
        )
          return null;
        continue;
      }
      if (typeof row.resolved !== 'string') return null;
      const relative = posix.normalize(row.resolved);
      if (outside(relative)) return null;
      dirs.add(join(root, relative));
    }
    const selected = new Set();
    for (const dir of dirs)
      for (const name of [
        'package.json',
        'package-lock.json',
        'npm-shrinkwrap.json',
        'pnpm-workspace.yaml',
        'pnpm-lock.yaml',
        'yarn.lock',
      ]) {
        const f = join(dir, name);
        if (files.has(f)) selected.add(f);
      }
    installScopes.set(lock, selected);
    return selected;
  }
  async function analyze(dir, lock, script, tool) {
    await index();
    let unit = units.get(dir);
    const originDir = dir,
      selectedScript = script,
      root = unit.owner,
      group = groups.get(root);
    const packages = await npmLock(lock);
    const constraints = new Map(),
      external = new Set(),
      visited = new Set(),
      edges = new Map(),
      builds = [],
      notes = [];
    const records = new Map();
    let prepared,
      authored = false;
    async function effectiveSteps() {
      const declared = launchEvidence(unit.m, script);
      const compatibility = await portableStartup(snapshot, dir, unit.m, script, read, startupType);
      for (const r of compatibility?.records ?? []) records.set(r.id, r);
      prepared = compatibility?.primary;
      authored ||= Boolean(compatibility?.authored);
      return prepared ? { steps: [prepared.argv], managed: authored } : declared;
    }
    let steps = await effectiveSteps();
    const delegations = new Set();
    let delegated;
    while (!steps.managed && delegations.size < 12) {
      const call = workspaceInvocation(steps.steps[0]),
        choices = call && group.get(call.name);
      if (!call || choices?.length !== 1 || !Object.hasOwn(object(choices[0].m.scripts), call.script))
        break;
      const identity = choices[0].dir + '#' + call.script;
      if (delegations.has(identity)) {
        steps = { steps: [], managed: true };
        break;
      }
      delegations.add(identity);
      unit = choices[0];
      dir = unit.dir;
      script = call.script;
      delegated = { directory: dir, script, source: join(dir, 'package.json') };
      steps = await effectiveSteps();
    }
    let partial = false;
    function engine(range, file) {
      if (
        typeof range !== 'string' ||
        range.length > 256 ||
        !semver.validRange(range) ||
        semver.validRange(range) === '*'
      )
        return;
      const norm = semver.validRange(range);
      if (!constraints.has(norm)) constraints.set(norm, { value: range, file });
    }
    function externalTree(key) {
      const pending = [key];
      while (pending.length) {
        const next = pending.pop();
        if (external.has(next)) continue;
        external.add(next);
        if (external.size > 18000) {
          partial = true;
          return;
        }
        const info = packages[next];
        if (!info || info.link) continue;
        // Linux guest architecture can differ from its host. Optional and conditional
        // packages are not unconditional interpreter requirements.
        if (
          info.optional ||
          info.cpu ||
          info.libc ||
          (info.os && (!Array.isArray(info.os) || !info.os.includes('linux')))
        )
          continue;
        engine(info.engines?.node, lock + '#' + next);
        const required = { ...object(info.dependencies), ...object(info.peerDependencies) };
        for (const name of Object.keys(required)) {
          if (
            !safeName.test(name) ||
            Object.hasOwn(object(info.optionalDependencies), name) ||
            info.peerDependenciesMeta?.[name]?.optional
          )
            continue;
          const child = locked(packages, next, name);
          if (child && !external.has(child)) pending.push(child);
        }
      }
    }
    function member(from, name, spec, key) {
      if (typeof spec !== 'string') return null;
      if (key) {
        const row = packages[key];
        if (!row.link) return null;
        const target = typeof row.resolved === 'string' ? posix.normalize(row.resolved) : '';
        return !outside(target) ? units.get(join(root, target)) : null;
      }
      if (/^(file|link):/.test(spec)) {
        const rel = posix.normalize(posix.join(from.dir, spec.slice(spec.indexOf(':') + 1)));
        return !outside(rel) ? units.get(rel) : null;
      }
      const matches = group.get(name) ?? [];
      if (matches.length !== 1) return null;
      if (spec.startsWith('workspace:')) return matches[0];
      return semver.valid(matches[0].m.version) &&
        semver.validRange(spec) &&
        semver.satisfies(matches[0].m.version, spec)
        ? matches[0]
        : null;
    }
    function visit(u, trail) {
      if (visited.has(u.dir)) return;
      if (trail.length >= 96 || visited.size >= 2048) {
        partial = true;
        return;
      }
      visited.add(u.dir);
      edges.set(u.dir, []);
      if (u !== unit) engine(u.m.engines?.node, join(u.dir, 'package.json') + '#engines.node');
      const from = posix.relative(root || '.', u.dir || '.');
      for (const [name, spec] of Object.entries({
        ...object(u.m.devDependencies),
        ...object(u.m.dependencies),
      }).sort(([a], [b]) => a.localeCompare(b, 'en'))) {
        if (!safeName.test(name) || Object.hasOwn(object(u.m.optionalDependencies), name)) continue;
        const key = packages && locked(packages, from, name),
          dep = member(u, name, spec, key);
        if (dep && dep.owner === root) {
          edges.get(u.dir).push([name, dep]);
          visit(dep, [...trail, u]);
        } else if (key && !partial) externalTree(key);
      }
    }
    visit(unit, []);
    if (delegated) engine(unit.m.engines?.node, join(dir, 'package.json') + '#engines.node');
    const launchWords = steps.steps.at(-1) ?? [],
      launchProgram = launchWords[0];
    const scriptProgram = ['node', 'tsx', 'ts-node'].includes(launchProgram);
    const scriptEntry =
      prepared?.entry ||
      (scriptProgram &&
        launchWords[1] &&
        !launchWords[1].startsWith('-') &&
        !outside(launchWords[1]) &&
        resolveSource(dir, dir, launchWords[1]));
    const routedProgram = ['next', 'vite', 'astro', 'nuxt', 'react-scripts', 'ng'].includes(
      launchProgram,
    );
    // A manifest edge alone is insufficient. Establish an actual source import of
    // the exported entry before scheduling an additional user-authored build.
    if (
      !steps.managed &&
      (scriptEntry || routedProgram) &&
      !partial &&
      visited.size > 1 &&
      [...visited].some((d) => units.get(d).m.scripts?.build)
    ) {
      const jobs = [],
        scheduled = new Set(),
        links = [],
        outgoing = new Map(),
        expected = new Map();
      function schedule(current, entry) {
        const key = JSON.stringify([current.dir, entry]);
        if (scheduled.has(key)) return;
        if (jobs.length >= 2048) {
          partialImports.add(current.dir);
          return;
        }
        scheduled.add(key);
        jobs.push({ current, entry });
      }
      schedule(unit, scriptEntry || null);
      for (let i = 0; i < jobs.length; i++) {
        const { current, entry } = jobs[i],
          children = edges.get(current.dir) ?? [];
        if (!children.length) continue;
        const uses = await importsFor(current.dir, entry);
        for (const [name, dep] of children) {
          for (const { specifier, file, mode } of uses.get(name) ?? []) {
            const link = { from: current.dir, to: dep.dir, file, package: name };
            if (!outgoing.has(current.dir)) outgoing.set(current.dir, new Map());
            if (!outgoing.get(current.dir).has(dep.dir)) {
              outgoing.get(current.dir).set(dep.dir, link);
              links.push(link);
            }
            const subpath = '.' + specifier.slice(name.length),
              outputs = entryFiles(dep.m, subpath, mode);
            const missing =
              outputs.length > 0 &&
              !outputs.some((p) => files.has(join(dep.dir, p))) &&
              typeof dep.m.scripts?.build === 'string';
            for (const rootFile of librarySources(dep, subpath, mode, missing)) schedule(dep, rootFile);
            if (!missing) continue;
            if (!expected.has(dep.dir))
              expected.set(dep.dir, { alternatives: new Map(), witnesses: new Map() });
            const group = expected.get(dep.dir);
            if (!group.witnesses.has(current.dir)) group.witnesses.set(current.dir, link);
            group.alternatives.set(mode + ' ' + specifier, outputs);
          }
        }
      }
      const queue = [unit.dir],
        predecessor = new Map([[unit.dir, null]]),
        distance = new Map([[unit.dir, 0]]);
      for (let i = 0; i < queue.length; i++) {
        const from = queue[i];
        for (const [to, link] of outgoing.get(from) ?? []) {
          if (predecessor.has(to)) continue;
          predecessor.set(to, link);
          distance.set(to, distance.get(from) + 1);
          queue.push(to);
        }
      }
      const graph = dependencyComponents(queue, links),
        held = new Set();
      for (const i of graph.order) {
        const members = graph.parts[i];
        const cyclic = members.length > 1 || graph.out.get(members[0]).includes(members[0]);
        if (cyclic && members.some((id) => expected.has(id))) {
          held.add(i);
          notes.push(
            'Workspace cycle with missing entries: ' +
              members.slice(0, 6).join(', ') +
              '. Preparation on this branch stays with the declared start script.',
          );
        }
        if (held.has(i)) {
          for (const consumer of graph.dependents[i]) held.add(consumer);
          continue;
        }
        if (expected.size > 128) continue;
        for (const id of members) {
          const match = expected.get(id);
          if (!match) continue;
          const path = [];
          const witness = [...match.witnesses.values()].reduce((a, b) =>
            distance.get(a.from) <= distance.get(b.from) ? a : b,
          );
          let link = witness;
          while (link) {
            path.push({ file: link.file, package: link.package });
            link = predecessor.get(link.from);
          }
          path.reverse();
          const alternatives = [...match.alternatives.values()];
          builds.push({
            dir: id,
            argv: [tool, 'run', 'build'],
            outputs: [...new Set(alternatives.flat())],
            alternatives,
            source: join(id, 'package.json'),
            evidence: witness.file,
            path: path.slice(0, 8),
            ...(path.length > 8 && { additionalLinks: path.length - 8 }),
            reason: 'Build imported workspace entry',
          });
        }
      }
      if (expected.size > 128)
        notes.push(
          'The workspace build order exceeds the bounded plan. The declared start script controls preparation.',
        );
    }
    const [program, subcommand] = steps.steps.at(-1) ?? [];
    const args = steps.steps.at(-1) ?? [];
    let port;
    if (['next', 'vite', 'astro', 'nuxt'].includes(program)) {
      const at = args.findIndex((word) => word === '--port' || (word === '-p' && program === 'next'));
      const raw = at < 0 ? args.find((w) => w.startsWith('--port='))?.slice(7) : args[at + 1];
      if (/^\d{1,5}$/.test(raw ?? '') && Number(raw) > 0 && Number(raw) < 65536) port = Number(raw);
    }
    const needsAppBuild =
      (program === 'next' && subcommand === 'start') ||
      (program === 'vite' && subcommand === 'preview');
    const output = program === 'next' ? '.next/BUILD_ID' : 'dist';
    if (
      !steps.managed &&
      needsAppBuild &&
      typeof unit.m.scripts?.build === 'string' &&
      args.length >= 2
    ) {
      const configs = ['js', 'mjs', 'ts', 'cjs', 'mts', 'cts']
        .map((ext) => join(dir, program + '.config.' + ext))
        .filter((f) => files.has(f));
      let selected = output,
        uncertain =
          configs.length > 1 || args.slice(2).some((v) => !/^(-p|--port|--port=\d+|\d+)$/.test(v));
      if (configs.length === 1) {
        const result =
          files.get(configs[0]).size <= 256 * 1024
            ? previewOutput(await read(configs[0]), configs[0], program)
            : null;
        if (result === null) uncertain = true;
        else if (result) selected = program === 'next' ? posix.join(result, 'BUILD_ID') : result;
      }
      const built =
        program === 'next'
          ? files.has(join(dir, selected))
          : [...files.keys()].some((f) => f.startsWith(join(dir, selected) + '/'));
      if (!built && !uncertain)
        builds.push({
          dir,
          argv: [tool, 'run', 'build'],
          outputs: [selected],
          directoryOutput: program === 'vite',
          source: join(dir, 'package.json'),
          reason: 'Prepare production preview',
        });
      else if (!built && uncertain)
        notes.push(
          'The preview has a dynamic output configuration. Its declared start and lifecycle scripts control preparation.',
        );
    }
    if (
      !prepared &&
      !steps.managed &&
      program === 'node' &&
      typeof unit.m.scripts?.build === 'string'
    ) {
      const args = steps.steps.at(-1),
        entry = args[1]?.replace(/^\.\//, '');
      if (
        entry &&
        !outside(entry) &&
        /^(dist|build|out|lib)\/[\w./-]+\.[cm]?js$/.test(entry) &&
        !files.has(join(dir, entry))
      )
        builds.push({
          dir,
          argv: [tool, 'run', 'build'],
          outputs: [entry],
          source: join(dir, 'package.json'),
          reason: 'Build missing application entry',
        });
    }
    let delegatedServer = false;
    if (delegated && program === 'node') {
      const entry = args[1]?.replace(/^\.\//, '');
      if (
        entry &&
        !outside(entry) &&
        !entry.startsWith('-') &&
        files.has(join(dir, entry)) &&
        files.get(join(dir, entry)).size <= 256 * 1024
      ) {
        const code = await read(join(dir, entry));
        delegatedServer = /\b(?:createServer|listen)\s*\(/.test(code);
        const literal = /\.listen\(\s*(\d{2,5})\b/.exec(code);
        if (literal && Number(literal[1]) < 65536) port = Number(literal[1]);
      }
    }
    if ([...visited].some((d) => partialImports.has(d)))
      notes.push(
        'Workspace source inspection reached its limit. Additional imports may be handled by the declared startup script.',
      );
    if (partial) notes.push('Only part of the locked dependency graph could be inspected.');
    if (lock?.endsWith('.json') && !packages)
      notes.push(
        'Locked transitive runtime constraints could not be verified from this lockfile format or size.',
      );
    return {
      builds,
      constraints: [...constraints.values()],
      notes,
      info: {
        installDir: root,
        script: selectedScript,
        ...(delegated && { delegated }),
        localPackages: visited.size - (dir === originDir ? 1 : 0),
        lockedPackages: external.size,
        lock: lock ?? null,
        coverage: partial ? 'partial' : packages ? 'locked graph' : 'manifests',
        authoredPreparation: steps.managed,
      },
      program,
      subcommand,
      port,
      delegatedServer,
      ...(records.size && { compatible: { records: [...records.values()], primary: prepared } }),
      delegatedNeedsInstall:
        !!delegated &&
        Object.keys({
          ...object(unit.m.dependencies),
          ...object(unit.m.devDependencies),
          ...object(unit.m.optionalDependencies),
          ...object(unit.m.peerDependencies),
        }).length > 0,
    };
  }
  return {
    owner,
    analyze,
    installInputs,
    manifest: async (dir) => {
      await index();
      return units.get(dir)?.m;
    },
  };
}
