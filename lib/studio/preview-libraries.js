import { packageModuleImports, packageImportMap } from './package-modules.js';
import { publicPackage } from './guest/package-address.js';
import { publicPackageAssets } from './public-package-assets.js';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { parse } from 'parse5';
import MagicString from 'magic-string';
import {
  installScriptResolution,
  previewScriptPath,
  scriptIntegrity,
} from './guest/script-resolution.js';

const prefix = '/.tracecode/libraries/';
const threeHash = '9274bbcec8d96168626c732b5d31c775aa8cfb7eaa0599bec0c175908a2c1ce2';
const threePath = prefix + threeHash + '.js';
const aliases = Object.freeze(
  Object.fromEntries(
    [
      'https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js',
      'https://cdn.jsdelivr.net/npm/three@0.128.0/build/three.min.js',
      'https://unpkg.com/three@0.128.0/build/three.min.js',
    ].map((address) => [address, threePath]),
  ),
);

const packageHosts = [...new Set(Object.keys(aliases).map((s) => new URL(s).host))];
const hash = (algorithm, bytes) => createHash(algorithm).update(bytes).digest();
let bundled;
function threeBytes() {
  return (bundled ??= readFile(new URL('./vendor/three-r128/three.min.js.gz', import.meta.url))
    .then((compressed) => {
      const data = gunzipSync(compressed, { maxOutputLength: 603445 });
      if (data.length !== 603445 || hash('sha256', data).toString('hex') !== threeHash)
        throw Error('The installed preview library failed its integrity check.');
      return data;
    })
    .catch((e) => {
      bundled = undefined;
      throw e;
    }));
}
export const scriptBootstrap = Buffer.from(
  '(() => {\n' +
    publicPackage.toString() +
    '\n' +
    scriptIntegrity.toString() +
    '\n(' +
    installScriptResolution.toString() +
    ')(' +
    previewScriptPath.toString() +
    ',' +
    JSON.stringify(aliases) +
    ');\n})();\n',
);
const publisherDigests = {
  sha256: Buffer.from(threeHash, 'hex').toString('base64url'),
  sha384: 'CI3ELBVUz9XQO-97x6nwMDPosPR5XvsxW2ua7N1Xeygeh1IxtgqtCkGfQY9WWdHu',
  sha512: 'dLxUelApnYxpLt6K2iomGngnHO83iUvZytA3YjDUCjT0HDOHKXnVYdf3hU4JjM8uEhxf9nD1_ey98U3t2vZ0qQ',
};
export function isBundledScript(address, type, integrity) {
  if (previewScriptPath(address, 'http://project.invalid', type, '', aliases, false) !== threePath)
    return false;
  if (!integrity) return true;
  const proof = scriptIntegrity(integrity);
  return !!proof && proof.hashes.includes(publisherDigests[proof.algorithm]);
}

export function localizeScriptTags(html, origin, captured) {
  if (!/(?:https:)?\/\//i.test(html) || !/<(?:script|link|img|source)\b/i.test(html)) return html;
  // Most site documents carry only local scripts. Avoid a second HTML tree for
  // those pages. An entity in a tag can encode part of a publisher address.
  if (!/\bintegrity\s*=|<(?:script|link)\b[^<>]*&/i.test(html)) {
    const lower = html.toLowerCase();
    if (!packageHosts.some((host) => lower.includes(host))) return html;
  }
  const stack = [parse(html, { sourceCodeLocationInfo: true })];
  let output;
  while (stack.length) {
    const node = stack.pop();
    if (node.childNodes) for (const child of node.childNodes) stack.push(child);
    if (node.content) stack.push(node.content);
    if (!['script', 'link', 'img', 'source'].includes(node.tagName)) continue;
    const attr = (name) => node.attrs.find((a) => a.name === name)?.value;
    const key = node.tagName === 'link' ? 'href' : 'src';
    const address = attr(key),
      kind = attr('type')?.trim().toLowerCase();
    if (node.tagName === 'script' && !address && ['module', 'importmap'].includes(kind)) {
      const start = node.sourceCodeLocation?.startTag?.endOffset,
        end = node.sourceCodeLocation?.endTag?.startOffset;
      if (start != null && end != null) {
        const before = html.slice(start, end),
          after =
            kind === 'module' ? packageModuleImports(before, origin) : packageImportMap(before, origin);
        if (before !== after) {
          output ??= new MagicString(html);
          output.overwrite(start, end, after);
        }
      }
      continue;
    }
    const rel = attr('rel')?.toLowerCase().split(/\s+/) ?? [];
    const script =
      node.tagName === 'script' ||
      (node.tagName === 'link' && rel.includes('preload') && attr('as')?.toLowerCase() === 'script');
    const asset =
      node.tagName !== 'link' ||
      rel.some((token) => ['preload', 'modulepreload', 'stylesheet'].includes(token));
    const local = script
      ? previewScriptPath(address, origin, kind, attr('integrity'), aliases, captured)
      : asset && publicPackage(address)?.path;
    const at = node.sourceCodeLocation?.attrs?.[key];
    if (!local || !at) continue;
    output ??= new MagicString(html);
    output.overwrite(at.startOffset, at.endOffset, key + '="' + origin + local + '"');
  }
  return output?.toString() ?? html;
}

// A capture owns this index. Build it only if a project actually requests a
// local mirror. Never contact the URL supplied by project code.
export function createPreviewLibraries(session, dir) {
  const { snapshot } = session;
  const packages = publicPackageAssets(
    session,
    dir ?? session.target.sourceDir ?? session.target.dir,
    session.previewPackageOptions,
  );
  const captured = typeof dir === 'string';
  const compressedModules = new Map();
  async function moduleCandidate(pathname) {
    if (packages.hasDeclarations()) return true;
    let name;
    try {
      name = decodeURIComponent(pathname);
    } catch {
      return false;
    }
    if (name.includes('\\') || name.split('/').some((p) => p.startsWith('.'))) return false;
    const file = path.posix.join(dir ?? session.target.sourceDir ?? session.target.dir ?? '', name);
    const meta = snapshot?.files?.get(file);
    if (!meta || meta.size > 2 * 1024 * 1024 || !/\.m?js$/i.test(file)) return false;
    if (!compressedModules.has(file))
      compressedModules.set(
        file,
        readFile(path.join(snapshot.root, file))
          .then((data) => {
            packages.observe(file, data);
            return packages.hasDeclarations();
          })
          .catch(() => false),
      );
    return compressedModules.get(file);
  }
  let index;
  function localIndex() {
    if (index) return index;
    const byHash = new Map(),
      byName = new Map();
    for (const [file, meta] of snapshot.files) {
      if (
        (dir && !file.startsWith(dir + '/')) ||
        !/\.m?js$/i.test(file) ||
        file.split('/').some((s) => s.startsWith('.')) ||
        !meta.size ||
        meta.size > 8 * 1024 * 1024
      )
        continue;
      if (!byHash.has(meta.hash)) byHash.set(meta.hash, file);
      const name = path.posix.basename(file);
      if (!byName.has(name)) byName.set(name, new Set());
      byName.get(name).add(byHash.get(meta.hash));
    }
    return (index = { byHash, byName });
  }
  const digests = new Map();
  function strongDigest(file, algorithm) {
    const key = algorithm + ':' + snapshot.files.get(file).hash;
    if (!digests.has(key))
      digests.set(
        key,
        readFile(path.join(snapshot.root, file))
          .then((data) => hash(algorithm, data).toString('base64url'))
          .catch((error) => {
            digests.delete(key);
            throw error;
          }),
      );
    return digests.get(key);
  }
  async function verifiedCopy(algorithm, expected, name) {
    const { byHash, byName } = localIndex();
    const candidates =
      algorithm === 'sha256'
        ? expected
            .map((value) => byHash.get(Buffer.from(value, 'base64url').toString('hex')))
            .filter(Boolean)
        : (byName.get(name) ?? []);
    let remaining = 16 * 1024 * 1024,
      checked = 0;
    for (const file of candidates) {
      if (++checked > 64) break;
      const meta = snapshot.files.get(file);
      if (meta.size > remaining) continue;
      remaining -= meta.size;
      if (algorithm !== 'sha256' && !expected.includes(await strongDigest(file, algorithm))) continue;
      const data = await readFile(path.join(snapshot.root, file));
      if (data.length === meta.size && expected.includes(hash(algorithm, data).toString('base64url')))
        return data;
    }
    return null;
  }
  return {
    captured,
    observe: packages.observe,
    moduleCandidate,
    close: packages.close,
    async serve(req, res, pathname, search) {
      if (!pathname.startsWith(prefix))
        return packages.serve(
          req,
          res,
          pathname,
          captured
            ? async (ref) => {
                const value = new URLSearchParams(search).get('proof');
                if (!value || value.length > 750) return null;
                const match = /^(sha256|sha384|sha512)-([A-Za-z0-9_.-]+)$/.exec(value);
                if (!match) return null;
                const proof = scriptIntegrity(
                  match[2]
                    .split('.')
                    .map((h) => match[1] + '-' + h)
                    .join(' '),
                );
                return proof
                  ? verifiedCopy(proof.algorithm, proof.hashes, path.posix.basename(ref.file))
                  : null;
              }
            : null,
        );
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { allow: 'GET, HEAD' }).end();
        return true;
      }
      let data;
      if (pathname === threePath) data = await threeBytes();
      else if (captured && pathname.length <= 950) {
        const match = /^sri\/(sha256|sha384|sha512)\/([A-Za-z0-9_.-]+)\/([\w@.-]{1,160}\.m?js)$/i.exec(
          pathname.slice(prefix.length),
        );
        if (match && !match[3].startsWith('.')) {
          const [, algorithm, values, name] = match;
          const expected = values.split('.');
          if (
            expected.length <= 8 &&
            expected.every(
              (s) =>
                /^[A-Za-z0-9_-]+$/.test(s) &&
                s.length === { sha256: 43, sha384: 64, sha512: 86 }[algorithm],
            )
          )
            data = await verifiedCopy(algorithm, expected, name);
        }
      }
      if (!data) res.writeHead(404).end();
      else
        res
          .writeHead(200, { 'content-type': 'text/javascript', 'content-length': data.length })
          .end(req.method === 'HEAD' ? undefined : data);
      return true;
    },
  };
}
