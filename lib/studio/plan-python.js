import path from 'node:path';
function publicRequirements(text) {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+#.*$/, '').trim())
    .filter((line) => line && !line.startsWith('#'));
  const requirement =
    /^[A-Za-z0-9][A-Za-z0-9_.-]*(?:\[[A-Za-z0-9_., -]+\])?(?:\s*(?:===|==|!=|~=|<=|>=|<|>)\s*[A-Za-z0-9_.+*!-]+(?:\s*,\s*(?:===|==|!=|~=|<=|>=|<|>)\s*[A-Za-z0-9_.+*!-]+)*)?(?:\s*;\s*[A-Za-z0-9_.!<>= '\"()~-]+)?$/;
  return lines.every((l) => l.length <= 500 && requirement.test(l)) ? lines : null;
}
import { parse as parseToml } from 'smol-toml';
import { pythonVersion } from './versions.js';
export async function planPython({
  dir,
  has,
  text,
  read,
  nearest,
  sub,
  oci,
  join,
  entryInfo,
  python,
  many,
}) {
  const entryFile = entryInfo && path.posix.relative(dir || '.', entryInfo.file),
    entry = (!many && ['pyproject.toml', 'requirements.txt'].find(has)) || entryFile,
    t = sub(entry, 'Python');
  t.applicationEntry = !!entryInfo;
  if (entryInfo) {
    const at = path.posix.dirname(entryInfo.file);
    t.sourceDir = at === '.' ? '' : at;
    t.programFile = entryInfo.file;
  }
  const srcLayout = entryFile?.startsWith('src/');
  const importRoot = srcLayout ? join(dir, 'src') : dir;
  const moduleName = entryFile
    ?.replace(srcLayout ? /^src\// : /^\.\//, '')
    .replace(/\.py$/, '')
    .replaceAll('/', '.');
  try {
    const py = has('pyproject.toml') ? parseToml(await text('pyproject.toml')) : {};
    const infer =
      entryInfo &&
      !has('requirements.txt') &&
      !has('pyproject.toml') &&
      !['uv.lock', 'poetry.lock', 'Pipfile.lock'].some(has);
    const inferred = infer ? python.requirements(entryInfo) : null;
    const pyPin = nearest('.python-version'),
      runtime = pythonVersion(
        pyPin ? (await read(pyPin)).trim() : inferred?.pin,
        py.project?.['requires-python'],
      );
    if (!pyPin && inferred?.pin) runtime.requirements[0].file = inferred.pinFile;
    const code = entryFile ? await text(entryFile) : '';
    const declaredScripts = Object.keys(py.project?.scripts ?? py.tool?.poetry?.scripts ?? {});
    if (!entryFile && declaredScripts.length > 1)
      throw new Error(
        'This package declares multiple console scripts. Select an entry point in a launch recipe.',
      );
    const cli = declaredScripts[0],
      asgi = entryInfo?.framework === 'FastAPI',
      flask = entryInfo?.framework === 'Flask',
      flet = entryInfo?.framework === 'Flet',
      streamlit = entryInfo?.framework === 'Streamlit';
    const symbol = entryInfo?.webObject ?? /^\s*(\w+)\s*=\s*(?:FastAPI|Flask)\s*\(/m.exec(code)?.[1];
    if (asgi && !symbol) throw Error('Declare the ASGI application object in a launch recipe.');
    const django = entryInfo?.framework === 'Django';
    const install = has('requirements.txt')
      ? [['python', '-m', 'pip', 'install', '--target', '/tmp/tc-python', '-r', 'requirements.txt']]
      : [];
    if (py.project) install.push(['python', '-m', 'pip', 'install', '--target', '/tmp/tc-python', '.']);
    if (!entryFile && !cli) throw new Error('Python package has no declared application entry point.');
    const locks = ['uv.lock', 'poetry.lock', 'Pipfile.lock'].filter(has);
    if (locks.length > 1) throw new Error('Conflicting Python environment lockfiles.');
    const lock = locks[0];
    if (lock) {
      const tools = {
        'uv.lock': [
          'uv',
          'uv==0.8.22',
          ['sync', '--locked', '--no-dev', '--no-managed-python', '--python', '/usr/local/bin/python'],
        ],
        'poetry.lock': ['poetry', 'poetry==2.2.1', ['install', '--no-interaction', '--only', 'main']],
        'Pipfile.lock': ['pipenv', 'pipenv==2025.0.4', ['sync']],
      };
      const [tool, pkg, cmd] = tools[lock];
      install.splice(
        0,
        install.length,
        ['python', '-m', 'venv', '/tmp/tc-manager'],
        ['/tmp/tc-manager/bin/pip', 'install', pkg],
        ['/tmp/tc-manager/bin/' + tool, ...cmd],
      );
      runtime.requirements.push({ tool, value: pkg, file: join(dir, lock) });
    }
    let wheels = inferred?.requirements.map((p) => p.name);
    if (!lock && !py.project && has('requirements.txt')) {
      const declared = publicRequirements(await text('requirements.txt'));
      if (declared) {
        wheels = declared;
        if (asgi && !wheels.some((name) => /^uvicorn(?:\W|$)/i.test(name))) wheels.push('uvicorn');
        install.length = 0;
        if (flet) {
          wheels.push('flet[web]');
          if (
            entryInfo.legacyFlet &&
            declared.some((n) => /^flet(?:\[.*?\])?\s*==\s*0\.28\.3(?:\s|;|$)/i.test(n))
          )
            wheels.push('fastapi<0.145');
        }
      }
    }
    const port = entryInfo?.listener?.port ?? 8000;
    const interpreter = lock ? './.venv/bin/python' : 'python';
    const args = django
      ? [interpreter, entryFile, 'runserver', '127.0.0.1:8000', '--noreload']
      : streamlit
        ? [
            interpreter,
            '-m',
            'streamlit',
            'run',
            entryFile,
            '--server.address=127.0.0.1',
            '--server.port=8000',
            '--server.headless=true',
          ]
        : asgi
          ? [
              interpreter,
              '-m',
              'uvicorn',
              moduleName + ':' + symbol,
              '--host',
              '127.0.0.1',
              '--port',
              String(port),
            ]
          : flask
            ? [
                interpreter,
                '-m',
                'flask',
                '--app',
                moduleName + (symbol ? ':' + symbol : ''),
                'run',
                '--port',
                String(port),
              ]
            : cli
              ? [(lock ? './.venv/bin/' : '/tmp/tc-python/bin/') + cli]
              : entryFile?.includes('/') &&
                  moduleName?.split('.').every((n) => /^[A-Za-z_]\w*$/.test(n))
                ? [interpreter, '-u', '-m', moduleName]
                : [interpreter, '-u', entryFile];
    Object.assign(
      t,
      oci(
        'python:' + runtime.value + '-slim-bookworm',
        args,
        asgi || flask || flet || streamlit || django || entryInfo?.listener ? 'web' : 'console',
        {
          runtime,
          pythonPath: '/work' + (importRoot ? '/' + importRoot : ''),
          framework: entryInfo?.framework,
          legacyFlet:
            entryInfo?.legacyFlet &&
            wheels?.some((p) => /^flet(?:\[.*?\])?\s*==\s*0\.28\.3(?:\s|;|$)/i.test(p)),
          wheelRequirements: wheels,
          port,
          ...(entryInfo?.listener && { httpListeners: [entryInfo.listener] }),
          install,
          probe: ['python', '--version'],
          requirements: [
            ...runtime.requirements,
            ...(!inferred && has('requirements.txt')
              ? [
                  {
                    tool: 'Python dependencies',
                    value: 'requirements.txt',
                    file: join(dir, 'requirements.txt'),
                  },
                ]
              : []),
            ...(inferred?.requirements ?? []).map((p) => ({
              tool: 'Python package',
              value: p.name,
              file: p.file,
            })),
          ],
        },
      ),
    );
    if (flet) t.kind = 'Flet application';
    if (inferred?.requirements.length)
      t.notes.push(
        'Package names were matched to imports reachable from ' +
          entryFile +
          '. The sandbox resolves compatible binary wheels.',
      );
  } catch (e) {
    t.blocked = e.message;
  }
}
