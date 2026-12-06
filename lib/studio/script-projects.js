import { capturedNodeListener } from './http-listeners.js';
import { nodeEntry } from './node-entry.js';
import semver from 'semver';
import path from 'node:path';
import { resolveNode } from './versions.js';

export async function scriptProjects({ dir, local, text, read, nearest, add, oci, snapshot, join }) {
  const has = (n) => local.includes(n);
  const file = (n) => join(dir, n);
  const php = has('composer.json') || has('index.php') || snapshot.files.has(file('public/index.php'));
  if (
    php &&
    !(dir.endsWith('public') && snapshot.files.has(path.posix.join(dir, '..', 'composer.json')))
  ) {
    const root = snapshot.files.has(file('public/index.php')) ? 'public' : '.';
    const entry = has('composer.json')
      ? 'composer.json'
      : root === 'public'
        ? 'public/index.php'
        : 'index.php';
    const t = add(entry, 'PHP application');
    try {
      const pinFile = nearest('.php-version'),
        pin = pinFile ? (await read(pinFile)).trim() : null;
      if (pin && !/^([78])\.\d{1,2}(?:\.\d{1,2})?$/.test(pin))
        throw Error('The PHP version declaration needs a supported PHP release.');
      const m = has('composer.json') ? JSON.parse(await text('composer.json')) : null;
      const publicEntry = snapshot.files.has(
        file(root === 'public' ? 'public/index.php' : 'index.php'),
      );
      if (!publicEntry)
        throw Error(
          'No PHP web front controller was found. Declare the application command in a launch recipe.',
        );
      const requirements = [
        { tool: 'PHP', value: pin || m?.require?.php || '8.3 (default)', file: pinFile || file(entry) },
      ];
      const constraint = m?.require?.php || '*',
        normalized = String(constraint)
          .replaceAll('|', '||')
          .replace(/\|{3,}/g, '||')
          .replace(/,\s*/g, ' ');
      let phpVersion = pin || m?.config?.platform?.php;
      if (phpVersion && !/^[78]\.\d+(?:\.\d+)?$/.test(phpVersion))
        throw Error('Invalid PHP platform version in the project.');
      if (!phpVersion)
        phpVersion = ['8.3', '8.4', '8.5', '8.2', '8.1', '8.0', '7.4'].find(
          (v) =>
            semver.validRange(normalized, { loose: true }) &&
            semver.satisfies(v + '.99', normalized, { loose: true }),
        );
      if (!phpVersion)
        throw Error(
          'No supported PHP runtime matches ' +
            constraint +
            '. Declare .php-version or a matching container image.',
        );
      Object.assign(
        t,
        oci('php:' + phpVersion + '-cli', ['php', '-S', '127.0.0.1:8000', '-t', root], 'web', {
          composer: !!m,
          port: 8000,
          probe: ['php', '--version'],
          install: m
            ? [
                [
                  'composer',
                  'install',
                  '--no-interaction',
                  '--no-plugins',
                  '--no-scripts',
                  '--prefer-dist',
                ],
              ]
            : [],
          build: m ? [['composer', '--no-plugins', 'check-platform-reqs']] : [],
          requirements,
        }),
      );
    } catch (e) {
      t.blocked = e.message;
    }
  }
  if (!php && !nearest('composer.json') && has('main.php')) {
    const versionFile = nearest('.php-version'),
      pin = versionFile ? (await read(versionFile)).trim() : '8.3',
      t = add('main.php', 'PHP program');
    if (!/^[78]\.\d+(?:\.\d+)?$/.test(pin)) t.blocked = 'Declare a supported PHP version.';
    else
      Object.assign(
        t,
        oci('php:' + pin + '-cli', ['php', 'main.php'], 'console', {
          programFile: file('main.php'),
          probe: ['php', '--version'],
          requirements: [{ tool: 'PHP', value: pin, file: versionFile || file('main.php') }],
        }),
      );
  }
  const rack = has('config.ru'),
    ruby = rack ? 'config.ru' : ['main.rb', 'app.rb'].find(has);
  if (ruby) {
    const versionFile = nearest('.ruby-version'),
      pin = versionFile ? (await read(versionFile)).trim().replace(/^ruby-/, '') : '3.3';
    const t = add(ruby, rack ? 'Rack application' : 'Ruby application');
    if (!/^[23]\.\d{1,2}(?:\.\d{1,2})?$/.test(pin))
      t.blocked = 'Use a supported .ruby-version or provide an OCI launch recipe.';
    else if (rack && !has('Gemfile'))
      t.blocked = 'Declare the Rack server and dependencies in a Gemfile.';
    else {
      const bundled = has('Gemfile'),
        run = rack ? ['rackup', '-o', '127.0.0.1', '-p', '9292', 'config.ru'] : ['ruby', ruby];
      Object.assign(
        t,
        oci(
          'ruby:' + pin + '-bookworm',
          bundled ? ['bundle', 'exec', ...run] : run,
          rack ? 'web' : 'console',
          {
            port: rack ? 9292 : undefined,
            probe: ['ruby', '--version'],
            install: bundled ? [['bundle', 'install']] : [],
            requirements: [
              {
                tool: 'Ruby',
                value: versionFile ? pin : pin + ' (default)',
                file: versionFile || file(ruby),
              },
            ],
          },
        ),
      );
    }
  }
  if (!has('package.json') && !nearest('package.json')) {
    const candidates = local.filter((n) => /^(?:server|main|cli)\.(?:[cm]?[jt]s)$/.test(n));
    for (const entry of candidates) {
      const source = await text(entry);
      if (
        (!nodeEntry(source, entry).program ||
          local.some((n) => /\.html?$/i.test(n)) ||
          /\b(?:document|window)\./.test(source)) &&
        !/^(?:#![^\n]*\bnode\b)|(?:['"]node:[\w/]+['"])|\brequire\s*\(\s*['"](?:http|fs|path|process)['"]\s*\)/m.test(
          source,
        )
      )
        continue;
      const listener = await capturedNodeListener(snapshot, read, file(entry));
      const web = !!listener || /\b(?:createServer|listen)\s*\(/.test(source),
        pinFile = nearest('.nvmrc') || nearest('.node-version');
      const t = add(entry, 'Node application');
      try {
        const runtime = resolveNode(
          pinFile ? [{ file: pinFile, value: (await read(pinFile)).trim() }] : [],
          null,
        );
        Object.assign(
          t,
          oci(
            runtime.value ? 'node:' + runtime.value + '-bookworm-slim' : null,
            ['node', entry],
            web ? 'web' : 'console',
            {
              nodeProbe: true,
              observePort: web,
              port: web
                ? (listener?.port ?? (Number(/\.listen\(\s*(\d+)/.exec(source)?.[1]) || 3000))
                : undefined,
              ...(listener && { httpListeners: [listener] }),
              runtime,
              probe: ['node', '--version'],
              requirements: runtime.requirements,
            },
          ),
        );
      } catch (e) {
        t.blocked = e.message;
      }
    }
  }
}
