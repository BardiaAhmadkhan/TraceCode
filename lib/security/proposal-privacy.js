import { matcher, addLiteralMatches, declaredRanges } from './private-fields.js';
import { sourcePrivacySpans } from './source-privacy.js';
import { maskedText, credentialSpans } from './credentials.js';

const review = { rule: 'privacy-inspection-limit', consent: true };
const knownRules = new Set([
  'service-key',
  'private-key',
  'connection-password',
  'assigned-secret',
  'request-credential',
  'declared-private',
  'personal-data-record',
  'classified-record',
]);
const placeholder =
  /^(?:null|undefined|true|false|redacted|masked|omitted|hidden|anonymous|not set|\*+|█+|<[^>]*>|\$\{[^}]*\}|\$[A-Za-z_]\w*)$/i;

export function concealedMatches(text, hits, forSearch = false) {
  if (!hits) return maskedText(text, [{ start: 0, end: text.length }], forSearch);
  const merged = [];
  for (const h of hits) {
    while (merged.length && merged.at(-1).end > h.start) {
      const earlier = merged.pop();
      h.start = Math.min(h.start, earlier.start);
    }
    merged.push(h);
  }
  return maskedText(text, merged, forSearch);
}

// One managed request owns these exact, locally identified values. Aho-Corasick
// permits one pass over a proposal regardless of how many inspected sources contributed.
export class ProposalPrivacy {
  #known = new Map();
  #size = 0;
  #index;
  #seen = new Set();
  #limited = false;
  revision = 0;
  get limited() {
    return this.#limited;
  }
  projection() {
    return [...this.#known.keys()];
  }
  get active() {
    return this.#known.size > 0 || this.#limited;
  }
  #remember(value, rule = 'request-credential') {
    if (
      !knownRules.has(rule) ||
      typeof value !== 'string' ||
      value.length < 4 ||
      placeholder.test(value)
    )
      return;
    // Short ordinary words in a general transport field are weak cross-file
    // evidence. A specifically declared private value has owner-supplied provenance.
    if (rule === 'request-credential' && value.length < 12 && !/[^a-z]/i.test(value)) return;
    const old = this.#known.get(value);
    if (old) {
      if (old === 'classified-record' && rule !== old) {
        this.#known.set(value, rule);
        this.revision++;
      }
      return;
    }
    const bytes = Buffer.byteLength(value);
    if (this.#known.size >= 256 || this.#size + bytes > 65536) {
      this.#limit();
      return;
    }
    this.#known.set(value, rule);
    this.#size += bytes;
    this.#index = undefined;
    this.revision++;
  }
  #limit() {
    if (!this.#limited) {
      this.#limited = true;
      this.revision++;
    }
  }
  seen(hash) {
    return this.#seen.has(hash);
  }
  observe(text, hash) {
    const fresh = !hash || !this.seen(hash);
    const spans = sourcePrivacySpans(text, true, fresh ? (v, r) => this.#remember(v, r) : undefined);
    if (spans.some((r) => r.rule === 'privacy-limit')) this.#limit();
    if (fresh && hash) {
      if (this.#seen.size >= 128) this.#seen.delete(this.#seen.values().next().value);
      this.#seen.add(hash);
    }
    return maskedText(text, spans);
  }
  #matches(text) {
    const hits = [];
    if (!this.#known.size) return hits;
    this.#index ??= matcher(this.#known.keys());
    if (!addLiteralMatches(hits, text, this.#index)) return null;
    // Suffixes can overlap. For display each position is concealed once.
    return hits;
  }
  conceal(text) {
    if (typeof text !== 'string' || !this.active) return text;
    if (this.#limited) return maskedText(text, [{ start: 0, end: text.length }]);
    const hits = this.#matches(text);
    return concealedMatches(text, hits);
  }
  // Only needed for a literal containing the actual display mask character.
  // Apply both redaction stages at the same offsets as the visible text, using
  // an unsearchable sentinel so even original mask glyphs in private fields stay hidden.
  searchableText(text) {
    if (this.#limited) return maskedText(text, [{ start: 0, end: text.length }], true);
    const spans = sourcePrivacySpans(text);
    const searchable = maskedText(text, spans, true);
    if (!this.active) return searchable;
    return concealedMatches(searchable, this.#matches(maskedText(text, spans)), true);
  }
  #inventory(text) {
    const counts = new Map(),
      hits = this.#matches(text);
    if (!hits) return null;
    if (!hits.length) return counts;
    const fields = credentialSpans(text);
    if (fields.some((s) => s.rule === 'privacy-limit')) return null;
    // Hits are ordered by end position. A covered occurrence remains private
    // even if another same-valued occurrence elsewhere in the file is public.
    let p = 0;
    for (const h of hits) {
      while (p < fields.length && fields[p].end < h.end) p++;
      const key = text.slice(h.start, h.end);
      let row = counts.get(key);
      if (!row) {
        row = { exposed: 0, covered: 0 };
        counts.set(key, row);
      }
      if (p < fields.length && fields[p].start <= h.start) row.covered++;
      else row.exposed++;
    }
    return counts;
  }
  // Exact retained lines matter even for declarations such as a numeric value
  // or a prose paragraph, which may have no usable credential-shaped literal.
  static uncoveredDeclaration(before, after) {
    if (!before.includes('@tracecode-private') || !after || before === after) return false;
    const tally = (text, eligible) => {
      const normalized = text.replace(/\r\n|[\r\u2028\u2029]/g, '\n');
      const spans = declaredRanges(normalized, () => {});
      if (!spans) return null;
      const rows = new Map();
      let start = 0,
        p = 0;
      for (const line of normalized.split('\n')) {
        const key = line.trim();
        while (p < spans.length && spans[p].end <= start) p++;
        const privateLine =
          !!key && p < spans.length && start >= spans[p].start && start < spans[p].end;
        if (key && (eligible ? eligible.has(key) : privateLine)) {
          const row = rows.get(key) ?? [0, 0];
          row[Number(privateLine)]++;
          rows.set(key, row);
        }
        start += line.length + 1;
      }
      return rows;
    };
    const original = tally(before);
    if (!original) return true;
    if (!original.size) return false;
    const previous = tally(before, original),
      next = tally(after, original);
    if (!previous || !next) return true;
    for (const [line, [outside, inside]] of next) {
      const [oldOutside, oldInside] = previous.get(line);
      if (inside < oldInside && outside > oldOutside) return true;
    }
    return false;
  }
  introduced(before, after) {
    if (before === after || !after) return null;
    if (ProposalPrivacy.uncoveredDeclaration(before, after))
      return { rule: 'private-value-copy', consent: false };
    if (!this.active) return null;
    const next = this.#inventory(after);
    if (!next) return review;
    if (!next.size) return this.#limited ? review : null;
    const previous = this.#inventory(before);
    if (!previous) return review;
    let possible = null;
    for (const [value, now] of next) {
      const old = previous.get(value);
      if (now.exposed <= (old?.exposed ?? 0) && (!old?.covered || now.covered || !now.exposed))
        continue;
      if (this.#known.get(value) === 'classified-record')
        possible = { rule: 'classified-record', consent: true };
      else return { rule: 'private-value-copy', consent: false };
    }
    return possible ?? (this.#limited ? review : null);
  }
  protect(terminal) {
    terminal.includeKnown(this.#known.keys(), this.#limited);
    return terminal;
  }
  clear() {
    this.#known.clear();
    this.#seen.clear();
    this.#index = undefined;
    this.#limited = false;
    this.#size = 0;
    this.revision++;
  }
}
