// This program runs inside the immutable, offline verification image.
const fs = require('node:fs');
const path = require('node:path').posix;
const vm = require('node:vm');
const util = require('node:util');
const spec = JSON.parse(fs.readFileSync(0, 'utf8'));
function inventory(names) {
  const dirs = process.env.PATH.split(':').filter((d) => d.startsWith('/'));
  return {
    nodeVersion: process.version,
    tools: names.map((name) => ({
      name,
      paths: [...new Set(dirs.map((d) => path.join(d, name)))].filter((f) => {
        try {
          fs.accessSync(f, fs.constants.X_OK);
          return fs.statSync(f).isFile();
        } catch {
          return false;
        }
      }),
    })),
  };
}
function verify() {
  const inputs = new Map(spec.files),
    logs = [];
  let bytes = 0;
  function log(...args) {
    const text = util.formatWithOptions(
      { maxArrayLength: 80, maxStringLength: 2000, depth: 4, customInspect: false },
      ...args,
    );
    bytes += Buffer.byteLength(text) + 1;
    if (bytes > 16000) throw Error('The verification output limit was reached.');
    logs.push(text);
  }
  const capture = Object.freeze({ log, info: log, warn: log, error: log });
  const read = Object.freeze({
    readFileSync(name, encoding) {
      const text = inputs.get(path.join(spec.cwd || '.', name));
      if (typeof text !== 'string' || !['utf-8', 'utf8'].includes(encoding))
        throw Error('This input was not included in the reviewed check.');
      return text;
    },
  });
  const options = { timeout: 900, contextCodeGeneration: { strings: false, wasm: false } };
  const contexts = Object.freeze({
    createContext: (globals = {}) =>
      vm.createContext(globals, { codeGeneration: options.contextCodeGeneration }),
    runInContext: (code, ctx) => vm.runInContext(code, ctx, options),
    runInNewContext: (code, globals = {}) => vm.runInNewContext(code, globals, options),
  });
  const allowed = new Map([
    ['fs', read],
    ['vm', contexts],
    ['assert', require('node:assert')],
    ['assert/strict', require('node:assert/strict')],
  ]);
  const tools = {
    console: capture,
    require(name) {
      const api = allowed.get(String(name).replace(/^node:/, ''));
      if (!api) throw Error('This module is outside the reviewed check.');
      return api;
    },
  };
  vm.runInNewContext(spec.code, tools, { ...options, timeout: 2200, microtaskMode: 'afterEvaluate' });
  return { output: logs.join('\n') };
}
try {
  const value = spec.names ? inventory(spec.names) : verify();
  process.stdout.write(JSON.stringify({ ok: true, ...value }));
} catch (error) {
  const detail = String(error?.message ?? 'Check failed');
  const message =
    Buffer.byteLength(detail) > 4000
      ? 'The check returned a diagnostic beyond the output limit.'
      : detail;
  process.stdout.write(JSON.stringify({ ok: false, error: message }));
}
