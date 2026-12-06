#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import pkg from '../package.json' with { type: 'json' };

const help = [
  'TraceCode ' + pkg.version + ' | observed features and their source code',
  '',
  'tracecode studio [--project PATH] [--port 4321] [--state-dir PATH] [--ephemeral] [--no-open]',
  'tracecode setup-engine     Install or start the dedicated Windows WSL 2 runner',
  'tracecode plan [--project PATH] [--target ID] [--json]     Inspect the captured launch plan',
  'tracecode demo [--port 4319] [--db PATH] [--scenario latency|batch]',
  'tracecode serve [--root PATH] [--db PATH] [--port 4319] [--allow-origin ORIGIN] [--max-traces 1000]',
  'tracecode mcp [--url http://127.0.0.1:4319]',
  'tracecode query NAME [--traceId ID] [--file PATH] [--symbol NAME] [--before ID --after ID]',
  '                     [--line N] [--column N] [--sourceHash SHA256]',
  '                     [--feature NAME] [--limit N] [--offset N] [--maxChars N] [--spanId ID] [--format mermaid]',
  '                     [--service NAME] [--status error|ok|unset] [--httpStatus CODE] [--errorType TYPE] [--direction outgoing|incoming]',
  '',
  'Queries: explain_source, list_features, list_traces, search_spans, get_trace, get_span_links, get_linked_execution, investigate_trace, get_source, find_impact, get_context, get_graph, compare_traces',
  'Run the workbench first for CLI queries and MCP. Use help or --version for local information.',
].join('\n');

async function main() {
  const [command = 'studio', ...rest] = process.argv.slice(2);
  if (['help', '--help', '-h'].includes(command)) return console.log(help);
  if (['--version', '-v'].includes(command)) return console.log(pkg.version);
  if (command === 'plan') {
    const { values } = parseArgs({
      args: rest,
      options: { project: { type: 'string' }, target: { type: 'string' }, json: { type: 'boolean' } },
    });
    const { snapshotProject } = await import('../lib/studio/snapshot.js');
    const { planProject, projectChoices } = await import('../lib/studio/planner.js');
    const { runtimePlan } = await import('../lib/reasoning/runtime-plan.js');
    const snap = await snapshotProject(path.resolve(values.project ?? '.'));
    try {
      const targets = await planProject(snap);
      const apps = projectChoices(targets);
      const target = values.target
        ? targets.find((t) => t.id === values.target)
        : apps.length === 1
          ? apps[0]
          : apps.length
            ? null
            : targets[0];
      if (values.target && !target) throw Error('The requested launch target was not found.');
      const plan =
        !target && apps.length > 1
          ? {
              status: 'choose-application',
              message: 'Choose an application with --target.',
              applications: apps.map((t) => ({
                id: t.id,
                name: t.pageTitle || t.title,
                entry: t.entry,
              })),
            }
          : runtimePlan(target, null, snap);
      const choices = targets.map((t) => ({
        id: t.id,
        entry: t.entry,
        kind: t.kind,
        blocked: Boolean(t.blocked),
      }));
      if (values.json) console.log(JSON.stringify({ plan, targets: choices }, null, 2));
      else {
        console.log([plan.target, plan.entry].filter(Boolean).join(' · ') || plan.message);
        if (plan.reason) console.log(plan.reason);
        for (const r of plan.requirements ?? [])
          console.log('  ' + r.tool + ' ' + r.value + '  (' + r.source + ')');
        for (const s of plan.steps ?? [])
          console.log('  ' + s.phase + '   ' + s.command + '   [' + s.directory + ']');
        if (choices.length > 1)
          for (const t of choices) console.log('  ' + t.id + '   ' + t.entry + '   ' + t.kind);
      }
    } finally {
      await snap.close();
    }
    return;
  }
  if (command === 'setup-engine') {
    if (rest.length) throw new Error('setup-engine takes no arguments.');
    return (await import('../lib/studio/setup-engine.js')).setupEngine();
  }
  if (command === 'studio') {
    const { values } = parseArgs({
      args: rest,
      options: {
        project: { type: 'string' },
        port: { type: 'string', default: '4321' },
        'no-open': { type: 'boolean' },
        'state-dir': { type: 'string' },
        ephemeral: { type: 'boolean' },
      },
    });
    return (await import('../lib/studio/launcher.js')).launchStudio(values);
  }
  const defaultUrl = process.env.TRACECODE_URL ?? 'http://127.0.0.1:4319';
  if (command === 'mcp') {
    const { values } = parseArgs({
      args: rest,
      options: { url: { type: 'string', default: defaultUrl } },
    });
    const { startMcp } = await import('../lib/mcp.js');
    return startMcp(values.url);
  }
  if (command === 'query') {
    const flags = [
      'url',
      'traceId',
      'spanId',
      'file',
      'line',
      'column',
      'sourceHash',
      'symbol',
      'before',
      'after',
      'feature',
      'service',
      'status',
      'httpStatus',
      'errorType',
      'direction',
      'limit',
      'offset',
      'maxChars',
      'format',
    ];
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: Object.fromEntries(flags.map((k) => [k, { type: 'string' }])),
    });
    if (
      positionals.length !== 1 ||
      (values.format && !(values.format === 'mermaid' && positionals[0] === 'get_graph'))
    )
      throw new Error('Use query NAME. Mermaid output is available for get_graph.');
    const { readArguments, remoteQuery, queries } = await import('../lib/queries.js');
    if (!Object.hasOwn(queries, positionals[0])) throw new Error('Unknown query. See tracecode help.');
    const { url = defaultUrl, format, ...args } = values;
    const data = await remoteQuery(url, positionals[0], readArguments(Object.entries(args)));
    return console.log(format ? data.mermaid : JSON.stringify(data, null, 2));
  }
  if (command !== 'demo' && command !== 'serve')
    throw new Error('Unknown command. See tracecode help.');
  const demo = command === 'demo';
  const options = {
    db: { type: 'string' },
    port: { type: 'string' },
    'max-traces': { type: 'string' },
    ...(demo
      ? { scenario: { type: 'string' } }
      : { root: { type: 'string' }, 'allow-origin': { type: 'string', multiple: true } }),
  };
  const { values } = parseArgs({ args: rest, options });
  if (values.scenario && !['latency', 'batch'].includes(values.scenario))
    throw new Error('Available demo scenarios: latency, batch.');
  const root = demo ? fileURLToPath(new URL('../', import.meta.url)) : path.resolve(values.root ?? '.');
  const db = path.resolve(
    values.db ?? path.join(process.cwd(), '.tracecode', demo ? 'demo.sqlite' : 'traces.sqlite'),
  );
  const port = Number(values.port ?? 4319);
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error('Port must be between 0 and 65535.');
  const { startWorkbench } = await import('../lib/server.js');
  const app = await startWorkbench({
    root,
    db,
    port,
    demo,
    maxTraces: Number(values['max-traces'] ?? 1000),
    allowOrigins: values['allow-origin'],
  });
  console.log('TraceCode workbench  ' + app.origin + '/');
  if (demo) console.log('Instrumented sample  ' + app.origin + '/demo');
  if (values.scenario) {
    try {
      if (values.scenario === 'batch') {
        const { recordBatchExample } = await import('../examples/dispatch-batch/batch.js');
        const sample = await recordBatchExample(app.origin, root);
        console.log(
          'Batch delivery  ' + app.origin + '/#trace=' + sample.traceId + '&span=' + sample.spanId,
        );
      } else {
        const { recordLatencyExample } = await import('../examples/pricing/latency.js');
        const sample = await recordLatencyExample(app.origin, root);
        console.log(
          'Latency investigation  ' + app.origin + '/#trace=' + sample.traceId + '&view=compare',
        );
      }
    } catch (error) {
      await app.close();
      throw error;
    }
  }
  let closing = false;
  const stop = async () => {
    if (!closing) {
      closing = true;
      await app.close();
    }
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
main().catch((error) => {
  console.error('TraceCode: ' + error.message);
  process.exitCode = 1;
});
