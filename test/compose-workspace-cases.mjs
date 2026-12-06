import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const image = 'node:24.12.0-bookworm-slim';
const base =
  'services:\n  web:\n    image: ' +
  image +
  '\n    ports: ["17111:8100"]\n    command: ["node","base.mjs"]\n    environment: {EDITION: base, LANGUAGE: en}\n';
const directories = {
  'compose.yaml':
    'include: [./stack/compose.yml]\nservices:\n  web: {image: ' +
    image +
    ', ports: ["17111:8100"], depends_on: [catalog]}\n',
  'stack/compose.yml': 'services:\n  catalog:\n    build: ./server\n',
  'stack/server/Dockerfile': 'FROM ' + image + '\nEXPOSE 8101\n',
};
export const cases = [
  {
    name: 'single file control',
    files: { 'compose.yaml': base },
    expect: { commands: { web: ['node', 'base.mjs'] }, choices: 1 },
  },
  {
    name: 'implicit override',
    files: {
      'compose.yaml': base,
      'compose.override.yaml':
        'services:\n  web: {command: ["node","local.mjs"], environment: ["EDITION=local"]}\n',
    },
    expect: { commands: { web: ['node', 'local.mjs'] }, env: { EDITION: 'local', LANGUAGE: 'en' } },
  },
  {
    name: 'recursive local project paths',
    files: {
      ...directories,
      'stack/compose.yml': 'include: [./units/spec.yaml]\n',
      'stack/units/spec.yaml': 'services:\n  catalog: {build: ../server}\n',
    },
    expect: { context: 'stack/server', choices: 1 },
  },
  {
    name: 'ordered include overlays',
    files: {
      'compose.yaml':
        'include:\n  - path: [./parts/base.yml, ./overlay.yml]\n    project_directory: ./product\n',
      'parts/base.yml': 'services:\n  api: {build: ., command: [node, base.js]}\n',
      'overlay.yml': 'services:\n  api: {command: [node, run.js]}\n',
      'product/Dockerfile': 'FROM ' + image + '\nEXPOSE 8100\n',
    },
    expect: { commands: { api: ['node', 'run.js'] }, context: 'product' },
  },
  {
    name: 'private network attachments',
    files: {
      'compose.yaml':
        'services:\n  web: {image: ' +
        image +
        ', networks: [edge], ports: ["17111:8100"]}\n  app: {image: ' +
        image +
        ', networks: {edge: {aliases: [service]}, data: {}}}\n  store: {image: ' +
        image +
        ', networks: [data]}\nnetworks: {edge: {}, data: {internal: true}}\n',
    },
    expect: { networks: { web: ['edge'], app: ['data', 'edge'], store: ['data'] } },
  },
  {
    name: 'refuse missing local include',
    files: { 'compose.yaml': 'include: [./missing.yml]\n' + base },
    expect: { blocked: true },
  },
  {
    name: 'override with unsupported requirement',
    files: {
      'compose.yaml': base,
      'compose.override.yaml': 'services:\n  web: {env_file: ./unavailable.env}\n',
    },
    expect: { blocked: true },
  },
  {
    name: 'conflicting module resources',
    files: {
      'compose.yaml': 'include: [./first.yml, ./second.yml]\n',
      'first.yml': 'services:\n  app: {image: ' + image + '}\n',
      'second.yml': 'services:\n  app: {image: "alpine:3.23"}\n',
    },
    expect: { blocked: true },
  },
  {
    name: 'dependency diamond',
    files: {
      'compose.yaml': 'include: [./docs-a.yml, ./docs-b.yml]\n' + base,
      'docs-a.yml':
        'include: [./common.yml]\nservices:\n  east: {image: ' + image + ', depends_on: [db]}\n',
      'docs-b.yml':
        'include: [./common.yml]\nservices:\n  west: {image: ' + image + ', depends_on: [db]}\n',
      'common.yml': 'services:\n  db: {image: ' + image + '}\n',
    },
    expect: { serviceNames: ['db', 'east', 'web', 'west'] },
  },
  {
    name: 'independent projects share a module',
    files: {
      'one/compose.yaml': 'include: [../shared/compose.yml]\n' + base,
      'two/compose.yaml': 'include: [../shared/compose.yml]\n' + base,
      'shared/compose.yml': 'services:\n  catalog: {image: ' + image + '}\n',
    },
    entry: 'one/compose.yaml',
    expect: { choices: 2, serviceNames: ['catalog', 'web'] },
  },
  {
    name: 'replace key-scoped mounts and port list',
    files: {
      'compose.yaml': base.replace(
        '    environment:',
        '    volumes: ["./first:/data:ro"]\n    environment:',
      ),
      'compose.override.yaml':
        'services:\n  web:\n    ports: !override ["17112:8200"]\n    volumes: ["./second:/data:ro"]\n',
      'first/n': 'one',
      'second/n': 'two',
    },
    expect: { mount: 'second', published: [[17112, 8200]] },
  },
];
export async function withFiles(files, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tracecode-declaration-case-'));
  try {
    for (const [n, v] of Object.entries(files)) {
      const f = path.join(dir, n);
      await fs.mkdir(path.dirname(f), { recursive: true });
      await fs.writeFile(f, v);
    }
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}
export async function measure(product) {
  const load = (f) => import(pathToFileURL(path.resolve(product, f)));
  const { snapshotProject } = await load('lib/studio/snapshot.js'),
    { planProject, projectChoices } = await load('lib/studio/planner.js');
  const outcomes = [];
  for (const c of cases) {
    const row = await withFiles(c.files, async (dir) => {
      const capture = await snapshotProject(dir);
      try {
        const targets = await planProject(capture),
          target = targets.find((t) => t.entry === (c.entry ?? 'compose.yaml')),
          model = target?.composition,
          services = model?.services ?? [];
        const actual = {
          blocked: !!target?.blocked,
          choices: projectChoices(targets).length,
          commands: Object.fromEntries(services.map((s) => [s.name, s.command])),
          env: services.find((s) => s.name === 'web')?.env,
          context: services.find((s) => s.context != null)?.context,
          networks: Object.fromEntries(
            services.map((s) => [s.name, (s.networks ?? []).map((n) => n.name).sort()]),
          ),
          serviceNames: services.map((s) => s.name).sort(),
          mount: services.find((s) => s.name === 'web')?.mounts[0]?.source,
          published: services.find((s) => s.name === 'web')?.published?.map((v) => [v.port, v.target]),
        };
        const matches = (value, wanted) =>
          wanted !== null && typeof wanted === 'object' && !Array.isArray(wanted)
            ? Object.keys(wanted).every((k) => matches(value?.[k], wanted[k]))
            : JSON.stringify(value) === JSON.stringify(wanted);
        return {
          name: c.name,
          passed: !!target && matches(actual, { blocked: false, ...c.expect }),
          actual,
          ...(target?.blocked && { reason: target.blocked }),
        };
      } finally {
        await capture.close();
      }
    });
    outcomes.push(row);
  }
  return { passed: outcomes.filter((r) => r.passed).length, total: cases.length, outcomes };
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const r = await measure(process.argv[2]);
  if (process.argv[3]) await fs.writeFile(process.argv[3], JSON.stringify(r, null, 2) + '\n');
  console.log(r.passed + '/' + r.total);
  for (const c of r.outcomes) console.log(c.passed ? 'PASS' : 'MISS', c.name, c.reason ?? '');
}
