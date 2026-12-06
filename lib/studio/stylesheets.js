import path from 'node:path';
import { readFile } from 'node:fs/promises';
import postcss from 'postcss';
export async function readStyleRules(snapshot, files) {
  const rules = [],
    errors = [];
  let bytes = 0,
    limited = false;
  for (const file of files) {
    const meta = snapshot.files.get(file);
    if (!meta || meta.size > 2 * 1024 * 1024 || (bytes += meta.size) > 16 * 1024 * 1024) {
      limited = true;
      continue;
    }
    try {
      const root = postcss.parse(await readFile(path.join(snapshot.root, file), 'utf8'), {
        from: undefined,
      });
      root.walkRules((rule) => {
        if (rules.length >= 2048) {
          limited = true;
          return false;
        }
        const context = [];
        for (let at = rule.parent; at && at.type !== 'root'; at = at.parent)
          if (at.type === 'atrule') context.unshift(('@' + at.name + ' ' + at.params).slice(0, 180));
        rules.push({
          file,
          hash: meta.hash,
          line: rule.source.start.line,
          last: rule.source.end.line,
          selector: rule.selector.slice(0, 320),
          context,
          properties: (rule.nodes ?? [])
            .filter((n) => n.type === 'decl')
            .slice(0, 24)
            .map((d) => ({
              name: d.prop.slice(0, 90),
              value: d.value.slice(0, 160),
              line: d.source?.start?.line,
            })),
        });
      });
    } catch (e) {
      errors.push({
        file,
        line: e.line || 1,
        message: String(e.reason || 'Unable to parse stylesheet').slice(0, 200),
      });
    }
  }
  return { rules, errors, limited };
}
