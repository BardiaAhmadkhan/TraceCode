import { XMLParser } from 'fast-xml-parser';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pageAddress } from './page-address.js';

// Sitemaps describe the deployment's own routes. Read captured files only, and
// follow sitemap index entries only on their declared site and inside this mount.
export async function sitemapPages(snapshot, mount) {
  const result = [],
    seen = new Set(),
    start = path.posix.join(mount, 'sitemap.xml');
  const pending = [{ file: start, site: null }];
  let budget = 4 * 1024 * 1024;
  const parser = new XMLParser({
    ignoreAttributes: true,
    removeNSPrefix: true,
    parseTagValue: false,
    processEntities: false,
  });
  const list = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
  while (pending.length && seen.size < 64) {
    const { file, site } = pending.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    const meta = snapshot.files.get(file);
    if (!meta || meta.size > budget || meta.size > 1024 * 1024) continue;
    budget -= meta.size;
    let doc;
    try {
      const text = await readFile(path.join(snapshot.root, file), 'utf8');
      if (/<!DOCTYPE|<!ENTITY/i.test(text)) continue;
      doc = parser.parse(text);
    } catch {
      continue;
    }
    const index = !!doc.sitemapindex;
    const rows = list(index ? doc.sitemapindex.sitemap : doc.urlset?.url)
      .map((r) => r?.loc)
      .filter((x) => typeof x === 'string');
    const base = 'http://project.invalid',
      entries = [];
    for (const value of rows)
      try {
        const u = new URL(value.replaceAll('&amp;', '&'), base + '/');
        if (
          !['http:', 'https:'].includes(u.protocol) ||
          u.username ||
          u.password ||
          value.startsWith('//') ||
          (!value.startsWith('/') && !/^https?:\/\//i.test(value))
        )
          continue;
        entries.push(u);
      } catch {}
    const origins = new Set(entries.map((u) => u.origin).filter((s) => s !== base));
    if (!site && origins.size > 1) continue;
    const declared = site || [...origins][0];
    for (const url of entries) {
      if (url.origin !== base && url.origin !== declared) continue;
      const route = pageAddress(url.pathname + url.search + url.hash);
      if (!route) continue;
      if (index) {
        if (url.search || url.hash || !url.pathname.endsWith('.xml')) continue;
        const file = path.posix.join(mount, decodeURIComponent(url.pathname).slice(1));
        if (pending.length < 64 && !seen.has(file) && snapshot.files.has(file))
          pending.push({ file, site: declared });
      } else if (!/\.(?:xml|json|jpe?g|png|pdf|svg|js|css)$/i.test(url.pathname))
        result.push({ path: route, file });
    }
  }
  return result;
}
