// Compare sampled spans of existing source with their observed multiplicities
// in the entire proposal. Whitespace and moving an intact block do not erase it.
const width = 13,
  sampleLimit = 1024,
  factor = 257;
let leading = 1;
for (let i = 1; i < width; i++) leading = Math.imul(leading, factor) >>> 0;
function hashAt(text, start) {
  let hash = 0;
  for (let i = 0; i < width; i++) hash = (Math.imul(hash, factor) + text.charCodeAt(start + i)) >>> 0;
  return hash;
}
function count(text, buckets, side) {
  if (text.length < width) return;
  let hash = hashAt(text, 0);
  for (let i = 0; ; i++) {
    const bucket = buckets.get(hash);
    if (bucket) for (const sample of bucket) if (text.startsWith(sample.value, i)) sample[side]++;
    if (i + width === text.length) break;
    hash =
      (Math.imul(hash - Math.imul(text.charCodeAt(i), leading), factor) +
        text.charCodeAt(i + width)) >>>
      0;
  }
}
export function largelyRewritten(before, after) {
  if (!before || before.length < 512 || before === after) return false;
  const a = before.replace(/\s+/gu, ''),
    b = after.replace(/\s+/gu, '');
  if (a.length < 256) return false;
  let prefix = 0,
    suffix = 0,
    shortest = Math.min(a.length, b.length);
  while (prefix < shortest && a.charCodeAt(prefix) === b.charCodeAt(prefix)) prefix++;
  while (
    suffix < shortest - prefix &&
    a.charCodeAt(a.length - 1 - suffix) === b.charCodeAt(b.length - 1 - suffix)
  )
    suffix++;
  if (prefix + suffix >= a.length * 0.36) return false;
  const samples = new Map(),
    buckets = new Map(),
    total = Math.min(sampleLimit, a.length - width + 1);
  for (let n = 0; n < total; n++) {
    const start = Math.floor((n * (a.length - width)) / (total - 1)),
      value = a.slice(start, start + width);
    let sample = samples.get(value);
    if (!sample) {
      sample = { value, weight: 0, old: 0, next: 0 };
      samples.set(value, sample);
      const h = hashAt(a, start);
      if (!buckets.has(h)) buckets.set(h, []);
      buckets.get(h).push(sample);
    }
    sample.weight++;
  }
  count(a, buckets, 'old');
  count(b, buckets, 'next');
  let retained = 0;
  for (const s of samples.values()) retained += s.weight * Math.min(1, s.next / s.old);
  return retained / total < 0.3;
}
