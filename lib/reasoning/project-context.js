import { sourceEvidence, maxSites } from './source-evidence.js';
import { maskedText } from '../security/credentials.js';
import { fitUtf8 } from '../coding/source-windows.js';

export function selectionSites(packet, project, recorded) {
  const selection = packet.selection;
  const members = selection?.kind === 'group' ? selection.items.map((i) => i.selection) : [selection];
  const sites = [];
  for (const [index, s] of members.entries()) {
    if (!s) continue;
    if (s.kind === 'file') {
      const row =
        packet.wholeFiles?.includes(s.file) &&
        packet.ledger.find(
          (r) =>
            r.file === s.file &&
            r.first === 1 &&
            r.last >= 1 &&
            r.reasons?.includes('Selected whole file'),
        );
      if (
        row &&
        !sites.some((x) => x.scope === 'file' && x.file === row.file && x.current.hash === row.hash)
      ) {
        sites.push({
          file: row.file,
          scope: 'file',
          current: { hash: row.hash, first: 1, last: row.last },
        });
      }
      continue;
    }
    const point =
      s.kind === 'control'
        ? s.source
        : s.kind === 'relation'
          ? project.run?.schema?.tables.find((t) => t.id === s.table)?.source
          : s;
    if (!['source', 'control', 'endpoint', 'relation'].includes(s.kind) || !point?.file || !point.line)
      continue;
    if (
      s.kind === 'relation' &&
      !packet.ledger.some(
        (r) => r.file === point.file && r.hash === project.snapshot.files.get(point.file)?.hash,
      )
    )
      continue;
    const move = packet.continuity?.items?.find((m) => m.index === index);
    if (move?.unresolved) continue;
    const ref = move?.current ?? point;
    const expected = ref.hash ?? ref.workingHash ?? ref.captureHash;
    const entry = packet.ledger.find(
      (r) => r.file === ref.file && r.anchors.includes(ref.line) && (!expected || expected === r.hash),
    );
    if (!entry) continue;
    const bounds = (p, hash) => ({
      hash,
      first: p.line,
      last: p.line,
      ...(p.column && { columns: [[p.column, p.column + 1]] }),
    });
    const site = { file: ref.file, current: bounds(ref, entry.hash) };
    const oldHash =
      point.workingHash ??
      point.captureHash ??
      point.hash ??
      project.snapshot.files.get(point.file)?.hash;
    if (move?.current && oldHash && (entry.hash !== oldHash || point.file !== ref.file))
      site.before = { file: point.file, ...bounds(point, oldHash) };
    sites.push(site);
  }
  const position = (file, hash, line, column) => JSON.stringify([file, hash, line, column]);
  const keys = new Set(
    sites
      .filter((s) => s.scope !== 'file')
      .flatMap((s) =>
        [s.current, s.before]
          .filter(Boolean)
          .map((ref) => position(ref.file ?? s.file, ref.hash, ref.first, ref.columns?.[0]?.[0])),
      ),
  );
  for (const p of recorded?.points ?? []) {
    const key = position(p.file, p.hash, p.line, p.column);
    if (
      keys.has(key) ||
      (p.side === 'current' &&
        !packet.ledger.some(
          (r) => r.file === p.file && r.hash === p.hash && r.anchors.includes(p.line),
        ))
    )
      continue;
    keys.add(key);
    sites.push({
      file: p.file,
      [p.side]: {
        hash: p.hash,
        first: p.line,
        last: p.line,
        ...(p.column && { columns: [[p.column, p.column + 1]] }),
      },
    });
  }
  return {
    sites: sites.slice(0, maxSites),
    omittedSites: Math.max(0, sites.length - maxSites) + (recorded?.omitted ?? 0),
  };
}
function declarations(project, sites) {
  const entries = [],
    schema = project.run?.schema;
  function match(source, kind, name, related) {
    if (!source?.file || !Number.isSafeInteger(source.line) || entries.length >= 8) return;
    const hash = source.hash ?? project.snapshot.files.get(source.file)?.hash;
    if (!hash) return;
    for (const [site, s] of sites.entries())
      for (const side of ['current', 'after', 'before']) {
        const ref = s[side];
        if (
          !ref ||
          (ref.file ?? s.file) !== source.file ||
          hash !== ref.hash ||
          source.line < ref.first ||
          source.line > ref.last ||
          (ref.columns && !ref.columns.some(([a, b]) => source.column >= a && source.column < b))
        )
          continue;
        entries.push({
          kind,
          site,
          side,
          line: source.line,
          label: maskedText(name).slice(0, 160),
          ...(related && { related: related() }),
        });
        return;
      }
  }
  for (const route of (project.run?.api?.routes ?? []).slice(0, 512))
    match(route.source, 'endpoint', route.methods.join('/') + ' ' + route.path);
  for (const table of (schema?.tables ?? []).slice(0, 512))
    match(
      table.source,
      'relation',
      table.namespace ? table.namespace + '.' + table.name : table.name,
      () => [
        ...new Set(
          (schema.edges ?? [])
            .filter((e) => e.from === table.id || e.to === table.id)
            .slice(0, 4)
            .map((e) => maskedText(String(e.from === table.id ? e.to : e.from)).slice(0, 120)),
        ),
      ],
    );
  return entries;
}
export async function projectEvidence(project, basis) {
  const { sites, ...context } = basis;
  const result = project.archive.readEvidence
    ? await project.archive.readEvidence(sites)
    : sourceEvidence(project.archive.store, sites);
  // Match only scanner locations whose inspected bytes agree with a current or
  // resulting revision. Historical findings and Git metadata have no such edge.
  const findings = [];
  if (project.security?.report?.phase === 'watching')
    for (const finding of project.security.connections ?? []) {
      const index = sites.findIndex((s) => {
        const ref = s.current ?? s.after;
        return (
          ref &&
          s.file === finding.file &&
          ref.hash === finding.hash &&
          finding.line >= ref.first &&
          finding.line <= ref.last &&
          (!ref.columns ||
            (finding.column && ref.columns.some(([a, b]) => a <= finding.column && finding.column < b)))
        );
      });
      if (index >= 0 && finding.title)
        findings.push({
          site: index,
          rule: finding.rule,
          title: maskedText(finding.title),
          line: finding.line,
        });
      if (findings.length >= 8) break;
    }
  const declared = declarations(project, sites);
  return {
    ...result,
    context,
    ...(declared.length && { declarations: declared }),
    ...(findings.length && { findings }),
  };
}
export function reasoningLines(report) {
  if (!report) return [];
  if (report.unavailable) return ['Recorded connections could not be checked for this request.'];
  if (
    !report.checks.length &&
    !report.findings?.length &&
    !report.declarations?.length &&
    !report.context?.left &&
    !report.sites.some((s) => s.scope === 'file')
  )
    return [];
  const lines = ['Recorded connections'];
  const clip = (s, max) => s.slice(0, fitUtf8(s, 0, s.length, max));
  if (report.context?.left)
    lines.push('Saved change · version ' + report.context.left + ' → ' + report.context.right);
  let bytes = 0;
  for (const check of report.checks) {
    const action = report.actions.find(
      (a) => a.traceId === check.traceId && a.rootSpanId === check.rootSpanId,
    );
    const proofs = [];
    for (const i of check.sites) {
      const p =
        action.paths.find((p) => p.site === i && p.side !== 'before') ??
        action.paths.find((p) => p.site === i);
      const site = report.sites[i],
        ref = site[p.side];
      const operations = p.nodes
        .slice(1)
        .map(
          (n, j) => (p.steps[j] === 'delivery' ? 'linked delivery · ' : '') + report.operations[n].name,
        );
      const description = (operations.length > 3 ? ['…', ...operations.slice(-3)] : operations).join(
        ' → ',
      );
      const where = maskedText(ref.file ?? site.file) + ':' + p.line + (p.column ? ':' + p.column : '');
      const text =
        where +
        ' (' +
        p.side +
        ' · ' +
        p.verification +
        ')' +
        (description ? ' via ' + description : '');
      proofs.push(text.slice(0, fitUtf8(text, 0, text.length, 315)));
      if (proofs.length === 3) break;
    }
    const row =
      'Try ' +
      check.label +
      (check.workflow ? ' · saved workflow step ' + check.workflow.step : '') +
      ' · ' +
      proofs.join(' / ');
    if (bytes + Buffer.byteLength(row) > 1900) break;
    bytes += Buffer.byteLength(row);
    lines.push(row);
  }
  const fileCount = report.sites.filter((s) => s.scope === 'file').length;
  const footer = [
    report.coverage.covered +
      ' of ' +
      report.coverage.total +
      (fileCount === report.coverage.total && fileCount
        ? fileCount === 1
          ? ' selected file reached by these recordings.'
          : ' selected files reached by these recordings.'
        : fileCount
          ? ' selected files and positions reached by these recordings.'
          : ' source locations covered by these recorded checks.') +
      ' Verify the result in the version under review.',
  ];
  if (report.context?.left && report.coverage.recommendedRevision?.reviewed)
    footer.push(
      report.coverage.recommendedRevision.reviewed +
        ' locations in the suggested checks match resulting source.',
    );
  if (report.coverage.earlierOnly)
    footer.push(report.coverage.earlierOnly + ' matched only the earlier source.');
  if (report.coverage.limitedBy.length || report.context?.omittedFiles || report.context?.omittedSites)
    footer.push('The evidence shown is partial.');
  if (report.context?.otherSites)
    footer.push('Other edit sites without eligible request receipts were excluded.');
  let remaining = 3072 - Buffer.byteLength([...lines, ...footer].join('\n')) - 1;
  function append(line) {
    const text = clip(line, 300),
      cost = Buffer.byteLength(text) + 1;
    if (cost <= remaining) {
      lines.push(text);
      remaining -= cost;
    }
  }
  for (const pair of report.comparisons ?? []) {
    const describe = (side) =>
      side.examples.map((e) => (pair.metric === 'http' ? 'HTTP ' + e.value : e.value)).join(', ') +
      (side.distinct > side.examples.length ? ' and others' : '');
    append(
      'Observed ' +
        clip(pair.operation, 65) +
        ' for ' +
        clip(pair.action, 65) +
        ' · earlier ' +
        describe(pair.before) +
        ' · resulting ' +
        describe(pair.after) +
        '. Inputs may differ.',
    );
  }
  for (const example of report.fileExamples ?? []) {
    append(
      'Recorded file use · ' +
        example.label +
        ' · ' +
        maskedText(report.sites[example.site].file) +
        ':' +
        example.line +
        ' · ' +
        example.operation,
    );
  }
  for (const d of report.declarations ?? [])
    append(
      'Open project ' +
        d.kind +
        ' declaration · ' +
        d.label +
        ' · ' +
        maskedText(report.sites[d.site][d.side].file ?? report.sites[d.site].file) +
        ':' +
        d.line,
    );
  for (const finding of report.findings ?? [])
    append(
      'Local scan · ' +
        finding.title +
        ' · ' +
        maskedText(report.sites[finding.site].file) +
        ':' +
        finding.line,
    );
  return [...lines, ...footer];
}
