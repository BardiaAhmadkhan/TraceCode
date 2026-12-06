import path from 'node:path';
const properties = [
  'color',
  'backgroundColor',
  'fontSize',
  'fontWeight',
  'display',
  'gap',
  'padding',
  'borderRadius',
];
const text = (v, n) =>
  typeof v === 'string'
    ? v
        .replace(/[\x00-\x1f\x7f]/g, ' ')
        .trim()
        .slice(0, n)
    : '';
const pixels = (n) => (Number.isFinite(n) && n >= 0 && n <= 65536 ? Math.round(n) : null);
export function visualEvidence(p, raw) {
  if (!raw || typeof raw !== 'object') return null;
  const viewport = [pixels(raw.viewport?.[0]), pixels(raw.viewport?.[1])],
    box = [pixels(raw.box?.[0]), pixels(raw.box?.[1])];
  if (viewport.includes(null) || viewport.includes(0) || box.includes(null)) return null;
  const css = {};
  for (const key of properties) {
    const value = text(raw.css?.[key], 96);
    if (value && /^[\w\s#.,%()/-]+$/.test(value)) css[key] = value;
  }
  const rules = [];
  for (const rule of (Array.isArray(raw.rules) ? raw.rules : []).slice(0, 8)) {
    const file = text(rule?.file, 480),
      selector = text(rule?.selector, 130);
    if (
      !file ||
      !selector ||
      file.startsWith('/') ||
      file.includes('\\') ||
      file.split('/').includes('..')
    )
      continue;
    const local = path.posix.join(p.run.target?.dir ?? '', file);
    const measured = p.run?.styleFiles?.get('/' + file);
    const name =
      measured ?? (p.snapshot.files.has(local) ? local : p.snapshot.files.has(file) ? file : null);
    if (name) rules.push({ file: name, selector });
  }
  return { tag: text(raw.tag, 24), viewport, box, css, rules, limited: raw.limited === true };
}
