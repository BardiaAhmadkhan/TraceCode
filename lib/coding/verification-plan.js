import ts from 'typescript';
import path from 'node:path';
import { localSource } from './project-path.js';
import { maskedText } from '../security/credentials.js';

const globals = new Set(
  'undefined NaN Infinity console Math Number BigInt String Boolean Object Array Set Map WeakMap WeakSet JSON RegExp Error TypeError RangeError Date Symbol Proxy Reflect URL URLSearchParams Int8Array Uint8Array Uint8ClampedArray Float32Array Float64Array parseInt parseFloat isNaN isFinite structuredClone require document window'.split(
    ' ',
  ),
);
const reserved = new Set(
  'globalThis global process module exports eval Function AsyncFunction constructor __proto__ prototype importScripts fetch XMLHttpRequest WebSocket navigator location localStorage sessionStorage indexedDB Worker SharedWorker Deno Bun'.split(
    ' ',
  ),
);
const modules = new Set(['fs', 'vm', 'assert', 'assert/strict']);
const methods = { fs: ['readFileSync'], vm: ['runInContext', 'runInNewContext', 'createContext'] };
const scriptFile = /\.(?:c?js)$/i;
const reject = () => {
  throw new RangeError('Outside the read-only verification language');
};
const literal = (n) => (n && ts.isStringLiteralLike(n) ? n.text : null);
const isFunction = (n) =>
  ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n);

function nodeInput(argv) {
  if (
    !Array.isArray(argv) ||
    argv.some((v) => typeof v !== 'string' || v.includes('\0') || v.length > 8192)
  )
    return null;
  if (
    argv.length === 3 &&
    ['sh', '/bin/sh', 'bash', '/bin/bash'].includes(argv[0]) &&
    argv[1] === '-c'
  ) {
    // A quoted delimiter disables shell interpolation. Require a single, complete document.
    const m =
      /^node(?:[ \t]+-)?[ \t]*<<[ \t]*'([A-Za-z_]\w*)'[ \t]*\r?\n([\s\S]*)\r?\n\1(?:\r?\n)?$/.exec(
        argv[2],
      );
    if (!m || m[2].split(/\r?\n/).includes(m[1])) return null;
    return { code: m[2] };
  }
  if (argv[0] !== 'node') return null;
  if (argv.length === 3 && ['-e', '--eval'].includes(argv[1])) return { code: argv[2] };
  if (argv.length === 2 && scriptFile.test(argv[1])) return { file: argv[1] };
  if (argv.length === 3 && ['--check', '-c'].includes(argv[1]) && scriptFile.test(argv[2]))
    return { file: argv[2], syntaxOnly: true };
  return null;
}

export function verificationPlan(argv, cwd, read) {
  const input = nodeInput(argv);
  if (!input) return null;
  const files = new Map(),
    scanned = new Set();
  let visits = 0,
    bytes = 0,
    observable = false;
  function source(name) {
    const file = localSource(cwd, name);
    if (!file || !/\.(?:[cm]?js|json|html?|css|txt|csv)$/i.test(file)) reject();
    if (!files.has(file)) {
      if (files.size >= 8) reject();
      const text = read(file);
      const size = Buffer.byteLength(text);
      if (size > 32768 || (bytes += size) > 98304 || maskedText(text) !== text) reject();
      files.set(file, text);
    }
    return files.get(file);
  }
  function analyze(code, depth = 0) {
    if (depth > 5 || Buffer.byteLength(code) > 32768) reject();
    if (scanned.has(code)) return;
    if (scanned.size >= 20) reject();
    scanned.add(code);
    const ast = ts.createSourceFile('check.js', code, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
    if (ast.parseDiagnostics.length) reject();
    const vars = new Map(),
      names = new Set(),
      calls = new Map(),
      params = new Map(),
      bindings = new Map();
    const add = (map, k, v) => map.set(k, [...(map.get(k) ?? []), v]);
    function declared(n) {
      if (ts.isIdentifier(n)) names.add(n.text);
      else if (ts.isBindingPattern(n)) for (const x of n.elements) if (x.name) declared(x.name);
    }
    function moduleName(n) {
      if (
        !n ||
        !ts.isCallExpression(n) ||
        !ts.isIdentifier(n.expression) ||
        n.expression.text !== 'require'
      )
        return null;
      const raw = literal(n.arguments[0]);
      if (n.arguments.length !== 1 || !raw) reject();
      const name = raw.replace(/^node:/, '');
      if (!modules.has(name)) reject();
      if (name.startsWith('assert')) observable = true;
      return name;
    }
    function collect(n) {
      if (++visits > 24000) reject();
      if (ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isBindingElement(n)) declared(n.name);
      if (isFunction(n)) {
        const name =
          n.name?.text ?? (ts.isVariableDeclaration(n.parent) ? n.parent.name.text : undefined);
        if (name) {
          names.add(name);
          n.parameters.forEach((p, i) => {
            if (ts.isIdentifier(p.name)) add(params, p.name.text, { name, i });
          });
        }
      }
      if (ts.isVariableDeclaration(n) && n.initializer) {
        if (ts.isIdentifier(n.name)) add(vars, n.name.text, n.initializer);
        const mod = moduleName(n.initializer);
        if (mod && methods[mod]) {
          if (!(n.parent.flags & ts.NodeFlags.Const)) reject();
          if (ts.isIdentifier(n.name)) {
            if (bindings.has(n.name.text)) reject();
            bindings.set(n.name.text, { mod });
          } else if (ts.isObjectBindingPattern(n.name))
            for (const entry of n.name.elements) {
              const member = (entry.propertyName ?? entry.name).text;
              if (
                !methods[mod].includes(member) ||
                entry.dotDotDotToken ||
                !ts.isIdentifier(entry.name) ||
                bindings.has(entry.name.text)
              )
                reject();
              bindings.set(entry.name.text, { mod, member });
            }
          else reject();
        }
      }
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression))
        add(calls, n.expression.text, n.arguments);
      ts.forEachChild(n, collect);
    }
    collect(ast);
    function verifiedText(n, level = 0) {
      if (level > 6 || !n || ++visits > 24000) reject();
      const fixed = literal(n);
      if (fixed !== null) {
        analyze(fixed, depth + 1);
        return;
      }
      if (ts.isParenthesizedExpression(n)) return verifiedText(n.expression, level + 1);
      if (ts.isIdentifier(n)) {
        const v = vars.get(n.text),
          p = params.get(n.text);
        if (v?.length === 1 && !p && v[0].parent.parent.flags & ts.NodeFlags.Const)
          return verifiedText(v[0], level + 1);
        if (p?.length === 1 && !v) {
          const sites = calls.get(p[0].name);
          if (!sites?.length || sites.length > 12) reject();
          for (const args of sites) verifiedText(args[p[0].i], level + 1);
          return;
        }
      }
      if (ts.isCallExpression(n) && cap(n.expression)?.member === 'readFileSync') {
        const file = literal(n.arguments[0]);
        if (file === null) reject();
        analyze(source(file), depth + 1);
        return;
      }
      reject();
    }
    function cap(n) {
      if (ts.isIdentifier(n)) return bindings.get(n.text);
      if (ts.isPropertyAccessExpression(n)) {
        const base = n.expression;
        const mod = ts.isIdentifier(base) ? bindings.get(base.text)?.mod : moduleName(base);
        if (methods[mod]) return { mod, member: n.name.text };
      }
      return null;
    }
    function walk(n) {
      if (
        ++visits > 24000 ||
        ts.isAwaitExpression(n) ||
        n.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ||
        ts.isImportDeclaration(n) ||
        ts.isExportDeclaration(n) ||
        n.kind === ts.SyntaxKind.ImportKeyword ||
        n.kind === ts.SyntaxKind.WithStatement ||
        n.kind === ts.SyntaxKind.ThisKeyword ||
        ts.isMetaProperty(n) ||
        ts.isClassDeclaration(n) ||
        ts.isTaggedTemplateExpression(n)
      )
        reject();
      if (
        ts.isElementAccessExpression(n) &&
        !ts.isNumericLiteral(n.argumentExpression) &&
        !ts.isIdentifier(n.argumentExpression)
      )
        reject();
      if (ts.isIdentifier(n)) {
        const id = n.text,
          p = n.parent;
        if (reserved.has(id)) reject();
        const isKey =
          (ts.isPropertyAccessExpression(p) && p.name === n) ||
          (ts.isPropertyAssignment(p) && p.name === n) ||
          (ts.isMethodDeclaration(p) && p.name === n) ||
          (ts.isBindingElement(p) && p.propertyName === n);
        if (!isKey && !names.has(id) && !globals.has(id)) reject();
        if (id === 'require' && !(ts.isCallExpression(p) && p.expression === n)) reject();
        if (
          bindings.has(id) &&
          !isKey &&
          p.name !== n &&
          !(ts.isPropertyAccessExpression(p) && p.expression === n) &&
          !(ts.isCallExpression(p) && p.expression === n)
        )
          reject();
      }
      if (
        ts.isBinaryExpression(n) &&
        ts.isAssignmentOperator(n.operatorToken.kind) &&
        ts.isIdentifier(n.left) &&
        (bindings.has(n.left.text) ||
          params.has(n.left.text) ||
          (vars.has(n.left.text) &&
            vars
              .get(n.left.text)
              .some((v) => ts.isCallExpression(v) && cap(v.expression)?.member === 'readFileSync')))
      )
        reject();
      if (ts.isCallExpression(n)) {
        const mod = moduleName(n);
        if (
          mod &&
          methods[mod] &&
          !(ts.isVariableDeclaration(n.parent) || ts.isPropertyAccessExpression(n.parent))
        )
          reject();
        const c = cap(n.expression);
        if (c && (!c.member || !methods[c.mod].includes(c.member))) reject();
        if (c?.member === 'readFileSync') {
          const file = literal(n.arguments[0]);
          if (
            file === null ||
            n.arguments.length !== 2 ||
            !['utf8', 'utf-8'].includes(literal(n.arguments[1]))
          )
            reject();
          source(file);
        }
        if (['runInNewContext', 'runInContext'].includes(c?.member)) verifiedText(n.arguments[0]);
        if (
          ts.isPropertyAccessExpression(n.expression) &&
          n.expression.expression.getText(ast) === 'console' &&
          ['log', 'info', 'warn', 'error'].includes(n.expression.name.text)
        )
          observable = true;
      }
      if (ts.isPropertyAccessExpression(n)) {
        const c = cap(n);
        if (
          c &&
          (!(ts.isCallExpression(n.parent) && n.parent.expression === n) ||
            !methods[c.mod].includes(c.member))
        )
          reject();
      }
      ts.forEachChild(n, walk);
    }
    walk(ast);
  }
  try {
    const code = input.file ? source(input.file) : input.code;
    if (!input.syntaxOnly) {
      if (maskedText(code) !== code) return null;
      analyze(code);
      if (!observable) return null;
    }
    let moduleType;
    if (input.syntaxOnly) {
      if (input.file.endsWith('.cjs')) moduleType = 'commonjs';
      else {
        let dir = path.posix.dirname(localSource(cwd, input.file));
        while (true) {
          try {
            const config = JSON.parse(read(path.posix.join(dir, 'package.json')));
            if (['module', 'commonjs'].includes(config.type)) moduleType = config.type;
            break;
          } catch (error) {
            if (error instanceof SyntaxError) reject();
            if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
          }
          if (dir === '.') break;
          dir = path.posix.dirname(dir);
        }
      }
    }
    return { code, cwd, syntaxOnly: !!input.syntaxOnly, moduleType, files: [...files] };
  } catch (e) {
    if (
      e instanceof RangeError ||
      e.code === 'ENOENT' ||
      e.code === 'ENOTDIR' ||
      e.message?.startsWith('Choose ') ||
      e.message?.includes('text viewer limit')
    )
      return null;
    throw e;
  }
}
