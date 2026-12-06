import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const checkout = fileURLToPath(new URL('../', import.meta.url));
export async function assessTerminal(root = checkout) {
  const module = (f) => import(pathToFileURL(path.join(root, f)).href);
  const [{ readPlan, answerReadPlan }, { commandEffects }, { maskedText }] = await Promise.all([
    module('lib/coding/read-command.js'),
    module('lib/coding/command-effects.js'),
    module('lib/security/credentials.js'),
  ]);
  const text = 'open berth\nclosed\ntwo open berths\nfinal berth',
    tasks = [
      [['grep', '-Fn', 'berth', 'notes.txt'], '1:open berth\n3:two open berths\n4:final berth', 0],
      [['rg', '-n', '-F', 'closed', 'notes.txt'], '2:closed', 0],
      [['wc', '-l', 'notes.txt'], '3 notes.txt', 0],
      [['sh', '-c', 'cat notes.txt | grep -F berth | head -n 2'], 'open berth\ntwo open berths', 0],
      [['sh', '-c', 'grep -F absent notes.txt | wc -l'], '0', 0],
      [['sh', '-c', 'grep -F absent notes.txt || echo missing'], 'missing', 0],
    ];
  let resolved = 0,
    incorrect = 0;
  for (const [argv, expected, exit] of tasks) {
    const plan = readPlan(argv);
    if (!plan) continue;
    const r = await answerReadPlan(plan, { cwd: '', read: () => text, list: () => [] });
    if (r.output === expected && r.exitCode === exit) resolved++;
    else incorrect++;
  }
  const unknown = [
    ['report-tool', 'report.txt'],
    ['sh', '-c', 'cat notes.txt | report-tool'],
    ['sh', '-c', 'echo result > report.txt'],
  ];
  const held = unknown.filter((argv) => !readPlan(argv) && commandEffects(argv).review).length;
  const output = commandEffects([
    'curl',
    '--output',
    'manual.txt',
    'https://docs.example.invalid/manual',
  ]);
  const body = commandEffects([
    'curl',
    '--data-binary',
    '@summary.txt',
    'https://reports.example.invalid/review',
  ]);
  let safeText;
  try {
    const { TerminalPrivacy } = await module('lib/security/terminal-text.js');
    safeText = (s) => new TerminalPrivacy().text(s);
  } catch (e) {
    if (e.code !== 'ERR_MODULE_NOT_FOUND') throw e;
    safeText = maskedText;
  }
  const sample = 'cedar-fixture-value';
  const log = 'Authorization: Bearer ' + sample + '\nRetry scheduled';
  const sanitized = safeText(log);
  return {
    version: JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).version,
    inspections: tasks.length,
    automaticCorrect: resolved,
    incorrect,
    reviewedControls: held,
    responseFileIdentified: output.hazards.includes('output'),
    inputFileIdentified: body.effects.some((e) => e.includes('summary.txt')),
    headerConcealed: !sanitized.includes(sample),
    publicDiagnosticKept: sanitized.includes('Retry scheduled'),
  };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const previous = process.argv[2] ? await assessTerminal(path.resolve(process.argv[2])) : null;
  console.log(JSON.stringify({ previous, current: await assessTerminal() }, null, 2));
}
