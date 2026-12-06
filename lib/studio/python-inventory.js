import { pythonListener } from './http-listeners.js';
import path from 'node:path';
import { parser } from '@lezer/python';

const posix = path.posix;
const standard = new Set(
  'abc aifc antigravity argparse array ast asynchat asyncio asyncore atexit audioop base64 bdb binascii binhex bisect builtins bz2 cProfile calendar cgi cgitb chunk cmath cmd code codecs codeop collections colorsys compileall concurrent configparser contextlib contextvars copy copyreg crypt csv ctypes curses dataclasses datetime dbm decimal difflib dis distutils doctest email encodings ensurepip enum errno faulthandler fcntl filecmp fileinput fnmatch fractions ftplib functools gc genericpath getopt getpass gettext glob graphlib grp gzip hashlib heapq hmac html http idlelib imaplib imghdr imp importlib inspect io ipaddress itertools json keyword lib2to3 linecache locale logging lzma mailbox mailcap marshal math mimetypes mmap modulefinder msilib msvcrt multiprocessing netrc nis nntplib nt ntpath nturl2path numbers opcode operator optparse os ossaudiodev pathlib pdb pickle pickletools pipes pkgutil platform plistlib poplib posix posixpath pprint profile pstats pty pwd py_compile pyclbr pydoc pydoc_data pyexpat queue quopri random re readline reprlib resource rlcompleter runpy sched secrets select selectors shelve shlex shutil signal site smtpd smtplib sndhdr socket socketserver spwd sqlite3 sre_compile sre_constants sre_parse ssl stat statistics string stringprep struct subprocess sunau symtable sys sysconfig syslog tabnanny tarfile telnetlib tempfile termios textwrap this threading time timeit tkinter token tokenize trace traceback tracemalloc tty turtle turtledemo types typing unicodedata unittest urllib uu uuid venv warnings wave weakref webbrowser winreg winsound wsgiref xdrlib xml xmlrpc zipapp zipfile zipimport zlib zoneinfo tomllib graphlib'.split(
    ' ',
  ),
);
// Imports and package names can differ. Only infer distributions with an explicit mapping.
const publicPackages = new Map(
  Object.entries({
    flet: 'flet[web]',
    pandas: 'pandas',
    numpy: 'numpy',
    scipy: 'scipy',
    sklearn: 'scikit-learn',
    xgboost: 'xgboost-cpu',
    catboost: 'catboost',
    lightgbm: 'lightgbm',
    joblib: 'joblib',
    openpyxl: 'openpyxl',
    reportlab: 'reportlab',
    msoffcrypto: 'msoffcrypto-tool',
    PyPDF2: 'PyPDF2',
    pypdf: 'pypdf',
    cryptography: 'cryptography',
    PIL: 'Pillow',
    yaml: 'PyYAML',
    requests: 'requests',
    httpx: 'httpx',
    flask: 'Flask',
    fastapi: 'fastapi',
    uvicorn: 'uvicorn',
    starlette: 'starlette',
    streamlit: 'streamlit',
    django: 'Django',
    sqlalchemy: 'SQLAlchemy',
    pydantic: 'pydantic',
    matplotlib: 'matplotlib',
    seaborn: 'seaborn',
    plotly: 'plotly',
    packaging: 'packaging',
    dateutil: 'python-dateutil',
    pytz: 'pytz',
    click: 'click',
    typer: 'typer',
    rich: 'rich',
    dotenv: 'python-dotenv',
    jinja2: 'Jinja2',
    bs4: 'beautifulsoup4',
    cv2: 'opencv-python-headless',
  }),
);
const supportPath =
  /(?:^|\/)(?:tests?|examples?|docs?|helpers?|helper_files|scripts|tools|build|backups?|fixtures)(?:\/|$)/i;
function analyze(code, file) {
  const imports = [],
    calls = new Set(),
    aliases = new Map(),
    strings = new Set(),
    guards = [],
    topCalls = [],
    assignedCalls = [];
  const tree = parser.parse(code);
  const value = (n) => code.slice(n.from, n.to);
  const stripped = (s) => s.replace(/^(['"])(.*?)\1$/, '$2');
  tree.iterate({
    enter(node) {
      const n = node.node;
      if (n.name === 'String') {
        const s = value(n);
        if (s.length < 180 && /\.py['"]$/.test(s)) strings.add(stripped(s));
        return false;
      }
      if (n.name === 'IfStatement') {
        const expr = n.getChild('BinaryExpression');
        if (expr) {
          const line = value(expr).replace(/\s/g, '');
          if (
            n.parent?.name === 'Script' &&
            /^(?:__name__==['"]__main__['"]|['"]__main__['"]==__name__)$/.test(line)
          )
            guards.push(n.from);
        }
      }
      if (n.name === 'CallExpression' && n.firstChild) {
        const callee = value(n.firstChild);
        if (/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(callee)) {
          calls.add(callee);
          if (n.parent?.name === 'ExpressionStatement' && n.parent.parent?.name === 'Script')
            topCalls.push(callee);
          if (
            n.parent?.name === 'AssignStatement' &&
            n.parent.parent?.name === 'Script' &&
            n.parent.firstChild?.name === 'VariableName'
          )
            assignedCalls.push([value(n.parent.firstChild), callee]);
        }
      }
      if (n.name !== 'ImportStatement') return;
      const parts = [];
      for (let c = n.firstChild; c; c = c.nextSibling)
        if (!['Comment', '(', ')'].includes(c.name)) parts.push(value(c));
      const isFrom = parts[0] === 'from',
        at = parts.indexOf('import'),
        prefix = isFrom ? parts.slice(1, at).join('') : '';
      for (const branch of parts
        .slice(at + 1)
        .join(' ')
        .split(',')) {
        const [raw, alias] = branch.trim().split(/\s+as\s+/),
          match = raw.replace(/\s/g, '');
        if (!match) continue;
        const name = isFrom ? prefix : match;
        imports.push({ name, member: isFrom ? match : null });
        aliases.set(
          alias || match.split('.')[0],
          isFrom ? prefix + '.' + match : alias ? match : match.split('.')[0],
        );
      }
      return false;
    },
  });
  const invoked = new Set(
    [...calls].map((s) => {
      const [head, ...rest] = s.split('.');
      return [aliases.get(head) ?? head, ...rest].join('.');
    }),
  );
  const flet = invoked.has('flet.app') || invoked.has('flet.run') || invoked.has('flet.app_async');
  const web = flet
    ? 'Flet'
    : invoked.has('django.core.management.execute_from_command_line')
      ? 'Django'
      : invoked.has('fastapi.FastAPI')
        ? 'FastAPI'
        : invoked.has('flask.Flask')
          ? 'Flask'
          : imports.some((i) => i.name === 'streamlit')
            ? 'Streamlit'
            : null;
  const pin = /sys\.version_info\s*\[\s*:2\s*\]\s*!=\s*\(\s*(3)\s*,\s*(\d+)\s*\)/.exec(code);
  const webObject = assignedCalls.find(([, callee]) => {
    const [head, ...rest] = callee.split('.');
    return ['fastapi.FastAPI', 'flask.Flask'].includes([aliases.get(head) ?? head, ...rest].join('.'));
  })?.[0];
  const listener = pythonListener(code, file, tree, guards, webObject);
  return {
    file,
    listener,
    imports,
    main: guards.length > 0,
    topCalls,
    webObject,
    framework: web ?? (listener?.kind === 'Python HTTP server' ? 'Python HTTP server' : null),
    legacyFlet: invoked.has('flet.app') || invoked.has('flet.app_async'),
    strings,
    buildPin: pin && pin[1] + '.' + pin[2],
  };
}
export async function pythonInventory(snapshot, read) {
  const files = new Map(),
    dirs = new Map();
  const sources = [...snapshot.files]
    .filter(([name]) => name.endsWith('.py'))
    .sort(
      ([a], [b]) =>
        Number(supportPath.test(a)) - Number(supportPath.test(b)) ||
        a.length - b.length ||
        a.localeCompare(b),
    );
  let total = 0;
  for (const [name, meta] of sources) {
    if (meta.size > 2 * 1024 * 1024 || files.size >= 1600 || total + meta.size > 24 * 1024 * 1024)
      continue;
    total += meta.size;
    const info = analyze(await read(name), name);
    files.set(name, info);
    const dir = posix.dirname(name) === '.' ? '' : posix.dirname(name);
    if (!dirs.has(dir)) dirs.set(dir, []);
    dirs.get(dir).push(info);
  }
  function entryScore(p) {
    const base = posix.basename(p.file, '.py');
    if (!p.main && !p.framework && !['main', 'app', '__main__'].includes(base)) return 0;
    return (
      (p.framework ? 80 : 0) +
      (p.main ? 10 : 0) +
      (/^(?:main|app|__main__)$|(?:^|[_-])main$/i.test(base) ? 30 : 0)
    );
  }
  function entries(dir) {
    const local = dirs.get(dir) ?? [];
    const options = local.filter((p) => entryScore(p) > 0);
    if (
      !options.length &&
      local.length === 1 &&
      local[0].topCalls.length &&
      !supportPath.test(local[0].file) &&
      !/(?:^|\/)test[_-]|_test\.py$/i.test(local[0].file)
    )
      return local;
    const best = Math.max(0, ...options.map(entryScore));
    return options.filter((p) => entryScore(p) === best);
  }
  function requirements(entry) {
    const pending = [entry],
      visited = new Set(),
      needed = new Map(),
      unknown = new Map();
    const entryDir = posix.dirname(entry.file);
    while (pending.length) {
      const next = pending.pop();
      if (visited.has(next.file)) continue;
      visited.add(next.file);
      for (const { name, member } of next.imports) {
        const offset = name.match(/^\.+/)?.[0].length ?? 0;
        const suffix = name.slice(offset).replaceAll('.', '/');
        const bases = offset
          ? [posix.join(posix.dirname(next.file), ...Array(offset - 1).fill('..'))]
          : [entryDir, posix.dirname(next.file), '.'];
        const locals = new Set();
        let projectModule = false;
        for (const base of bases) {
          const root = posix.join(base, suffix);
          const rootPart = posix.join(base, suffix.split('/')[0] ?? '');
          if (snapshot.files.has(rootPart + '.py') || snapshot.files.has(rootPart + '/__init__.py'))
            projectModule = true;
          for (const candidate of [
            root + '.py',
            posix.join(root, '__init__.py'),
            ...(member && member !== '*'
              ? [posix.join(root, member + '.py'), posix.join(root, member, '__init__.py')]
              : []),
          ]) {
            if (files.has(candidate)) locals.add(files.get(candidate));
            if (snapshot.files.has(candidate) && !files.has(candidate))
              throw Error(
                'Python source exceeded the analysis budget at ' +
                  candidate +
                  '. Declare project dependencies.',
              );
          }
        }
        if (locals.size) {
          pending.push(...locals);
          continue;
        }
        if (projectModule || offset) continue;
        const top = name.split('.')[0];
        if (standard.has(top) || top.startsWith('_')) continue;
        const distribution = publicPackages.get(top);
        if (!distribution) {
          unknown.set(top, next.file);
          continue;
        }
        if (!needed.has(distribution)) needed.set(distribution, next.file);
      }
    }
    if (unknown.size)
      throw Error(
        'Declare the distribution for ' +
          [...unknown]
            .slice(0, 8)
            .map(([n, f]) => n + ' (' + f + ')')
            .join(', ') +
          ' in requirements.txt or pyproject.toml.',
      );
    if (needed.has('fastapi') && !needed.has('uvicorn')) needed.set('uvicorn', entry.file);
    const requirements = [...needed].map(([name, file]) => ({
      name: name === 'flet[web]' && entry.legacyFlet ? 'flet[web]==0.28.3' : name,
      file,
    }));
    // Flet Web 0.28 calls FastAPI(openapi_prefix=...), removed in FastAPI 0.145.
    if (entry.legacyFlet && needed.has('flet[web]'))
      requirements.push({ name: 'fastapi<0.145', file: entry.file });
    const builder = [...files.values()].find(
      (p) =>
        p.buildPin &&
        [...p.strings].some((s) => posix.normalize(s) === posix.basename(entry.file)) &&
        posix.relative(entryDir, p.file).split('/')[0] !== '..',
    );
    return { requirements, pin: builder?.buildPin, pinFile: builder?.file };
  }
  function environment(dir) {
    for (let at = dir; ;) {
      if (
        ['pyproject.toml', 'requirements.txt', 'Pipfile'].some((f) =>
          snapshot.files.has(posix.join(at, f)),
        )
      )
        return { dir: at };
      if (!at) return null;
      const up = posix.dirname(at);
      at = up === '.' ? '' : up;
    }
  }
  return { entries, requirements, environment };
}
