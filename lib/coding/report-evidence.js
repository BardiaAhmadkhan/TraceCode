import { firstPartySource } from './module-context.js';
import { deliverableContract } from './request-scope.js';

const requestedValue =
  /\b(?:determine|identify|calculate|record|give|report|which|what)\s+.{3,330}?(?=[.!?](?:\s|$)|\n|$)/gi;
const address = /\b(?:URLs?|URIs?|permalinks?|web addresses?|page links?)\b/i;
const fieldName = /\b(?:header|field|property|parameter|key)\b.{0,72}\b(?:URL|URI|link|address)\b/i;
const addressTerms = new Set(['url', 'uri', 'path', 'link', 'permalink', 'route', 'canonical']);
const encode =
  /\b(?:urlquote|quote|quote_plus|encodeURI(?:Component)?|rawurlencode|urlencode|PathEscape|EscapeDataString|encodePath|encode_path)\s*\(/i;
const join =
  /\b(?:urljoin|url_join|ResolveReference|Url\.JoinPath|URI\.resolve|new\s+(?:URL|Uri))\s*\(/i;
const baseValue =
  /\b(?:base(?:Url|Uri|Path)?|origin|host|site_url|canonical_url|rootUrl|base_url|root_url)\b/i;
const returnOrAssign = /\breturn\b|(?<![=!<>])=(?!=)|=>/;

function sourceSeed(file, line, reason) {
  return {
    file,
    anchor: line,
    first: Math.max(1, line - 3),
    last: line + 2,
    reason,
    moduleHint: true,
    follow: false,
    depth: 1,
  };
}

const durationTerms = new Set([
  'time',
  'duration',
  'durat',
  'second',
  'minute',
  'interval',
  'format',
  'short',
  'human',
  'compact',
  'clock',
]);
const durationUnits =
  /(?:%|\/\/|\/)\s*60\b|\bdivmod\s*\([^)]*,\s*60\s*\)|\b(?:ToMinutes|TotalMinutes)\b/i;
const paddedDisplay = /%0?2[di]|:\s*0?2d\b|\.padStart\s*\(\s*2|\bD2\b|strftime\s*\(\s*['"][^'"]*%M:%S/i;
const compareWindow = (a, b) =>
  b.weight - a.weight || a.doc.order - b.doc.order || a.symbol.line - b.symbol.line;

// Retain only the highest-ranked declarations before reading source. A repository
// with thousands of URL helpers still contributes at most 96 short windows.
function transformationSites(search, blocked, duration) {
  const terms = duration ? durationTerms : addressTerms;
  const declarations = [];
  const relevantName = duration ? /second|duration|minute|interval/i : /(?:url|uri|permalink)/i;
  const purposeName = duration ? /format|short|human|display|render/i : /canonical|pretty|public/i;
  for (const doc of search.declarations.candidates(terms, terms)) {
    if (blocked.has(doc.file) || !firstPartySource(doc.file)) continue;
    for (const [i, symbol] of doc.symbols.entries()) {
      if (!symbol.words.some((w) => terms.has(w))) continue;
      const weight = Number(relevantName.test(symbol.name)) * 2 + Number(purposeName.test(symbol.name));
      const item = { doc, symbol, end: doc.symbols[i + 1]?.line, weight };
      if (declarations.length === 96 && compareWindow(item, declarations[95]) >= 0) continue;
      let left = 0,
        right = declarations.length;
      while (left < right) {
        const mid = (left + right) >> 1;
        if (compareWindow(item, declarations[mid]) < 0) right = mid;
        else left = mid + 1;
      }
      declarations.splice(left, 0, item);
      if (declarations.length > 96) declarations.pop();
    }
  }
  const shapes = {};
  for (const { doc, symbol, end, weight } of declarations) {
    const rows = search.rows(doc);
    if (!rows) continue;
    const last = Math.min(rows.length, symbol.line + 36, (end ?? Infinity) - 1);
    for (let n = symbol.line; n <= last; n++) {
      const row = rows[n - 1];
      if (row.length > 600 || /^\s*(?:#|\/\/|\/\*|\*|"""|''')/.test(row) || !returnOrAssign.test(row))
        continue;
      let kind;
      if (duration) {
        if (!paddedDisplay.test(row)) continue;
        const body = rows.slice(Math.max(symbol.line - 1, n - 6), n).join('\n');
        if (durationUnits.test(body)) kind = 'display';
      } else if (join.test(row) && baseValue.test(row)) kind = 'canonical';
      else if (encode.test(row)) kind = 'encoded';
      if (!kind) continue;
      const score =
        Number(/\breturn\b/.test(row)) * 2 +
        weight +
        Number(kind === 'canonical' && /canonical/i.test(symbol.name));
      if (!shapes[kind] || score > shapes[kind].score)
        shapes[kind] = { file: doc.file, line: n, score };
    }
  }
  return shapes;
}
export function reportValueEvidence(search, atlas, task, blocked) {
  if (search.documents.length < 48) return null;
  const contract = deliverableContract(task);
  if (!contract?.output) return null;
  const clauses = Array.from(task.matchAll(requestedValue), (m) => m[0]).filter((q) =>
    /\b(?:returns?|gives?|sends?|supplies?|formats?|displays?|fields?|headers?|duration|URLs?|URIs?|permalinks?|page links?)\b/i.test(
      q,
    ),
  );
  const query = clauses.find((q) => {
    const literalRecord =
      /\b(?:from|in|within|of)\s+(?:the\s+)?(?:[\w./-]+\.(?:jsonl?|csv|ya?ml|toml|tsv)\b|(?:incident|record|attachment|spreadsheet|manifest|log)\b)/i.test(
        q,
      );
    return (
      !literalRecord ||
      /^calculate\b/i.test(q) ||
      /\b(?:calculates?|gives?|sends?|returns?|supplies?|generates?|formats?|displays?|renders?|computed|canonical|pretty)\b/i.test(
        q.replace(/^\w+\s+/, ''),
      )
    );
  });
  if (!query) return null;
  // An explicitly named data record takes the fast file path. Build the shared
  // code index only after identifying a second, independently requested value.
  search.index();
  if (!search.declarations) return null;
  const form = address.test(query) && !fieldName.test(query);
  const shapes = form || contract.compact ? transformationSites(search, blocked, !form) : {};
  if (shapes.display)
    return {
      seeds: [
        sourceSeed(shapes.display.file, shapes.display.line, 'Source formats the requested duration'),
      ],
    };
  if (shapes.encoded && shapes.canonical) {
    const a = shapes.encoded,
      b = shapes.canonical;
    return {
      seeds: [
        sourceSeed(a.file, a.line, 'Source encodes the generated address'),
        sourceSeed(b.file, b.line, 'Source joins an address to a site base'),
      ],
      pair: [
        { file: a.file, line: a.line },
        { file: b.file, line: b.line },
      ],
      guidance:
        contract.absolute ||
        contract.origins.length ||
        /\b(?:configured|deployed|production)\s+(?:site|host|address|origin)\b/i.test(query)
          ? 'The requested address uses a deployment base. Verify that the base belongs to the site named for this deliverable.'
          : 'Use the address representation returned by the named operation. Encoding a file path and joining it to a deployment base produce different values. For an unspecified customer site, report the generated value and explain any deployment-dependent form separately.',
    };
  }
  const notes = search.notes,
    choice = search.wordingChoice;
  try {
    const hints = [
      ...search.implementationHints(query, 'general', blocked, new Set()),
      ...atlas.concepts(query, blocked),
    ];
    const picked = hints.find((h) => !blocked.has(h.file) && firstPartySource(h.file));
    return picked
      ? {
          seeds: [
            sourceSeed(picked.file, picked.anchor, 'Implementation for the requested report value'),
          ],
        }
      : null;
  } finally {
    search.notes = notes;
    search.wordingChoice = choice;
  }
}
