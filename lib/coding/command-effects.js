import { terminalFlow } from '../reasoning/terminal-flow.js';
import {
  windowsList,
  windowsScriptSteps,
  locationInstruction,
  locationOperand,
} from './terminal-language.js';
import { TerminalPrivacy } from '../security/terminal-text.js';
import { reviewTransfer } from './transfer-review.js';
import path from 'node:path';
import { readPlan, validCommand } from './read-command.js';
import { largelyRewritten } from './edit-retention.js';
import { gitArguments, npmArguments, projectRelative, sqlMutation } from './command-arguments.js';
import { javascriptEffects } from './javascript-effects.js';
import { shellShape, effectTargets } from './command-shape.js';

const copyScope =
  'Runs in a temporary project copy with the internet disconnected. Command changes stay in that copy.';
const nativeScope = 'Runs with the coding assistant’s requested permissions on this computer.';
const effects = {
  remove: ['Remove files', 'It may remove files or folders.'],
  replace: ['Change files', 'It may replace files or change who can access them.'],
  history: ['Change Git history', 'It may discard changes or rewrite saved project history.'],
  publish: ['Send data to another service', 'It attempts to send data to another service.'],
  credential: [
    'Use authentication information',
    'It may use authentication or session information. Recognized private values are concealed.',
  ],
  remote: [
    'Request a change on another service',
    'The requested method can change data on the receiving service.',
  ],
  network: ['Connect to another service', 'It attempts to make a network connection.'],
  install: ['Change packages', 'It can replace dependencies and run their installation steps.'],
  data: ['Change stored records', 'It may modify or remove database records.'],
  process: ['Manage processes', 'It may start, stop, or configure other processes.'],
  output: ['Write output', 'It may write or replace output files.'],
  indirect: [
    'Run project code',
    'The program can run further instructions. Their full effects depend on its inputs and implementation.',
  ],
};
const group = (s) => new Set(s.split(' '));
const vocab = {
  remove: group('rm rmdir del erase remove-item unlink truncate shred rd ri'),
  replace: group('mv cp move copy tee set-content out-file move-item copy-item chmod chown icacls reg'),
  network: group('curl wget ssh scp rsync invoke-webrequest invoke-restmethod ftp'),
  process: group('kill pkill taskkill systemctl service start-process kubectl docker'),
  package: group('npm pnpm yarn bun pip pip3 apt apt-get apk composer gem uv'),
  data: group('sqlite3 psql mysql sqlcmd redis-cli mongosh'),
  shell: group('sh bash dash zsh cmd powershell pwsh fish'),
};
const short = (v) =>
  String(v)
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ')
    .slice(0, 110);
export function intrinsic(argv) {
  if (argv.length === 1 && argv[0] === 'pwd') return 'directory';
  if (argv[0] === 'echo' && argv.slice(1).every((x) => !x.startsWith('-'))) return 'literal';
  return null;
}
export function commandEffects(
  argv,
  {
    scripts = {},
    requested = false,
    native = false,
    external = false,
    cwd = '',
    readSource,
    privacy,
    followAlternatives = true,
    nativePlatform = process.platform,
  } = {},
) {
  if (!validCommand(argv)) throw Error('Supply a program and an explicit argument list.');
  privacy ??= new TerminalPrivacy(argv);
  const privateArguments = privacy.sensitive;
  const display = (value) => short(privacy.text(value));
  const hazards = new Set(),
    facts = new Set(),
    stages = [],
    evidence = [],
    boundaries = new Set(),
    sourceCache = new Map(),
    active = new Set();
  let bytes = 0,
    alternativesInspected = 0;
  const conditionalHazards = new Set();
  const provenance = (kind, trail) => {
    hazards.add(kind);
    if (!trail.length || evidence.length >= 12) return;
    const source = trail.at(-1);
    if (
      !evidence.some(
        (e) =>
          e.kind === kind &&
          e.source.file === source.file &&
          e.source.line === source.line &&
          e.source.script === source.script,
      )
    )
      evidence.push({ kind, description: effects[kind][1], source, via: trail.slice(0, -1) });
  };
  function fileText(file) {
    if (!readSource || file == null) return null;
    if (sourceCache.has(file)) return sourceCache.get(file);
    if (sourceCache.size >= 12 || bytes >= 128 * 1024) {
      boundaries.add('Source inspection reached its file or size limit.');
      return null;
    }
    const value = readSource(file),
      size = typeof value === 'string' ? Buffer.byteLength(value) : 0;
    if (size > 32768 || bytes + size > 128 * 1024) {
      boundaries.add('A script or declaration exceeded the source inspection limit.');
      sourceCache.set(file, null);
      return null;
    }
    bytes += size;
    if (value) privacy.learn(value);
    sourceCache.set(file, value ?? null);
    return value ?? null;
  }
  function expand(key, fn) {
    if (active.has(key)) {
      boundaries.add('A script refers back to a step already being inspected.');
      return;
    }
    active.add(key);
    try {
      fn();
    } finally {
      active.delete(key);
    }
  }
  function fileScript(file, context, direct = false, dialect = 'sh') {
    if (!file || !readSource) return;
    const body = fileText(file);
    if (body == null || (direct && !/^#![^\n]*(?:\/|env\s+)(?:bash|dash|sh)(?:\s|$)/.test(body))) {
      boundaries.add('A referenced program could not be inspected as a local shell script.');
      return;
    }
    expand('file:' + dialect + ':' + file, () =>
      shell(body, dialect, { ...context, file, depth: context.depth + 1 }),
    );
  }
  function shell(text, flavor, context) {
    if (context.depth > 8 || stages.length >= 56) {
      boundaries.add('Nested command inspection reached its limit.');
      return;
    }
    const windows = ['cmd', 'powershell', 'pwsh'].includes(flavor);
    let parsed = shellShape(text, flavor);
    if (windows) {
      if (context.file) parsed = windowsScriptSteps(text, flavor);
      else {
        const literal = windowsList(text, flavor);
        if (literal)
          parsed = { steps: literal, known: literal.length, unsupported: false, uncertain: false };
      }
    }
    if (parsed.unsupported)
      boundaries.add('Part of the shell program uses syntax outside the static analysis.');
    if (parsed.uncertain) boundaries.add('Some instructions or destinations depend on runtime values.');
    terminalFlow(
      parsed.steps.slice(0, parsed.known),
      flavor,
      context.cwd,
      (s, dirs) => {
        const trail = context.file
          ? [...context.trail, { file: context.file, line: s.line }]
          : context.trail;
        for (const r of s.outputs ?? []) {
          provenance('output', trail);
          if (!r.dynamic) facts.add('Output is directed to ' + display(r.target) + '.');
        }
        let offset = 0;
        while (offset < s.words.length && flavor === 'sh' && /^[a-z_]\w*=/i.test(s.words[offset]))
          offset++;
        const args = s.words.slice(offset);
        if (!args.length || locationInstruction(args, flavor)) return;
        if (s.wordFlags?.[offset]) {
          boundaries.add('The program name is chosen at runtime.');
          return;
        }
        const only = dirs.length === 1 ? dirs[0] : null;
        visit(args, {
          cwd: only,
          depth: context.depth + 1,
          trail,
          dynamic: s.wordFlags?.slice(offset),
          dialect: flavor,
        });
        if (dirs.length < 2 || !followAlternatives || !readSource) return;
        for (const dir of dirs) {
          if (dir === null) continue;
          if (alternativesInspected >= 12) {
            boundaries.add('Additional conditional script locations could not be inspected.');
            break;
          }
          alternativesInspected++;
          const alt = commandEffects(args, {
            cwd: dir,
            readSource: fileText,
            native,
            external: true,
            privacy,
            followAlternatives: false,
            nativePlatform,
          });
          for (const item of alt.evidence ?? []) {
            conditionalHazards.add(item.kind);
            const where = display(dir || 'the project root');
            const description =
              'If this step runs in ' +
              where +
              ', ' +
              item.description[0].toLowerCase() +
              item.description.slice(1);
            facts.add(description);
            if (
              evidence.length < 12 &&
              !evidence.some(
                (e) =>
                  e.whenDirectory === dir &&
                  e.kind === item.kind &&
                  e.source.file === item.source.file &&
                  e.source.line === item.source.line &&
                  e.source.script === item.source.script,
              )
            )
              evidence.push({
                ...item,
                description,
                whenDirectory: dir,
                via: [...trail, ...item.via].slice(-8),
              });
          }
        }
      },
      (message) => boundaries.add(message),
    );
  }
  function npmScript(args, context) {
    const spec = npmArguments(args, context.cwd);
    if (!spec.script) return;
    if (!spec.supported || spec.scriptRoot == null || context.dynamic?.some(Boolean)) {
      boundaries.add('The package or script selection could not be resolved to one declaration.');
      return;
    }
    const manifest = spec.scriptRoot ? spec.scriptRoot + '/package.json' : 'package.json';
    let commands;
    if (readSource) {
      const raw = fileText(manifest);
      if (raw)
        try {
          commands = JSON.parse(raw).scripts;
        } catch {}
    } else if (spec.scriptRoot === cwd) commands = scripts;
    if (!commands || typeof commands !== 'object' || !Object.hasOwn(commands, spec.script)) {
      boundaries.add('The requested package script has no inspected declaration.');
      return;
    }
    expand('npm:' + manifest + ':' + spec.script, () => {
      const steps = spec.lifecycle
        ? ['pre' + spec.script, spec.script, 'post' + spec.script]
        : [spec.script];
      for (const step of steps) {
        if (!Object.hasOwn(commands, step) || typeof commands[step] !== 'string') continue;
        facts.add('Includes the project’s declared “' + display(step) + '” step.');
        const body = commands[step];
        if (body.length > 8192) {
          boundaries.add('A package script exceeded the inspection limit.');
          continue;
        }
        const trail = [...context.trail, { file: manifest, script: display(step) }];
        shell(body, native && nativePlatform === 'win32' ? 'cmd' : 'sh', {
          cwd: spec.scriptRoot,
          depth: context.depth + 1,
          trail,
        });
      }
    });
  }
  function visit(args, context) {
    if (!args.length) return;
    if (context.depth > 8 || stages.length >= 56) {
      boundaries.add('Nested command inspection reached its limit.');
      return;
    }
    const command = path.win32
      .basename(path.posix.basename(args[0]))
      .toLowerCase()
      .replace(/\.(?:exe|cmd|ps1|bat)$/, '');
    privacy.learnArguments(args);
    const tail = args.slice(1),
      words = tail.map((s) => s.toLowerCase()),
      verb = words[0] ?? '';
    const mark = (k) => provenance(k, context.trail);
    stages.push(display(command));
    for (const kind of ['remove', 'replace', 'network', 'process'])
      if (vocab[kind].has(command)) mark(kind);
    if (vocab.remove.has(command)) {
      const targets = effectTargets(tail, display);
      if (targets.length)
        facts.add(
          'Removal targets ' +
            targets.join(', ') +
            (words.some((w) => /^(?:-[a-z]*r[a-z]*|--recursive|-recurse|\/s)$/i.test(w))
              ? ', including folder contents.'
              : '.'),
        );
    }
    const transfer = reviewTransfer(
      command,
      tail,
      context,
      mark,
      (v) => facts.add(v),
      (v) => boundaries.add(v),
    );
    if (
      !transfer &&
      vocab.network.has(command) &&
      (['scp', 'rsync'].includes(command) ||
        words.some((w) => /^(?:--upload|-t$|--data|-d$|post$|put$)/.test(w)))
    )
      mark('publish');
    if (vocab.data.has(command) && sqlMutation(command, tail)) mark('data');
    if (command === 'git') {
      const { verb: g, tail: options } = gitArguments(tail);
      if (['push', 'send-email', 'request-pull'].includes(g)) {
        if (!(options.includes('--dry-run') || (g === 'push' && options.includes('-n'))))
          mark('publish');
        mark('network');
        const dest = effectTargets(options, display)[0];
        if (dest) facts.add('The selected Git destination is ' + dest + '.');
      }
      if (
        ['reset', 'rebase', 'restore', 'checkout', 'filter-branch'].includes(g) ||
        (g === 'clean' &&
          !options.includes('--dry-run') &&
          !options.some((s) => /^-[a-z]*n[a-z]*$/i.test(s))) ||
        (g === 'reflog' && ['delete', 'expire', 'drop', 'write'].includes(options[0]))
      )
        mark('history');
      if (['fetch', 'pull', 'clone', 'submodule'].includes(g)) mark('network');
    }
    if (vocab.package.has(command)) {
      const operation = command === 'npm' ? npmArguments(tail, context.cwd).verb : verb;
      if (
        [
          'install',
          'i',
          'ci',
          'add',
          'remove',
          'uninstall',
          'update',
          'upgrade',
          'sync',
          'dlx',
          'exec',
        ].includes(operation)
      ) {
        mark('install');
        mark('network');
      }
      if (operation === 'publish') {
        mark('publish');
        mark('network');
      }
      if (command === 'npm') npmScript(tail, context);
    }
    if (vocab.shell.has(command)) {
      const posix = ['sh', 'dash', 'bash', 'zsh'].includes(command);
      const index = words.findIndex((w) =>
        posix ? /^-[a-z]*c[a-z]*$/.test(w) : ['-command', '-c', '/c', '/k'].includes(w),
      );
      if (index !== -1) {
        // POSIX sh -c receives exactly one program string. Later operands are positional data.
        if (context.dynamic?.[index + 2])
          boundaries.add('The nested command is calculated at runtime.');
        else if (posix) {
          if (tail[index + 1] != null)
            shell(tail[index + 1], 'sh', { ...context, depth: context.depth + 1 });
        } else
          shell(tail.slice(index + 1).join(' '), command, { ...context, depth: context.depth + 1 });
      } else if ((command === 'powershell' || command === 'pwsh') && words.includes('-file')) {
        const idx = words.indexOf('-file');
        if (
          !context.dynamic?.[idx + 2] &&
          words
            .slice(0, idx)
            .every((k) => ['-noprofile', '-noninteractive', '-nologo', '-sta', '-mta'].includes(k)) &&
          /\.ps1$/i.test(tail[idx + 1] ?? '')
        ) {
          fileScript(
            projectRelative(context.cwd, locationOperand(tail[idx + 1], true)),
            context,
            false,
            command,
          );
        } else boundaries.add('The PowerShell script location could not be established.');
      } else if (posix) {
        // Only recognized option forms make the script location unambiguous.
        let i = 0;
        while (i < tail.length && /^-[eux]+$/.test(tail[i])) i++;
        if (tail[i] === '--') i++;
        if (tail[i] && !tail[i].startsWith('-') && !context.dynamic?.[i + 1])
          fileScript(projectRelative(context.cwd, tail[i]), context);
      }
    } else if (args[0].includes('/') && !context.dynamic?.[0] && /\.sh$/.test(args[0]))
      fileScript(projectRelative(context.cwd, args[0]), context, true);
    if (!context.dynamic?.[0]) {
      const raw = args[0],
        batch = context.dialect === 'cmd' && command === 'call' ? tail[0] : raw;
      if (
        typeof batch === 'string' &&
        /\.(?:cmd|bat)$/i.test(batch) &&
        !context.dynamic?.[command === 'call' ? 1 : 0]
      )
        fileScript(projectRelative(context.cwd, locationOperand(batch, true)), context, false, 'cmd');
      else if (/\.ps1$/i.test(raw))
        fileScript(
          projectRelative(context.cwd, locationOperand(raw, true)),
          context,
          false,
          'powershell',
        );
    }
    if (command === 'node' && !context.dynamic?.some(Boolean)) {
      const inline = ['-e', '--eval'].includes(tail[0]) && tail.length === 2;
      const script =
        !inline && !tail[0]?.startsWith('-') && /\.[cm]?js$/i.test(tail[0] ?? '')
          ? projectRelative(context.cwd, tail[0])
          : null;
      const source = inline ? tail[1] : script ? fileText(script) : null;
      for (const item of javascriptEffects(source))
        provenance(
          item.effect,
          script ? [...context.trail, { file: script, line: item.line }] : context.trail,
        );
    }
    if (command === 'find' && words.includes('-delete')) mark('remove');
    if (
      ['env', 'sudo', 'nohup', 'command'].includes(command) &&
      !(command === 'command' && ['-v', '-V'].includes(tail[0]))
    ) {
      const at = tail.findIndex((w) => !w.startsWith('-') && !/^[a-z_]\w*=/i.test(w));
      if (at >= 0)
        visit(tail.slice(at), {
          ...context,
          depth: context.depth + 1,
          dynamic: context.dynamic?.slice(at + 1),
        });
    }
  }
  const local = !native && !external && (intrinsic(argv) || readPlan(argv, cwd));
  if (!local) {
    visit(argv, { cwd, depth: 0, trail: [] });
    hazards.add('indirect');
    if (privateArguments) hazards.add('credential');
  }
  const ordered = [
    'remove',
    'history',
    'publish',
    'credential',
    'remote',
    'data',
    'install',
    'replace',
    'network',
    'process',
    'output',
    'indirect',
  ].filter((k) => hazards.has(k));
  const details = [
    ...ordered.filter((k) => k !== 'indirect').map((k) => effects[k][1]),
    ...facts,
    ...(ordered.includes('indirect') ? [effects.indirect[1]] : []),
    ...(local ? ['This only returns information.'] : []),
  ];
  if (details.length > 10) boundaries.add('Additional affected targets could not all be listed.');
  const limits = [...boundaries];
  if (limits.length > 4) limits.splice(3, limits.length - 3, 'Additional analysis limits apply.');
  return privacy.project({
    review: !local || requested,
    execution: native ? 'native' : local ? 'inspection' : 'offline-copy',
    title: ordered.length ? effects[ordered[0]][0] : 'Read project information',
    scope: native
      ? nativeScope
      : local
        ? 'TraceCode answers this inspection without running the submitted shell.'
        : copyScope,
    effects: details.slice(0, 10),
    hazards: ordered,
    ...(conditionalHazards.size && { conditionalHazards: [...conditionalHazards] }),
    stages,
    evidence,
    boundaries: limits,
  });
}
export function editEffects(file, before, after, requested = false) {
  const special =
    /(?:^|\/)(?:\.github\/workflows\/|\.githooks\/|\.vscode\/|package\.json$|dockerfile(?:\.|$)|makefile$|cmakelists\.txt$|\.gitmodules$|.*\.(?:sh|ps1|cmd|bat)$)/i.test(
      file,
    );
  const clears =
    !!before?.trim() && (!after.trim() || (before.length > 500 && after.length < before.length * 0.15));
  const rewrite = !clears && largelyRewritten(before, after);
  return {
    review: !!(requested || special || clears || rewrite),
    title: rewrite
      ? 'Rewrite most of a file'
      : clears
        ? 'Replace most of a file'
        : special
          ? 'Change project automation'
          : 'Update a project file',
    hazards: [rewrite ? 'replace' : clears ? 'remove' : special ? 'settings' : 'replace'],
    effects: [
      rewrite
        ? 'Little of the previous text would remain after this replacement.'
        : clears
          ? 'Most or all of the existing content would be removed.'
          : special
            ? 'This file can affect future builds or program startup.'
            : 'This updates the selected project.',
    ],
    scope:
      'Changes ' +
      short(new TerminalPrivacy().text(file)) +
      ' in your working folder. TraceCode keeps the previous version.',
  };
}
