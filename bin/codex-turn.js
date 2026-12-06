// Codex invokes this private session notifier with its native turn-completion JSON.
import { readFileSync, existsSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
const [dir, raw] = process.argv.slice(2);
try {
  const event = JSON.parse(raw);
  if (event.type === 'agent-turn-complete') {
    const revision = readFileSync(path.join(dir, 'current-request'), 'utf8');
    const input = event['input-messages']?.at(-1);
    if (
      /^[0-9a-f]{16}$/.test(revision) &&
      typeof input === 'string' &&
      input.includes(revision) &&
      existsSync(path.join(dir, revision + '.json'))
    ) {
      const target = path.join(dir, revision + '.turn'),
        temp = target + '.' + randomUUID();
      try {
        writeFileSync(
          temp,
          JSON.stringify({
            turn: String(event['turn-id'] || randomUUID()),
            summary: String(event['last-assistant-message'] ?? '').slice(0, 1800),
            checks: [],
          }),
          { mode: 0o600, flag: 'wx' },
        );
        renameSync(temp, target);
      } finally {
        rmSync(temp, { force: true });
      }
    }
  }
} catch {
  /* A closed or superseded session has no result to deliver. */
}
