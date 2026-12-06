import { createHash } from 'node:crypto';
import {
  unknown,
  fixed,
  literal,
  parameter,
  globalValue,
  tokenRole,
  verifierRole,
  alternatives,
  compose,
  property,
  knownCall,
  loggerApi,
  loggingCallback,
} from './auth-values.js';

const testingPath =
  /(?:^|\/)(?:__tests__|__mocks__|tests?|spec|fixtures?|testdata)(?:\/|$)|(?:^|\/)test_[^/]+\.py$|(?:_test\.py|\.(?:test|spec)\.[cm]?[jt]sx?)$/i;
// A short normalized program lets both languages use the same source rules,
// branch joins, scope limits and evidence identity. No project code runs here.
export function analyzeAuth(file, lang, program) {
  const findings = new Map(),
    calls = new Set(),
    callCounts = new Map(),
    localCalls = new Set(),
    exportsSeen = new Set(),
    returnedDigests = [];
  let work = 0,
    partial = false;
  const spend = (n = 1) => {
    work += n;
    if (work > 110000) {
      partial = true;
      return false;
    }
    return true;
  };
  // A closure captures lexical slots, not a mutable branch environment. Each
  // alternative has its own slot values. A real local call merges writes back
  // to caller-visible slots; inspecting an uncalled function has no such effects.
  const frame = (bindings = new Map(), store = new Map()) => ({ bindings, store });
  const copy = (env) =>
    spend(env.bindings.size + env.store.size + 1)
      ? { ...frame(new Map(env.bindings), new Map(env.store)), deferred: env.deferred }
      : frame();
  const read = (env, name) =>
    env.bindings.has(name)
      ? (env.store.get(env.bindings.get(name)) ?? unknown)
      : globalValue(lang, name);
  function declare(env, name, value) {
    const slot = Symbol();
    env.bindings.set(name, slot);
    env.store.set(slot, value);
  }
  function write(env, name, value) {
    if (env.bindings.has(name)) env.store.set(env.bindings.get(name), value);
    else declare(env, name, value);
  }
  const testFile = testingPath.test(file);
  function report(rule, node, proof, scope, dest) {
    if (!proof) return;
    const migration =
      dest === 'stored-password-comparison' &&
      (/(?:legacy|migrat)/i.test(scope) || /(?:^|\/)migrations?\//i.test(file));
    const reason =
      proof.reason ??
      (migration ? 'migration' : null) ??
      (proof.maybe ? 'conditional' : testFile && rule !== 'credential-log' ? 'test-context' : null);
    const confidence = reason ? 'review' : 'confirmed';
    const key = [rule, node.line, node.column].join('/');
    if (findings.get(key)?.confidence === 'confirmed') return;
    const evidenceId = createHash('sha256')
      .update(JSON.stringify([rule, scope, dest, proof.origin]))
      .digest('hex')
      .slice(0, 24);
    findings.set(key, {
      rule,
      line: node.line,
      column: node.column,
      sourceLine: proof.line,
      ...(proof.operationLine && { operationLine: proof.operationLine }),
      ...(lang === 'py' && {
        bindingModules: [
          ...(rule === 'predictable-token' ? [proof.origin.split('.')[1]] : []),
          ...(rule === 'password-digest' ? ['hashlib'] : []),
          ...(dest.startsWith('py.log') ? ['logging'] : []),
          ...(dest.startsWith('py.sys') ? ['sys'] : []),
          ...(proof.jsonModule ? ['json'] : []),
          ...(proof.origin.includes('environment/') ? ['os'] : []),
          ...(proof.origin.startsWith('request') ? ['flask'] : []),
        ],
      }),
      confidence,
      ...(reason && { reason }),
      evidenceId,
    });
  }
  function destination(node, name, value, scope, verifierBoundary) {
    const role = tokenRole(name);
    if (role) report('predictable-token', node, value.weak, scope, role + '/' + name);
    if (verifierBoundary && verifierRole(name))
      report('password-digest', node, value.verifier, scope, 'password-verifier/' + name);
  }
  function mergeStores(target, branches) {
    if (!spend(target.store.size * branches.length + 1)) return;
    for (const slot of target.store.keys())
      target.store.set(slot, alternatives(branches.map((b) => b.store.get(slot) ?? unknown)));
  }
  function joinMaps(target, branches) {
    if (!branches.length) return;
    mergeStores(target, branches);
    for (const branch of branches)
      for (const name of branch.bindings.keys())
        if (!target.bindings.has(name))
          declare(target, name, alternatives(branches.map((b) => read(b, name))));
  }
  function invoke(fn, bindings, caller, args, callDepth, defaults = false) {
    if (calls.has(fn) || callDepth > 3) return unknown;
    const count = callCounts.get(fn) ?? 0;
    if (count >= 8) {
      partial = true;
      return unknown;
    }
    callCounts.set(fn, count + 1);
    calls.add(fn);
    if (!defaults) localCalls.add(fn);
    try {
      const env = copy(frame(bindings, caller.store)),
        returns = [];
      for (const name of fn.locals ?? []) declare(env, name, unknown);
      function declareParam(p) {
        if (!p) return;
        if (p.kind === 'name') declare(env, p.name, unknown);
        else if (p.kind === 'pattern') for (const [, sub] of p.entries) declareParam(sub);
      }
      for (const [i, p] of fn.params.entries()) {
        declareParam(p);
        if (defaults && p.kind === 'pattern') {
          for (const [key, child] of p.entries) bind(child, parameter(key, p), env, fn.scope, false);
        } else
          bind(
            p,
            defaults ? parameter(p.name, p, fn.name) : (args[i] ?? unknown),
            env,
            fn.scope,
            false,
          );
      }
      const fallsThrough = statements(fn.body, env, fn.scope, returns, callDepth, fn.name);
      if (defaults && !verifierRole(fn.name)) {
        for (const ret of returns)
          if (ret.value.verifier)
            returnedDigests.push({ fn, node: ret.node, proof: ret.value.verifier });
      }
      if (fallsThrough) returns.push({ value: unknown, state: env });
      if (!defaults && returns.length)
        mergeStores(
          caller,
          returns.map((r) => r.state),
        );
      const result = alternatives(returns.map((r) => r.value));
      if (result.helper && [...result.closure.values()].some((slot) => !caller.store.has(slot)))
        return unknown;
      return result;
    } finally {
      calls.delete(fn);
    }
  }
  function exported(value) {
    if (value?.helper) exportsSeen.add(value.helper);
    for (const v of value?.fields?.values() ?? []) if (v.helper) exportsSeen.add(v.helper);
  }
  function bind(target, value, env, scope, check = true) {
    if (!target) return;
    if (target.kind === 'name') {
      if (check) destination(target, target.name, value, scope, false);
      write(env, target.name, value);
    } else if (target.kind === 'get') {
      if (lang === 'js') {
        const base = target.base;
        const owner =
          base?.kind === 'name'
            ? read(env, base.name)
            : base?.kind === 'get' && base.base?.kind === 'name'
              ? property(read(env, base.base.name), base.name, base)
              : unknown;
        if (owner.api === 'cjs.exports' || (owner.api === 'cjs.module' && target.name === 'exports'))
          exported(value);
      }
      if (check) destination(target, target.name, value, scope, true);
      // Field assignments update a tracked local record. Other heap aliases are outside this pass.
      if (target.base?.kind === 'name') {
        const owner = read(env, target.base.name);
        if (owner.fields) {
          const fields = new Map(owner.fields);
          fields.set(target.name, value);
          const current = {
            ...compose([...(owner.rest ? [owner.rest] : []), ...fields.values()]),
            fields,
            rest: owner.rest,
          };
          if (spend(env.store.size))
            for (const [id, alias] of env.store)
              if (alias.fields === owner.fields) env.store.set(id, current);
        }
      }
    } else if (target.kind === 'pattern') {
      for (const [key, child] of target.entries)
        bind(child, property(value, key, child), env, scope, check);
    }
  }
  function expression(n, env, scope, depth) {
    if (!n || !spend()) return unknown;
    const ev = (child) => expression(child, env, scope, depth);
    switch (n.kind) {
      case 'name':
        return read(env, n.name);
      case 'literal':
        return literal(n.value);

      case 'function':
        env.deferred?.push([n, env]);
        return { helper: n, closure: env.bindings };
      case 'get':
        return property(ev(n.base), n.name, n);
      case 'select': {
        const test = ev(n.test);
        if (test.constant !== undefined) return ev(test.constant ? n.yes : n.no);
        const left = copy(env),
          right = copy(env),
          values = [expression(n.yes, left, scope, depth), expression(n.no, right, scope, depth)];
        joinMaps(env, [left, right]);
        return alternatives(values);
      }
      case 'short': {
        const left = ev(n.left);
        if (left.constant !== undefined) {
          const b = left.constant;
          const useRight = n.op === 'and' ? !!b : n.op === 'or' ? !b : b == null;
          return useRight ? ev(n.right) : left;
        }
        const skipped = copy(env),
          taken = copy(env),
          right = expression(n.right, taken, scope, depth);
        joinMaps(env, [skipped, taken]);
        return alternatives([left, right]);
      }
      case 'compose':
        return compose(n.parts.map(ev));
      case 'numeric': {
        const values = n.parts.map(ev),
          v = compose(values);
        if (n.format && typeof values[0]?.constant === 'string') return v;
        return v.weak ? { weak: v.weak } : v.fixed ? fixed : unknown;
      }
      case 'object': {
        const fields = new Map();
        let rest;
        for (const [key, node, spread] of n.entries) {
          const v = ev(node);
          if (spread) {
            if (!spend(fields.size + (v.fields?.size ?? 0))) return unknown;
            // Each spread writes in order. Unknown fields can overwrite earlier
            // values. Explicit fields that follow a spread take precedence.
            const open = v.fields ? v.rest : v;
            if (open) {
              for (const [k, old] of fields)
                fields.set(k, alternatives([old, property(open, k, node)]));
              rest = rest ? alternatives([rest, open]) : open;
            }
            for (const [k, value] of v.fields ?? []) fields.set(k, value);
          } else if (key !== null) {
            fields.set(key, v);
            destination(node, key, v, scope, false);
          } else {
            rest = rest ? compose([rest, v]) : v;
          }
        }
        return { ...compose([...(rest ? [rest] : []), ...fields.values()]), fields, rest };
      }
      case 'compare': {
        const a = ev(n.left),
          b = ev(n.right);
        for (const [v, other] of [
          [a, n.right],
          [b, n.left],
        ])
          if (other && verifierRole(other.name))
            report(
              'password-digest',
              n,
              v.verifier,
              scope,
              other.kind === 'get' ? 'stored-password-comparison' : 'password-comparison',
            );
        return unknown;
      }
      case 'remove':
        ev(n.target);
        if (n.target?.kind === 'get') bind(n.target, unknown, env, scope, false);
        return unknown;
      case 'set': {
        const v = n.plus ? compose([ev(n.target), ev(n.value)]) : ev(n.value);
        bind(n.target, v, env, scope);
        return v;
      }
      case 'call': {
        const target = n.target,
          base = target?.kind === 'get' ? ev(target.base) : null;
        const callee = base ? property(base, target.name, target) : ev(target),
          args = n.args.map(ev);
        if (callee.helper) {
          const values = [];
          let positional = 0;
          for (const [i, v] of args.entries()) {
            const keyword = n.keywords?.[i];
            if (keyword === '*') return unknown;
            if (keyword) {
              const index = callee.helper.params.findIndex((p) => p.name === keyword);
              if (index >= 0) values[index] = v;
            } else values[positional++] = v;
          }
          return invoke(callee.helper, callee.closure ?? env.bindings, env, values, depth + 1);
        }
        const stdout = ['builtin.print', 'py.sys.stdout.write', 'node.process.stdout.write'].includes(
          callee.api,
        );
        const stderr =
          ['py.sys.stderr.write', 'node.process.stderr.write'].includes(callee.api) ||
          (callee.api === 'builtin.print' &&
            args[n.keywords?.indexOf('file')]?.api === 'py.sys.stderr');
        const callback = loggingCallback(callee.api);
        if (stdout || stderr || callback || loggerApi(callee.api)) {
          const exposed = compose(args);
          const diagnostic =
            /(?:^|[^a-z])(?:log(?:ger|ging)?|audit|debug|diagnos(?:e|tic|tics)|telemetry|trace)(?:[^a-z]|$)/i.test(
              (file + ' ' + scope).replace(/([a-z])([A-Z])/g, '$1 $2'),
            );
          for (const [rule, proof] of [
            ['credential-log', exposed.secret],
            ['personal-data-log', exposed.personal],
          ]) {
            if (proof)
              report(
                rule,
                n,
                {
                  ...proof,
                  ...((callback || (stdout && !stderr && !diagnostic)) && {
                    reason: proof.reason ?? (callback ? 'logging-callback' : 'stdout'),
                  }),
                },
                scope,
                callee.api,
              );
          }
        }
        const result = knownCall({
          api: callee.api,
          base,
          method: target?.name,
          args,
          loc: n,
          update: (old, next) => {
            if (!spend(env.store.size)) return;
            for (const [k, v] of env.store) if (v.builder === old) env.store.set(k, { builder: next });
          },
        });
        // An opaque callee may redact a mutable object in place. Preserve the
        // possible exposure for review without treating its old contents as certain.
        if (!callee.api && !callee.helper) {
          const affected = new Set(
            [...args, base].filter((v) => v?.fields && (v.secret || v.personal)).map((v) => v.fields),
          );
          if (affected.size && spend(env.store.size))
            for (const [id, v] of env.store)
              if (affected.has(v.fields)) {
                const fields = new Map(
                  [...v.fields].map(([k, field]) => [k, alternatives([field, unknown])]),
                );
                const rest = v.rest ? alternatives([v.rest, unknown]) : undefined;
                env.store.set(id, {
                  ...compose([...(rest ? [rest] : []), ...fields.values()]),
                  fields,
                  rest,
                });
              }
        }
        return result;
      }
      default:
        for (const child of n.parts ?? []) ev(child);
        return unknown;
    }
  }
  function statements(body, env, scope, returns, depth, functionName) {
    if (!spend(body.length)) return true;
    // ES imports and declarations are bound for the entire lexical block.
    if (lang === 'js') {
      for (const s of body) {
        if (s.kind === 'declare')
          for (const name of s.names) {
            if (s.lexical || !env.bindings.has(name)) declare(env, name, unknown);
          }
        if (s.kind === 'function') declare(env, s.name, { helper: s, closure: env.bindings });
      }
      for (const s of body)
        if (s.kind === 'import') for (const [name, v] of s.entries) declare(env, name, v);
    }
    const deferred = [],
      priorDeferred = env.deferred;
    env.deferred = deferred;
    try {
      for (const s of body) {
        if (!spend()) return true;
        const ev = (n) => expression(n, env, scope, depth);
        switch (s.kind) {
          case 'import':
            if (lang === 'py') for (const [name, v] of s.entries) write(env, name, v);
            break;
          case 'declare':
          case 'assign': {
            const v = ev(s.value);
            for (const target of s.targets) bind(target, v, env, scope);
            break;
          }
          case 'function': {
            if (lang === 'py') write(env, s.name, { helper: s, closure: env.bindings });
            deferred.push([s, env]);
            break;
          }
          case 'export':
            exported(ev(s.value));
            break;
          case 'throw':
            ev(s.value);
            return false;
          case 'return': {
            const v = ev(s.value);
            destination(s, functionName, v, scope, true);
            for (const [key, field] of v.fields ?? [])
              if (verifierRole(key)) destination(s, key, field, scope, true);
            returns.push({ value: v, state: env, node: s });
            return false;
          }
          case 'block': {
            const local = frame(new Map(env.bindings), env.store);
            const falls = statements(s.body, local, scope, returns, depth, functionName);
            if (!falls) return false;
            break;
          }
          case 'branch': {
            const test = ev(s.test),
              paths = s.paths;
            const options =
              s.conditional && test.constant !== undefined && paths.length === 2
                ? [paths[test.constant ? 0 : 1]]
                : paths;
            const live = [];
            for (const branch of options) {
              const local = copy(env);
              if (statements(branch, local, scope, returns, depth, functionName)) live.push(local);
            }
            if (!live.length) return false;
            joinMaps(env, live);
            break;
          }
          case 'nested':
            statements(s.body, copy(env), s.scope, [], depth, functionName);
            break;
          default:
            ev(s.value);
            break;
        }
      }
      return true;
    } finally {
      env.deferred = priorDeferred;
      for (const [fn, owner] of deferred) invoke(fn, owner.bindings, owner, [], depth + 1, true);
    }
  }
  const env = frame();
  statements(program, env, '', [], 0, '');
  // Internal helpers may feed a slow KDF. Their callers carry the digest proof
  // onward; only an escaping full password-derived digest is itself a boundary.
  for (const { fn, node, proof } of returnedDigests)
    if (fn.publicAPI || exportsSeen.has(fn) || (!fn.name?.startsWith('_') && !localCalls.has(fn)))
      report('password-digest', node, proof, fn.scope, 'returned-password-digest');
  return { findings: [...findings.values()], partial };
}
