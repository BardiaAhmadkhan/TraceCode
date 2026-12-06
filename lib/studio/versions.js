import semver from 'semver';
import { versionConflict } from '../reasoning/version-domain.js';

export function resolveNode(pins, engine, engineFile = 'package.json#engines.node') {
  const clauses = pins.filter((p) => p.value);
  if (engine) clauses.push({ value: engine, file: engineFile });
  const lts = clauses
    .filter((p) => /^lts\/(?:\*|[a-z]+)$/i.test(p.value))
    .map((p) => p.value.slice(4).toLowerCase());
  const rows = clauses
    .filter((p) => !/^lts\/(?:\*|[a-z]+)$/i.test(p.value))
    .map((clause) => {
      const normalized = semver.validRange(
        String(clause.value)
          .trim()
          .replace(/^v(?=\d)/, ''),
      );
      if (!normalized) throw Error('Unsupported Node version expression in ' + clause.file + '.');
      return { clause, range: new semver.Range(normalized) };
    });
  const ranges = rows.map((r) => r.range.raw);
  const exact = clauses.map((p) => semver.valid(String(p.value).trim())).filter(Boolean);
  const known = ['24.12.0', '22.15.0', '20.19.0', '18.20.8', '16.20.2'];
  const matches = (v) => rows.every((r) => r.range.test(v));
  const chosen = exact.length ? (matches(exact[0]) ? exact[0] : null) : known.find(matches);
  if (!chosen) {
    const pin =
      exact.length && rows.find((r) => semver.valid(String(r.clause.value).trim()) === exact[0]);
    const mismatch = pin && rows.find((r) => !r.range.test(exact[0]));
    const conflict = pin && mismatch ? [pin.clause, mismatch.clause] : versionConflict(rows);
    if (conflict) {
      const err = Error(
        (pin
          ? 'Conflicting Node version declarations'
          : 'Node version constraints have no common release') +
          ': ' +
          conflict.map((c) => c.file + ' (' + c.value + ')').join(', ') +
          '.',
      );
      err.conflict = conflict;
      throw err;
    }
  }
  return {
    tool: 'Node.js',
    value: lts.length ? null : (chosen ?? null),
    requirements: clauses,
    ranges,
    lts,
    policy: exact.length ? 'project pin' : clauses.length ? 'compatible release' : 'TraceCode default',
    needsCatalog: !chosen || !!lts.length,
  };
}
export function withDependencyEngines(pins, engine, file, dependencies) {
  const base = resolveNode(pins, engine, file);
  if (dependencies.length > 512) {
    const satisfied = base.value && dependencies.every((p) => semver.satisfies(base.value, p.value));
    return satisfied
      ? base
      : {
          ...base,
          dependencyNote:
            'The lockfile has more than 512 distinct advisory interpreter ranges. Startup uses the project declarations.',
        };
  }
  // Dominance reduction is optional. Skip the quadratic simplification for large sets.
  const evidence = dependencies.length > 128 ? dependencies.slice() : [];
  if (dependencies.length <= 128)
    for (const constraint of dependencies) {
      if (
        base.ranges.some((range) => semver.subset(range, constraint.value)) ||
        evidence.some((p) => semver.subset(p.value, constraint.value))
      )
        continue;
      for (let i = evidence.length - 1; i >= 0; i--)
        if (semver.subset(constraint.value, evidence[i].value)) evidence.splice(i, 1);
      evidence.push(constraint);
    }
  if (!evidence.length) return base;
  try {
    const preferred = resolveNode([...pins, ...evidence], engine, file);
    if (preferred.value !== base.value || preferred.needsCatalog !== base.needsCatalog)
      preferred.declaredFallback = base;
    return preferred;
  } catch (error) {
    // A package's engines field can be advisory. Keep a valid authored toolchain
    // when the added constraints conflict, and report the evidence explicitly.
    return {
      ...base,
      engineConflict: error.conflict,
      dependencyNote:
        'The declared interpreter takes precedence over conflicting package engine recommendations: ' +
        (error.conflict ?? evidence)
          .slice(0, 4)
          .map((p) => p.file + ' (' + p.value + ')')
          .join(', ') +
        '.',
    };
  }
}
export async function nodeImage(runtime, signal) {
  if (runtime.value) return 'node:' + runtime.value + '-bookworm-slim';
  let releases;
  try {
    const res = await fetch('https://nodejs.org/dist/index.json', {
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    });
    if (!res.ok) throw new Error('Node release catalog unavailable.');
    releases = await res.json();
  } catch (error) {
    signal.throwIfAborted();
    if (runtime.declaredFallback?.value)
      return 'node:' + runtime.declaredFallback.value + '-bookworm-slim';
    throw error;
  }
  const select = (runtime) =>
    releases
      .filter((r) =>
        runtime.lts.every(
          (want) => typeof r.lts === 'string' && (want === '*' || r.lts.toLowerCase() === want),
        ),
      )
      .map((r) => semver.valid(r.version))
      .filter((v) => v && !semver.prerelease(v) && runtime.ranges.every((r) => semver.satisfies(v, r)))
      .sort(semver.rcompare)[0];
  const version =
    select(runtime) ??
    (runtime.declaredFallback && (runtime.declaredFallback.value ?? select(runtime.declaredFallback)));
  if (!version) throw new Error('No published Node release satisfies all project constraints.');
  return 'node:' + version + '-bookworm-slim';
}
export function pythonVersion(pin, range) {
  const constraints = (range ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const accepts = (v) =>
    constraints.every((c) => {
      const m = /^(>=|<=|==|!=|>|<|~=)\s*(\d+(?:\.\d+){0,2})(\.\*)?$/.exec(c);
      if (!m) throw new Error('Unsupported Python interpreter constraint: ' + c);
      const nums = m[2].split('.').map(Number),
        base = semver.coerce(m[2]).version;
      if (m[3]) {
        if (!['==', '!='].includes(m[1])) throw new Error('Invalid Python wildcard: ' + c);
        return v.startsWith(m[2] + '.') !== (m[1] === '!=');
      }
      if (m[1] === '~=')
        return (
          semver.gte(v, base) &&
          semver.lt(v, nums.length === 3 ? nums[0] + '.' + (nums[1] + 1) + '.0' : nums[0] + 1 + '.0.0')
        );
      return semver.cmp(v, m[1] === '==' ? '=' : m[1], base);
    });
  if (pin && !/^\d+\.\d+(\.\d+)?$/.test(pin))
    throw new Error('Unsupported .python-version declaration.');
  const catalogue = ['3.14.0', '3.13.9', '3.12.12', '3.11.14', '3.10.19'];
  const candidates = pin
    ? pin.split('.').length === 2
      ? [...catalogue.filter((v) => v.startsWith(pin + '.')), pin]
      : [pin]
    : range
      ? catalogue
      : ['3.12.12'];
  const value = candidates.find((v) => accepts(semver.coerce(v).version));
  if (!value) throw new Error('No configured Python release satisfies the declared constraints.');
  return {
    tool: 'Python',
    value,
    requirements: [
      ...(pin ? [{ file: '.python-version', value: pin }] : []),
      ...(range ? [{ file: 'pyproject.toml#project.requires-python', value: range }] : []),
    ],
    policy: pin ? 'project declaration' : range ? 'compatible release' : 'TraceCode default',
  };
}
