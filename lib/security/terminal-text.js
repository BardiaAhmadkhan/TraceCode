import {
  privacyFields as fields,
  matcher,
  addLiteralMatches,
  terminalPlain,
  terminalControl,
} from './private-fields.js';
export { terminalPlain } from './private-fields.js';
import { fitUtf8 } from '../coding/source-windows.js';

const concealed = '[redacted]';
const withheld = '[Diagnostic withheld because its privacy inspection limit was reached.]';
const sensitiveOption =
  /^--(?:password|passwd|token|access-token|auth-token|api-key|client-secret|oauth2-bearer)$/i;
const maxText = 2 * 1024 * 1024;

function cover(ranges, text) {
  if (!ranges.length) return text;
  ranges.sort((a, b) => a.start - b.start || b.end - a.end);
  const pieces = [];
  let at = 0;
  for (let i = 0; i < ranges.length; i++) {
    const start = ranges[i].start;
    let end = ranges[i].end;
    while (i + 1 < ranges.length && ranges[i + 1].start <= end) end = Math.max(end, ranges[++i].end);
    pieces.push(text.slice(at, start), concealed);
    // Keep source record boundaries for line-oriented inspections.
    const lines = text.slice(start, end).match(/\n/g);
    if (lines) pieces.push('\n'.repeat(lines.length));
    at = end;
  }
  pieces.push(text.slice(at));
  return pieces.join('');
}

function diagnosticEncoding(bytes) {
  if (bytes[0] === 255 && bytes[1] === 254) return 'utf-16le';
  if (bytes[0] === 254 && bytes[1] === 255) return 'utf-16be';
  return 'utf-8';
}
export class TerminalPrivacy {
  #values = new Set();
  #size = 0;
  #index;
  #overflow = false;
  constructor(argv = []) {
    this.learnArguments(argv);
  }
  learnArguments(argv) {
    for (let i = 0; i < argv.length; i++) {
      const word = argv[i];
      this.learn(word);
      const pos = word.indexOf('='),
        key = pos < 0 ? word : word.slice(0, pos);
      if (sensitiveOption.test(key)) this.#remember(pos >= 0 ? word.slice(pos + 1) : argv[i + 1]);
      if (/(?:^|[\\/])curl(?:\.exe)?$/i.test(argv[0])) {
        let pair;
        if (['--user', '-u', '--proxy-user', '-U'].includes(word)) pair = argv[i + 1];
        else if (/^--(?:proxy-)?user=/.test(word)) pair = word.slice(word.indexOf('=') + 1);
        else if (/^-[uU].+/.test(word)) pair = word.slice(2);
        if (pair) {
          const colon = pair.indexOf(':');
          if (colon >= 0) this.#remember(pair.slice(colon + 1));
        }
        if (word.startsWith('-H') && word.length > 2) this.learn(word.slice(2));
        let cookie;
        if (word === '-b' || word === '--cookie') cookie = argv[i + 1];
        else if (word.startsWith('--cookie=')) cookie = word.slice(9);
        else if (word.startsWith('-b') && word.length > 2) cookie = word.slice(2);
        if (cookie?.includes('=')) this.learn('Cookie: ' + cookie);
      }
    }
  }
  #remember(value) {
    if (
      typeof value !== 'string' ||
      !value ||
      value === concealed ||
      /^█+$/.test(value) ||
      this.#values.has(value) ||
      this.#overflow
    )
      return;
    if (this.#values.size >= 96 || this.#size + value.length > 24 * 1024) {
      this.#overflow = true;
      return;
    }
    this.#values.add(value);
    this.#size += value.length;
    this.#index = undefined;
  }
  includeKnown(values, limited = false) {
    if (limited) this.#overflow = true;
    for (const value of values) this.#remember(value);
  }
  get sensitive() {
    return this.#values.size > 0 || this.#overflow;
  }
  learn(value) {
    if (typeof value !== 'string') return;
    if (Buffer.byteLength(value) > maxText) {
      this.#overflow = true;
      return;
    }
    if (!fields(terminalPlain(value), (v) => this.#remember(v))) this.#overflow = true;
  }
  text(value, { strict = false, source = false } = {}) {
    if (typeof value !== 'string') return value;
    const refuse = () => {
      if (strict) throw Error('The inspection exceeded its privacy budget. Choose a smaller input.');
      return withheld;
    };
    if (this.#overflow || Buffer.byteLength(value) > maxText) return refuse();
    const plain = terminalPlain(value, source),
      ranges = fields(plain, (v) => this.#remember(v));
    if (!ranges) this.#overflow = true;
    if (this.#overflow || ranges.length > 4096) return refuse();
    if (this.#values.size) {
      const nodes = (this.#index ??= matcher(this.#values));
      if (!addLiteralMatches(ranges, plain, nodes)) return refuse();
    }
    return cover(ranges, plain);
  }
  transcript(stdout, stderr) {
    let streams;
    try {
      streams = [stdout, stderr].map((bytes) =>
        new TextDecoder(diagnosticEncoding(bytes), { fatal: true }).decode(bytes),
      );
    } catch {
      return '[Diagnostic withheld because its text encoding could not be verified.]';
    }
    if (streams.some((s) => s.includes('\0')))
      return '[Binary command output withheld from the conversation.]';
    for (const stream of streams) this.learn(stream);
    return terminalExcerpt(
      streams
        .map((s) => this.text(s))
        .filter(Boolean)
        .join('\n'),
      16000,
      true,
    );
  }
  artifactIssue(bytes, name) {
    if (this.text(name) !== name) return 'Private information in the file name.';
    const declared =
      /\.(?:txt|log|csv|tsv|md|jsonl?|ya?ml|ini|xml|html?|svg|css|[cm]?[jt]sx?|py|sh|env|toml|sql)$/i.test(
        name,
      );
    const encoding = diagnosticEncoding(bytes);
    if (encoding === 'utf-8' && !declared && bytes.subarray(0, 8192).includes(0)) return null;
    if (bytes.length > maxText) {
      if (declared || encoding !== 'utf-8')
        return 'The text output exceeds the privacy inspection limit.';
      try {
        new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, 8192), { stream: true });
      } catch {
        return null;
      }
      return 'The text output exceeds the privacy inspection limit.';
    }
    let value;
    try {
      value = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    } catch {
      return declared || encoding !== 'utf-8'
        ? 'The text output could not be decoded for inspection.'
        : null;
    }
    if (terminalControl.test(value.replace(/[\t\n\r]/g, '')))
      return 'The text output contains terminal control metadata.';
    const plain = terminalPlain(value);
    if (this.text(plain) !== plain) return 'The text output contains private information.';
    return null;
  }
  project(value) {
    const walk = (data, fn) =>
      Array.isArray(data)
        ? data.map((v) => walk(v, fn))
        : data && typeof data === 'object'
          ? Object.fromEntries(Object.entries(data).map(([k, v]) => [k, walk(v, fn)]))
          : typeof data === 'string'
            ? fn(data)
            : data;
    walk(value, (v) => this.learn(v));
    return walk(value, (v) => this.text(v));
  }
}
export function terminalExcerpt(text, limit = 16000, tail = false) {
  if (Buffer.byteLength(text) <= limit) return text;
  if (limit < 19) return '[Output shortened]'.slice(0, Math.max(0, limit));
  const note = '[Output shortened]\n',
    room = Math.max(0, limit - Buffer.byteLength(note));
  return tail
    ? note + text.slice(fitUtf8(text, text.length, 0, room))
    : text.slice(0, fitUtf8(text, 0, text.length, room)) + '\n[Output shortened]';
}
