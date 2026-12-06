import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { distro } from './setup-engine.js';

const keys = [
  'docker',
  'docker-desktop',
  'docker-user',
  'podman-user',
  'colima',
  'orbstack',
  'tracecode-wsl',
];
export const knownEngine = (key) => keys.includes(key);

export function localEngines({
  platform = process.platform,
  home = os.homedir(),
  uid = process.getuid?.(),
  env = process.env,
  exists = existsSync,
} = {}) {
  const windows = platform === 'win32',
    mac = platform === 'darwin',
    join = windows ? path.win32.join : path.posix.join;
  const binaries = windows
    ? [env.ProgramW6432, env.ProgramFiles]
        .filter((v) => v && path.win32.isAbsolute(v))
        .map((dir) => join(dir, 'Docker', 'Docker', 'resources', 'bin', 'docker.exe'))
    : mac
      ? [
          '/Applications/Docker.app/Contents/Resources/bin/docker',
          '/opt/homebrew/bin/docker',
          '/usr/local/bin/docker',
        ]
      : ['/usr/bin/docker', '/usr/local/bin/docker'];
  const program = binaries.find(exists) ?? (windows ? 'docker.exe' : 'docker');
  const sockets = [
    ['docker', windows ? 'npipe:////./pipe/docker_engine' : 'unix:///var/run/docker.sock'],
  ];
  if (windows) sockets.push(['docker-desktop', 'npipe:////./pipe/dockerDesktopLinuxEngine']);
  if (mac)
    for (const [key, file] of [
      ['docker-desktop', '.docker/run/docker.sock'],
      ['colima', '.colima/default/docker.sock'],
      ['orbstack', '.orbstack/run/docker.sock'],
    ])
      sockets.push([key, 'unix://' + join(home, file)]);
  if (platform === 'linux') {
    sockets.push(['docker-desktop', 'unix://' + join(home, '.docker/desktop/docker.sock')]);
    if (Number.isInteger(uid))
      sockets.push(
        ['docker-user', 'unix:///run/user/' + uid + '/docker.sock'],
        ['podman-user', 'unix:///run/user/' + uid + '/podman/podman.sock'],
      );
  }
  const providers = sockets.map(([key, socket]) => ({
    key,
    name: 'Local container engine',
    program,
    prefix: ['--host', socket],
  }));
  if (windows)
    providers.push({
      key: 'tracecode-wsl',
      name: 'TraceCode WSL engine',
      program: 'wsl.exe',
      prefix: [
        '--distribution',
        distro,
        '--cd',
        '/',
        '--exec',
        'docker',
        '--host',
        'unix:///var/run/docker.sock',
      ],
    });
  return providers;
}
