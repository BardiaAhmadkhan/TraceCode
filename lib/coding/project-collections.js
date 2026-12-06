import { firstPartySource, ModuleContext } from './module-context.js';
import { TaskSearch } from './task-search.js';
import { copyWording } from './request-language.js';
import { maskedText } from '../security/credentials.js';

const manifest =
  /\/(?:package\.json|pyproject\.toml|setup\.py|Cargo\.toml|go\.mod|pom\.xml|CMakeLists\.txt|mix\.exs|build\.gradle(?:\.kts)?)$/i;
const readme = /^readme(?:\.(?:md|rst|txt))?$/i;
const dependency =
  /\b(?:upstream|vendored|third[ -]party|dependenc(?:y|ies)|checked[ -]in|bundled|pinned|frameworks?|(?:complete|full)\s+.{0,65}?\b(?:sources?|librar(?:y|ies)))\b/i;
const location =
  /\b(?:under|within|inside|in|at|from|into)\s+(?:the\s+)?[\x60"']?(?:\.\/)?([\w@.-]+(?:\/[\w@.-]+)*)/gi;
const pathReference = /(?:^|[^\w./-])(?:\.\/)?([\w@.-]+(?:\/[\w@.-]+)+\.[A-Za-z][A-Za-z0-9]*)/g;
const words = (text) => text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
const common = new Set(
  'the and are for from file files into this that those under with you your should would make use using adds add change keep repair existing source code project function directory have task return'.split(
    ' ',
  ),
);
const concepts = (text) =>
  new Set(
    words(text)
      .filter((w) => w.length >= 3 && !common.has(w))
      .map((w) => (w.length > 4 ? w.replace(/s$/, '') : w)),
  );

export function guideOwner(view, query, excluded) {
  const wanted = concepts(query),
    candidates = [];
  for (const [file, terms] of view.descriptions) {
    if (excluded.has(file)) continue;
    const matched = [...wanted].filter((w) => terms.has(w));
    if (matched.length < 2) continue;
    const score = matched.reduce(
      (n, w) => n + Math.log1p((view.descriptions.size + 0.5) / (view.frequency.get(w) + 0.5)),
      0,
    );
    candidates.push({ file, score });
  }
  candidates.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file, 'en'));
  const first = candidates[0];
  if (!first || (candidates[1] && first.score < candidates[1].score * 1.2)) return null;
  const doc = view.atlas.docs.get(first.file),
    rows = view.search.rows(doc);
  if (!rows) return null;
  let best = 0,
    anchor = 1;
  for (let i = 0; i < Math.min(rows.length, 2048); i++) {
    if (rows[i].length > 1500) continue;
    const terms = concepts(rows[i]),
      score = [...terms].filter((t) => wanted.has(t)).length;
    if (score > best) {
      best = score;
      anchor = i + 1;
    }
  }
  return {
    file: first.file,
    anchor,
    depth: 0,
    follow: false,
    reason: 'Implementation path documented in the project guide',
  };
}

// The guide supplies a retrieval prior. Independent package metadata corroborates
// its location. Neither the guide nor this index can grant access to a file.
export function documentedCollection(search, excluded) {
  const { snapshot } = search;
  if (snapshot.partial || search.documents.length < 48) return null;
  const guides = search.documents.filter((d) => readme.test(d.file));
  if (guides.length !== 1 || excluded.has(guides[0].file) || guides[0].meta.size > 32768) return null;
  const packages = new Set();
  for (const { file } of search.documents) {
    if (manifest.test(file)) packages.add(file.slice(0, file.lastIndexOf('/')));
  }
  if (!packages.size) return null;
  const lines = search.rows(guides[0]);
  if (!lines) return null;
  const text = lines.join('\n');
  if (text.includes('█') || maskedText(text) !== text) return null;
  const documented = new Set();
  const namedCopies = new Set();
  for (const sentence of text.split(/(?:[.!?](?:\s+|$)|[\r\n;])/)) {
    const supplied = dependency.test(sentence);
    for (const match of sentence.matchAll(location)) {
      const dir = match[1].replace(/[.]+$/, '');
      if (!dir || dir.split('/').some((part) => part === '.' || part === '..')) continue;
      if (supplied) documented.add(dir);
      else {
        const named = /\b([\w.-]+)\s+sources?\s*$/i.exec(sentence.slice(0, match.index));
        if (
          named &&
          packages.has(dir) &&
          named[1].toLowerCase() === dir.split('/').at(-1).toLowerCase()
        )
          namedCopies.add(dir);
      }
    }
  }
  if (!documented.size) return null;
  const roots = new Set();
  for (const dir of packages) {
    const parent = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '';
    if (documented.has(dir) || documented.has(parent)) roots.add(dir);
  }
  // A second explicitly named source distribution may share a documented dependency directory.
  const parents = new Set(
    [...roots].filter((dir) => dir.includes('/')).map((dir) => dir.slice(0, dir.lastIndexOf('/'))),
  );
  for (const dir of namedCopies) if (parents.has(dir.slice(0, dir.lastIndexOf('/')))) roots.add(dir);
  if (!roots.size || roots.size > 48) return null;
  const local = new Map(),
    externalNames = new Set(),
    names = new Set();
  for (const root of roots) names.add(root.split('/').at(-1).toLowerCase());
  let bytes = 0;
  for (const doc of search.documents) {
    let dir = doc.file;
    while (dir.includes('/') && !roots.has(dir)) dir = dir.slice(0, dir.lastIndexOf('/'));
    if (roots.has(dir)) {
      externalNames.add(doc.lower.slice(doc.lower.lastIndexOf('/') + 1));
    } else {
      local.set(doc.file, doc.meta);
      bytes += doc.meta.size;
      if (local.size > 768 || bytes > 12 * 1024 * 1024) return null;
    }
  }
  if (search.documents.length - local.size < local.size) return null;
  // A monorepo with no independently documented application source stays global.
  if (![...text.matchAll(pathReference)].some((m) => local.has(m[1]) && firstPartySource(m[1])))
    return null;
  const index = new TaskSearch({ ...snapshot, files: local }, search.searchBytes);
  const namedFiles = new Set([...text.matchAll(pathReference)].map((m) => m[1]));
  const descriptions = new Map(),
    frequency = new Map();
  for (const sentence of text.split(/(?:[.!?](?:\s+|$)|[\r\n;])/)) {
    const references = [
      ...new Set(
        [...sentence.matchAll(pathReference)]
          .map((m) => m[1])
          .filter((f) => local.has(f) && firstPartySource(f)),
      ),
    ];
    if (references.length !== 1 || sentence.length > 700 || descriptions.size >= 64) continue;
    const file = references[0],
      terms = descriptions.get(file) ?? new Set();
    for (const word of concepts(sentence)) terms.add(word);
    descriptions.set(file, terms);
  }
  for (const terms of descriptions.values())
    for (const word of terms) frequency.set(word, (frequency.get(word) ?? 0) + 1);
  const paths = [...local.keys()]
    .filter((f) => firstPartySource(f) || /\.html?$/i.test(f))
    .sort((a, b) => Number(namedFiles.has(b)) - Number(namedFiles.has(a)) || a.localeCompare(b, 'en'));
  return {
    search: index,
    atlas: new ModuleContext(index),
    guide: guides[0].file,
    roots,
    names,
    externalNames,
    paths,
    descriptions,
    frequency,
  };
}

export function targetsCollection(view, task) {
  if (!view) return false;
  const q = task.toLowerCase().replaceAll('\\', '/');
  if (
    copyWording(task).current ||
    /\b(?:anywhere|everywhere|whole repository|all packages|all modules)\b/i.test(task)
  )
    return false;
  const tokens = new Set(
    [...words(q), ...q.matchAll(/[\p{L}\p{N}_]+(?:[-.][\p{L}\p{N}_]+)+/gu)].map((t) =>
      typeof t === 'string' ? t : t[0],
    ),
  );
  for (const name of view.names) if (tokens.has(name) || q.includes(name + '/')) return false;
  for (const root of view.roots) if (q.includes(root.toLowerCase() + '/')) return false;
  // Explicit source requests keep global basename ambiguity and exact-path resolution.
  for (const match of q.matchAll(/[\w@.-]+\.[a-z][\w-]*/g))
    if (view.externalNames.has(match[0])) return false;
  return true;
}

// Exclude standalone preservation and dependency-location clauses from retrieval only.
// The unaltered user brief is always delivered to the assistant.
export function collectionQuery(task) {
  const clauses = task.match(/(?:[^.!?\n]|\.(?!\s|$))+(?:[.!?](?=\s|$)|$)|[^\n]+/g) ?? [];
  return clauses
    .filter((part) => {
      const s = part.trim();
      if (
        /\b(?:but|instead|then)\b|\band\s+(?:add|change|repair|fix|edit|implement|make|update)\b/i.test(
          s,
        )
      )
        return true;
      if (/^(?:preserve|leave unchanged|do not modify|don't modify)\s/i.test(s)) return false;
      if (
        /^(?:the\s+)?[\w./\x60-]+\s+(?:directory|folder|tree)\s+(?:contains|holds|stores)\b/i.test(s) &&
        dependency.test(s)
      )
        return false;
      return true;
    })
    .join(' ')
    .trim();
}
