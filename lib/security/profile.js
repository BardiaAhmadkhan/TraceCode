import { declaredPackages } from './declarations.js';
const messages = {
  browser: 'Keep credentials out of browser bundles. Render user text through text-safe APIs.',
  server:
    'Validate outside inputs at the server boundary and check authorization for affected records.',
  identity: 'Keep the existing sign-in, session and ownership checks in the request path.',
  database:
    'Bind query values as parameters and keep database credentials in private runtime configuration.',
  native:
    'Validate external files and lengths before parsing them. Preserve existing bounds and permission checks.',
  files: 'Keep file access inside the intended directory and validate incoming filenames.',
  deployment:
    'Keep deployment credentials in the secret store and retain least-privilege service permissions.',
};
const baseline =
  'Keep credentials out of source and logs. Preserve existing security checks when changing code.';
const manifest =
  /^(?:package\.json|pyproject\.toml|requirements[^/]*\.txt|composer\.json|Cargo\.toml|go\.mod|pom\.xml|build\.gradle(?:\.kts)?|[^/]+\.(?:csproj|fsproj|sln)|Gemfile|CMakeLists\.txt)$/i;
const base = (f) => f.split('/').at(-1);
const dir = (f) => (f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '');
export const isManifest = (f) => manifest.test(base(f));
export function fileSignals(file) {
  const f = file.toLowerCase(),
    a = new Set();
  if (
    /\.(?:html?|css|scss|sass|vue|svelte|astro|jsx|tsx)$/.test(f) ||
    /(?:^|\/)(?:components|frontend|ui)\//.test(f)
  )
    a.add('browser');
  if (/\.(?:sql|prisma)$/.test(f) || /(?:^|\/)(?:migrations|database|queries|repositories)\//.test(f))
    a.add('database');
  if (
    /(?:^|\/)(?:backend|api|routes?|controllers?|server|middleware)(?:[./]|$)/.test(f) ||
    /\.(?:php|aspx)$/.test(f)
  )
    a.add('server');
  if (/(?:^|[/. _-])(?:auth|oauth|login|session|permissions?|identity)(?:[./_-]|$)/.test(f))
    a.add('identity');
  if (/\.(?:c|cpp|cxx|cc|h|hpp|rs)$/.test(f)) a.add('native');
  if (/(?:^|\/)(?:uploads?|downloads?|storage)(?:[./]|$)/.test(f)) a.add('files');
  if (/(?:^|\/)(?:dockerfile|compose\.ya?ml|\.github\/workflows\/)/.test(f)) a.add('deployment');
  return [...a];
}
const dependencies = {
  browser: /^(?:react(?:-dom)?|vue|svelte|@angular\/core|vite|next|nuxt|@angular\/cli)$/,
  server:
    /^(?:express|fastify|koa|hono|flask|django|fastapi|spring-boot(?:-starter-web)?|laravel\/framework|axum|actix-web|gin|net\/http|aspnetcore|rails)$/,
  database:
    /^(?:pg|postgres|mysql2?|sqlite3|better-sqlite3|prisma|@prisma\/client|sequelize|knex|typeorm|sqlalchemy|psycopg2?|mongoose|diesel|sqlx|entityframeworkcore|doctrine\/orm|jdbc|gorm|postgresql|sqlite|sqlite3|npgsql|microsoft\.entityframeworkcore(?:\.[\w.]+)?)$/,
  identity:
    /^(?:passport(?:-.+)?|next-auth|@auth\/core|jsonwebtoken|jose|pyjwt|devise|spring-security(?:-core|-web)?|django-allauth)$/,
};
export function manifestSignals(file, text) {
  if (!isManifest(file)) return [];
  const names = declaredPackages(file, text).filter((n) => typeof n === 'string');
  return dependencySignals(names);
}
function dependencySignals(names) {
  return Object.entries(dependencies)
    .filter(([, match]) => names.some((n) => match.test(n.toLowerCase())))
    .map(([id]) => id);
}
export function importSignals(file, text) {
  const sample = text.slice(0, 49152),
    names = new Set();
  if (/\.[cm]?[jt]sx?$/i.test(file)) {
    for (const m of sample.matchAll(
      /(?:^|[;\n])[ \t]*(?:import\s+(?:(?:type\s+)?[\w*{},\s]{1,220}\s+from\s+)?[\x22\x27]([^\x22\x27\s]+)[\x22\x27]|(?:const|let|var)\s+[\w{},\s]{1,128}=\s*require\(\s*[\x22\x27]([^\x22\x27\s]+)[\x22\x27]\s*\))/g,
    ))
      names.add(m[1] ?? m[2]);
  } else if (/\.pyw?$/i.test(file)) {
    for (const m of sample.matchAll(/^[ \t]*(?:from|import)\s+([A-Za-z][\w]*)/gm)) names.add(m[1]);
  } else if (/\.rs$/i.test(file)) {
    for (const m of sample.matchAll(/^[ \t]*use\s+(\w+)::/gm)) names.add(m[1]);
  } else if (
    /\.(?:c|cc|cpp|h|hpp)$/i.test(file) &&
    /^[ \t]*#\s*include\s*[<\x22](?:sqlite3|libpq-fe)\.h/m.test(sample)
  )
    names.add('sqlite3');
  else if (/\.java$/i.test(file) && /^[ \t]*import\s+java\.sql\./m.test(sample)) names.add('jdbc');
  else if (/\.cs$/i.test(file)) {
    if (/^[ \t]*using\s+Microsoft\.EntityFrameworkCore\b/m.test(sample))
      names.add('entityframeworkcore');
    if (/^[ \t]*using\s+Microsoft\.AspNetCore\b/m.test(sample)) names.add('aspnetcore');
  } else if (/\.go$/i.test(file)) {
    if (/^[ \t]*(?:import\s+)?\x22database\/sql\x22/m.test(sample)) names.add('jdbc');
    if (/^[ \t]*(?:import\s+)?\x22net\/http\x22/m.test(sample)) names.add('net/http');
  }
  if (names.has('node:http') || names.has('node:https')) names.add('net/http');
  return dependencySignals([...names]);
}
export function inventory(files) {
  const roots = new Set(['']);
  for (const f of files) if (isManifest(f)) roots.add(dir(f));
  const scopes = new Map([...roots].map((r) => [r, new Set()]));
  for (const f of files) {
    const signals = fileSignals(f);
    if (signals.length) {
      const owner = ownerOf(f, scopes);
      for (const s of signals) scopes.get(owner).add(s);
    }
  }
  return scopes;
}
function ownerOf(file, scopes) {
  let folder = dir(file);
  while (folder && !scopes.has(folder)) folder = dir(folder);
  return folder;
}
const intent = {
  identity:
    /\b(?:login|sign[- ]?in|auth(?:orization|entication)?|tenant|session|access control|permissions?|passwords?|one[- ]time codes?|reset tokens?|csrf|bearer tokens?)\b/i,
  database: /\b(?:quer(?:y|ies)|database|sql|migration|storage model)\b/i,
  server: /\b(?:endpoint|API|handler|backend|server|route)\b/i,
  browser: /\b(?:interface|button|color|colour|font|spacing|layout|label|HTML|render)\b/i,
  files: /\b(?:upload|download|file path|file picker)\b/i,
  deployment: /\b(?:deploy|pipeline|release credential|CI configuration)\b/i,
  native: /\b(?:buffer|parser|memory allocation|native)\b/i,
};
function selectedFiles(packet) {
  const selection = packet?.selection;
  const focus = [
    ...new Set(
      [
        selection?.file,
        ...(packet?.ledger ?? [])
          .filter((r) => !r.depth)
          .slice(0, 12)
          .map((r) => r.file),
      ].filter((f) => typeof f === 'string'),
    ),
  ];
  return focus;
}
export function presentationOnly(packet, task) {
  const focus = selectedFiles(packet);
  const styles = focus.length && focus.every((f) => /\.(?:css|scss|sass|less)$/i.test(f));
  const appearance =
    /\b(?:colou?r|spacing|font|border|alignment|typography|padding|margin|contrast)\b/i;
  if (!styles && !appearance.test(task)) return false;
  const clauses = task.split(/[.;\n]|\b(?:and|then|also|while|plus|by|as well as)\b/i);
  return !clauses.some(
    (part) =>
      Object.entries(intent).some(([id, re]) => id !== 'browser' && re.test(part)) &&
      (!appearance.test(part) ||
        /\b(?:authenticate|authorize|validate|persist|deploy|restrict|encrypt)\b/i.test(part)),
  );
}
function authenticationAdvice(task, local) {
  const advice = [];
  if (
    /\b(?:password (?:reset|recovery)|(?:reset|recovery|session|csrf|invitation|verification|access|refresh|bearer|one[- ]time) (?:link|token|code|key|password)s?|otp)\b/i.test(
      task,
    )
  )
    advice.push(
      'Use cryptographically secure randomness for access tokens, recovery links and one-time codes.',
    );
  if (
    /\b(?:passwords?|passphrases?)\b/i.test(task) &&
    /\b(?:hash(?:es|ing)?|stor(?:e|ing|age)|verify|verifiers?|verification|persist|digest)\b/i.test(
      task,
    )
  )
    advice.push(
      'Store password verifiers with a salted, adaptive password hash such as Argon2id or scrypt.',
    );
  if (
    /\b(?:log(?:s|ging)?|diagnostics?|telemetry|audit)\b/i.test(task) &&
    (local.has('identity') ||
      /\b(?:auth\w*|credentials?|passwords?|headers?|tokens?|sessions?|API keys?)\b/i.test(task))
  )
    advice.push(
      'Record the event and a non-sensitive identifier. Omit passwords, authorization headers and private tokens from diagnostic output.',
    );
  return advice;
}
export function securityBrief(scopes, packet, task) {
  const focus = selectedFiles(packet);
  if (presentationOnly(packet, task))
    return 'Keep this visual edit scoped to presentation. Preserve existing data handling and keep credentials out of client assets.';
  const local = new Set(focus.flatMap(fileSignals)),
    nearest = new Set();
  for (const file of focus) for (const cap of scopes.get(ownerOf(file, scopes)) ?? []) nearest.add(cap);
  if (!focus.length) for (const caps of scopes.values()) for (const cap of caps) nearest.add(cap);
  const ranked = Object.keys(messages)
    .map((id, i) => ({
      id,
      i,
      score: (local.has(id) ? 5 : 0) + (nearest.has(id) ? 2 : 0) + (intent[id].test(task) ? 4 : 0),
    }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.i - b.i);
  const advice = authenticationAdvice(task, local);
  return [baseline, ...[...advice, ...ranked.map((x) => messages[x.id])].slice(0, 2)].join(' ');
}
