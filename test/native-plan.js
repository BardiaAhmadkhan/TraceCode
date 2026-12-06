import { createRequire } from 'node:module';
import { TerminalInput } from '../lib/coding/terminal-input.js';
const require = createRequire(import.meta.url);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
export async function nativePlanTurn(exe, args, cwd, env, command, received) {
  const { Terminal } = require('@xterm/xterm');
  const screen = new Terminal({ cols: 128, rows: 34, allowProposedApi: true, logLevel: 'off' });
  const client = require('node-pty').spawn(exe, ['--no-daemon', ...args], {
    cwd,
    env: { ...env, TERM: 'xterm-256color' },
    cols: screen.cols,
    rows: screen.rows,
    name: 'xterm-256color',
  });
  let ended = false;
  const input = new TerminalInput();
  const exit = new Promise((resolve) =>
    client.onExit(() => {
      ended = true;
      resolve();
    }),
  );
  const text = () => {
    const b = screen.buffer.active;
    return Array.from(
      { length: screen.rows },
      (_, i) => b.getLine(b.viewportY + i)?.translateToString(true) ?? '',
    ).join('\n');
  };
  client.onData((data) => {
    input.observe(data);
    screen.write(data);
  });
  screen.onData((data) => {
    if (!ended) client.write(input.encode(data));
  });
  const enter = () => client.write(input.encode('\r'));
  try {
    let settled = 0,
      choiceSent = false;
    for (let i = 0; i < 240 && !ended; i++) {
      const shown = text();
      if (/Meet GPT/i.test(shown) && /Use existing model/i.test(shown)) {
        settled = 0;
        if (!choiceSent) {
          choiceSent = true;
          client.write('\x1b[B');
          await pause(250);
          if (!/[›❯>]\s*2\.\s*Use existing model/i.test(text()))
            throw new Error('The fixture could not select its configured model.');
          client.write('\r');
        }
      } else if (
        /shortcuts|context left|Ask Codex|Write tests|Implement|Find and fix|Explain this codebase/i.test(
          shown,
        )
      ) {
        if (++settled >= 18) break;
      } else settled = 0;
      await pause(100);
    }
    if (ended || settled < 18)
      throw new Error('The isolated Codex prompt did not open. ' + text().trim().slice(-400));
    client.write('\x1b[200~' + command + '\x1b[201~');
    await pause(1100);
    enter();
    for (let i = 0; i < 230 && !ended && !received(); i++) await pause(100);
    if (!received())
      throw new Error(
        'The prepared Plan request did not reach the fixture. Win32 input ' +
          input.keyRecords +
          '. ' +
          text().trim().slice(-550),
      );
  } catch (error) {
    console.error(error.message);
    throw error;
  } finally {
    if (!ended) {
      client.write('\x03');
      await pause(500);
      if (!ended) client.write('\x03');
    }
    await Promise.race([exit, pause(1200)]);
    if (!ended) client.kill();
    await Promise.race([exit, pause(3500)]);
    screen.dispose();
  }
}
