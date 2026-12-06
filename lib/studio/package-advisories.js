const endpoint = 'https://api.osv.dev/v1/querybatch';
export async function packageAdvisories(packages, signal, lookup = fetch) {
  const found = new Map(),
    findings = [];
  for (const p of packages) found.set([p.ecosystem, p.name, p.version].join('/'), p);
  const all = [...found.values()];
  if (all.length > 12000) throw Error('The dependency inventory exceeds the advisory scan limit.');
  for (let offset = 0; offset < all.length; offset += 250) {
    let page = all
      .slice(offset, offset + 250)
      .map((p) => ({ package: { name: p.name, ecosystem: p.ecosystem }, version: p.version }));
    for (let n = 0; page.length; n++) {
      if (n >= 12) throw Error('The package advisory service returned an incomplete inventory.');
      const response = await lookup(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ queries: page }),
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
      });
      if (!response.ok)
        throw Error('The package advisory service returned HTTP ' + response.status + '.');
      const { results } = await response.json();
      if (!Array.isArray(results) || results.length !== page.length)
        throw Error('The package advisory response was incomplete.');
      const next = [];
      for (const [i, row] of results.entries()) {
        if (!row || typeof row !== 'object' || (row.vulns && !Array.isArray(row.vulns)))
          throw Error('Invalid package advisory response.');
        const query = page[i];
        for (const advisory of row.vulns ?? []) {
          if (typeof advisory.id !== 'string' || !/^[A-Za-z0-9_.:-]{1,100}$/.test(advisory.id))
            throw Error('Invalid package advisory ID.');
          const value = { name: query.package.name, version: query.version, id: advisory.id };
          if (/^MAL-/i.test(value.id))
            throw Error(
              'Blocked ' +
                value.name +
                ' ' +
                value.version +
                ' because OSV lists it as malicious (' +
                value.id +
                ').',
            );
          if (findings.length < 100) findings.push(value);
        }
        if (row.next_page_token) next.push({ ...query, page_token: row.next_page_token });
      }
      page = next;
    }
  }
  return { checked: all.length, findings };
}
export async function checkPublicPackages(s, packages) {
  if (!packages.length) return;
  s.phase('scanning');
  const check = {
    engine: 'OSV',
    subject: packages.length + ' public package versions',
    status: 'scanning',
  };
  s.security.checks.push(check);
  try {
    const result = await packageAdvisories(packages, s.signal);
    check.status = 'passed';
    const combined = new Map((s.security.advisories ?? []).map((f) => [JSON.stringify(f), f]));
    for (const f of result.findings) combined.set(JSON.stringify(f), f);
    s.security.advisories = [...combined.values()].slice(0, 100);
    s.log('Checked published malware advisories for ' + result.checked + ' package versions.');
  } catch (e) {
    check.status = 'blocked';
    s.signal.throwIfAborted();
    throw Error(
      (e.message || 'The package advisory check failed.') +
        ' Dependency execution is blocked until the check succeeds.',
    );
  }
}
export function publicNpmVersions(lock) {
  const results = [];
  for (const row of Object.values(lock?.packages ?? {})) {
    if (
      typeof row?.resolved !== 'string' ||
      typeof row.version !== 'string' ||
      !row.integrity ||
      row.link
    )
      continue;
    let u;
    try {
      u = new URL(row.resolved);
    } catch {
      continue;
    }
    if (u.origin !== 'https://registry.npmjs.org' || u.username || u.password || u.search || u.hash)
      continue;
    const n = decodeURIComponent(u.pathname).match(
      /^\/((?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+)\/-\/[^/]+\.tgz$/i,
    )?.[1];
    if (n && row.version.length <= 100)
      results.push({ ecosystem: 'npm', name: n, version: row.version });
  }
  return results;
}
