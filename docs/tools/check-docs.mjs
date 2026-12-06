import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsers } from 'prettier/plugins/markdown';
import { z } from 'zod';
import { queries } from '../../lib/queries.js';
import { chatTools } from '../../lib/coding/chat-tools.js';
import pkg from '../../package.json' with { type: 'json' };

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (file) => readFileSync(path.join(root, file), 'utf8').replaceAll('\r\n', '\n');
const code = (s) => '`' + s + '`';
const flags = (text) => new Set(text.match(/--[\w-]+/g) ?? []);
export function queryHelp() {
  const text = execFileSync(process.execPath, [path.join(root, 'bin/tracecode.js'), 'help'], {
    encoding: 'utf8',
  });
  const usage = text.match(/^tracecode query\b[^\n]*(?:\n[ \t]+[^\n]*)*/m);
  assert(usage, 'CLI query usage missing');
  return { text, flags: flags(usage[0]) };
}
function describe(key, schema) {
  const props = [];
  if (schema.enum) props.push(schema.enum.map(code).join(' / '));
  if (schema.type === 'integer') {
    const min = schema.minimum,
      max = schema.maximum;
    props.push(
      max === undefined || max === Number.MAX_SAFE_INTEGER
        ? 'integer ≥ ' + min
        : 'integer ' + min + '–' + max,
    );
  } else if (schema.maxLength) props.push('up to ' + schema.maxLength + ' characters');
  return code(key) + (props.length ? ' (' + props.join(', ') + ')' : '');
}
function archiveReference(help) {
  const lines = ['| Query | Required fields | Optional fields | Result |', '| --- | --- | --- | --- |'],
    other = [];
  for (const [name, spec] of Object.entries(queries)) {
    const shape = z.toJSONSchema(z.object(spec.shape)),
      required = new Set(shape.required),
      yes = [],
      no = [];
    for (const [key, schema] of Object.entries(shape.properties)) {
      (required.has(key) ? yes : no).push(describe(key, schema));
      if (!help.flags.has('--' + key)) other.push(code(name) + ' / ' + code(key));
    }
    lines.push(
      '| ' +
        [
          code(name),
          yes.join(', ') || '—',
          no.join(', ') || '—',
          spec.description.replaceAll('|', '\\|'),
        ].join(' | ') +
        ' |',
    );
  }
  lines.push(
    '',
    other.length
      ? 'Use HTTP or MCP for ' + other.join(', ') + '. The current CLI has no corresponding flag.'
      : 'All registered query fields have corresponding CLI flags.',
  );
  return lines.join('\n');
}
const docFiles = (dir) =>
  readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const file = path.posix.join(dir, entry.name);
    return entry.isDirectory() ? docFiles(file) : entry.isFile() && file.endsWith('.md') ? [file] : [];
  });
function* nodes(node) {
  yield node;
  for (const child of node.children ?? []) yield* nodes(child);
}
const words = (node) => node.value ?? (node.children ?? []).map(words).join('');
async function parseDoc(file, text) {
  const ast = await parsers.markdown.parse(text, { parser: 'markdown' });
  const headings = new Set(),
    links = [],
    samples = [],
    tables = [];
  let historicalRelease = false;
  for (const node of nodes(ast)) {
    if (node.type === 'heading') {
      if (file === 'docs/verification.md' && node.depth === 2) {
        const version = words(node).match(/^(\d+\.\d+\.\d+)\b/)?.[1];
        historicalRelease = !!version && version !== pkg.version;
      }
      const base = words(node)
        .toLowerCase()
        .trim()
        .replace(/[^\p{L}\p{N}\p{M} _-]/gu, '')
        .replaceAll(' ', '-');
      let id = base,
        increment = 1;
      while (headings.has(id)) id = base + '-' + increment++;
      headings.add(id);
    } else if (['link', 'image', 'definition'].includes(node.type)) {
      links.push({ href: node.url, line: node.position.start.line });
    } else if (!historicalRelease && ['code', 'inlineCode'].includes(node.type))
      samples.push(node.value);
    else if (node.type === 'table') tables.push(node.children.map((row) => row.children.map(words)));
  }
  return { file, headings, links, samples, tables, text };
}
function exactFile(file, listing) {
  const parts = file.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || part.includes('\\'))) return false;
  let dir = root;
  for (const name of parts) {
    if (!listing.has(dir)) listing.set(dir, new Set(readdirSync(dir)));
    if (!listing.get(dir).has(name)) return false;
    dir = path.join(dir, name);
  }
  return statSync(dir).isFile();
}
export async function checkDocumentation({ update = false } = {}) {
  const help = queryHelp(),
    agentFile = 'docs/agents.md',
    start = '<!-- tracecode:archive-queries -->',
    end = '<!-- /tracecode:archive-queries -->';
  const agentText = read(agentFile),
    first = agentText.indexOf(start),
    last = agentText.indexOf(end);
  assert(
    first >= 0 &&
      last > first &&
      first === agentText.lastIndexOf(start) &&
      last === agentText.lastIndexOf(end),
    'Missing or repeated query reference markers',
  );
  const refreshed =
    agentText.slice(0, first + start.length) +
    '\n\n' +
    archiveReference(help) +
    '\n\n' +
    agentText.slice(last);
  if (refreshed !== agentText) {
    assert(
      update,
      'Archive query reference differs from the registry or CLI. Run node docs/tools/check-docs.mjs --update-reference and review the Markdown diff.',
    );
    writeFileSync(path.join(root, agentFile), refreshed);
  }
  const docs = docFiles('docs'),
    all = [...docs, 'README.md', 'CONTRIBUTING.md', 'AGENTS.md', 'web/fonts/README.md'];
  const parsed = new Map(await Promise.all(all.map(async (f) => [f, await parseDoc(f, read(f))])));
  const listing = new Map(),
    graph = new Map();
  let links = 0,
    sectionLinks = 0,
    examples = 0;
  for (const [file, doc] of parsed) {
    const targets = [];
    graph.set(file, targets);
    for (const { href, line } of doc.links) {
      if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(href)) continue;
      const pathname = decodeURIComponent(href.split(/[?#]/, 1)[0]);
      const target = !pathname
        ? file
        : path.posix.normalize(
            pathname.startsWith('/')
              ? pathname.slice(1)
              : path.posix.join(path.posix.dirname(file), pathname),
          );
      const fragment = href.includes('#') ? decodeURIComponent(href.slice(href.indexOf('#') + 1)) : '';
      assert(
        exactFile(target, listing),
        file + ':' + line + ' points to a missing or incorrectly cased path: ' + href,
      );
      targets.push(target);
      links++;
      if (fragment && target.endsWith('.md')) {
        const page = parsed.get(target) ?? (await parseDoc(target, read(target)));
        assert(
          page.headings.has(fragment),
          file + ':' + line + ' points to a missing section: ' + href,
        );
        sectionLinks++;
      }
    }
    for (const sample of doc.samples)
      for (const match of sample.matchAll(/\bnpm(?:\.cmd)? run ([\w:-]+)/g)) {
        assert(
          Object.hasOwn(pkg.scripts, match[1]),
          file + ' references unknown npm script ' + match[1],
        );
        examples++;
      }
    if (
      ![
        'docs/verification.md',
        'docs/workflow-evidence.md',
        'docs/trace-discovery.md',
      ].includes(file)
    ) {
      for (const match of doc.text.matchAll(
        /(?:TraceCode-|tracecode-workbench-)(\d+\.\d+\.\d+)(?:-windows-x64\.zip|\.tgz)/gi,
      ))
        assert.equal(match[1], pkg.version, 'Update the artifact example in ' + file);
    }
  }
  const visited = new Set(),
    work = ['docs/README.md'];
  while (work.length) {
    const f = work.pop();
    if (!visited.has(f)) {
      visited.add(f);
      work.push(...(graph.get(f) ?? []));
    }
  }
  for (const f of docs)
    assert(
      visited.has(f),
      'Link the technical document from the source index or another reachable reference: ' + f,
    );
  for (const f of [
    'docs/engine.md',
    'docs/assistant-protocol.md',
    'docs/state-and-recovery.md',
    'docs/http-api.md',
    'docs/maintenance.md',
  ]) {
    for (const sample of parsed.get(f).samples) {
      if (/^(?:lib|sdk|test|desktop|bin|docs)\/[\w./-]+\.(?:js|mjs|md|cs)$/.test(sample))
        assert(exactFile(sample, listing), f + ' refers to unavailable source ' + sample);
    }
  }
  assert.equal(
    parsed.get('docs/verification.md').text.match(/^## (\d+\.\d+\.\d+(?:[-+][\w.+-]+)?) /m)?.[1],
    pkg.version,
    'Update the verification record for this release.',
  );
  const sdk = parsed
    .get('docs/integration.md')
    .tables.find((t) => t[0][0] === 'Import')
    ?.slice(1);
  assert(sdk, 'Missing SDK entry point table');
  assert.deepEqual(
    new Set(sdk.map((row) => row[0])),
    new Set(Object.keys(pkg.exports).map((key) => pkg.name + key.slice(1))),
    'SDK subpaths',
  );
  for (const [name, symbols] of sdk) {
    const actual = Object.keys(await import(name)).sort();
    assert.deepEqual(symbols.split(/,\s*/).sort(), actual, 'SDK exports for ' + name);
    assert(
      exactFile(pkg.exports[name.slice(pkg.name.length).replace(/^\//, '.\/')].types.slice(2), listing),
      'Missing type declarations for ' + name,
    );
  }
  const conversation = parsed
    .get('docs/assistant-protocol.md')
    .tables.find((t) => t[0][0] === 'Tool')
    ?.slice(1);
  assert(conversation, 'Missing conversation tool table');
  assert.deepEqual(
    conversation.map((row) => row[0]).sort(),
    Object.keys(chatTools).sort(),
    'Project conversation tool contracts',
  );
  for (const [name, fields] of conversation) {
    const schema = z.toJSONSchema(z.object(chatTools[name][1])),
      required = new Set(schema.required);
    const expected = Object.keys(schema.properties).map((key) => key + (required.has(key) ? '' : '?'));
    assert.deepEqual(
      new Set(fields.split(/,\s*/)),
      new Set(expected),
      'Conversation arguments for ' + name,
    );
  }
  const commandRows = parsed
    .get('docs/cli.md')
    .tables.find((t) => t[0][0] === 'Command')
    ?.slice(1);
  assert(commandRows, 'Missing CLI command list');
  for (const line of help.text.split(/\r?\n/).filter((l) => l.startsWith('tracecode '))) {
    const name = line.split(' ')[1],
      row = commandRows.find(([c]) => c.split(' ')[0] === name);
    assert(row, 'Document CLI command ' + name);
    if (name !== 'query') {
      const accepted = flags(line);
      // The shared serve/demo parser accepts this flag on the demo. The live docs test exercises it.
      if (name === 'demo') accepted.add('--max-traces');
      assert.deepEqual(flags(row[2]), accepted, 'CLI options for ' + name);
    }
  }
  const names = help.text.match(/^Queries:\s*(.+)$/m);
  assert(names, 'CLI query list missing');
  assert.deepEqual(
    new Set(names[1].trim().split(/,\s*/)),
    new Set(Object.keys(queries)),
    'CLI query names differ from the archive',
  );
  return {
    pages: docs.length,
    localLinks: links,
    sectionLinks,
    npmExamples: examples,
    archiveQueries: Object.keys(queries).length,
    conversationTools: Object.keys(chatTools).length,
    sdkEntries: sdk.length,
  };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert(
    process.argv.slice(2).every((arg) => arg === '--update-reference'),
    'Use --update-reference or run without arguments to check.',
  );
  console.log(
    JSON.stringify(
      await checkDocumentation({ update: process.argv.includes('--update-reference') }),
      null,
      2,
    ),
  );
}
