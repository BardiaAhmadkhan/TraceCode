import { parse } from 'smol-toml';
const keys = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.keys(v) : []);
const packages = (items) =>
  Array.isArray(items)
    ? items.flatMap((s) => (typeof s === 'string' ? (s.match(/^[\w.-]+/) ?? []) : []))
    : [];
const coordinate = (s) =>
  s
    .replace(/\/v\d+$/, '')
    .split(/[/:]/)
    .at(-1);
export function declaredPackages(file, raw) {
  if (raw.length > 131072) return [];
  const name = file.split('/').at(-1).toLowerCase(),
    text = raw.replace(/^\uFEFF/, '');
  try {
    if (name === 'package.json' || name === 'composer.json') {
      const p = JSON.parse(text);
      return [
        ...keys(p.dependencies),
        ...keys(p.peerDependencies),
        ...keys(p.optionalDependencies),
        ...keys(p.require),
        ...keys(p.devDependencies).filter((x) =>
          ['vite', '@vitejs/plugin-react', '@angular/cli'].includes(x),
        ),
      ];
    }
    if (name === 'pyproject.toml') {
      const p = parse(text),
        poetry = p.tool?.poetry;
      return [
        ...packages(p.project?.dependencies),
        ...Object.values(p.project?.['optional-dependencies'] ?? {}).flatMap(packages),
        ...keys(poetry?.dependencies),
      ];
    }
    if (name === 'cargo.toml') {
      const p = parse(text),
        sets = [
          p.dependencies,
          p.workspace?.dependencies,
          ...Object.values(p.target ?? {}).map((t) => t?.dependencies),
        ];
      return sets.flatMap((s) => keys(s).map((k) => s[k]?.package ?? k));
    }
    if (/^requirements.*\.txt$/.test(name))
      return text.split(/\r?\n/).flatMap((s) => s.trim().match(/^[A-Za-z][\w.-]*/)?.[0] ?? []);
    if (name === 'go.mod') {
      const matches = text.matchAll(/^[ \t]*require[ \t]+(?:\(([^)]*)\)|([^\r\n]+))/gm);
      return [...matches].flatMap((m) =>
        (m[1] ?? m[2])
          .split(/\r?\n/)
          .map((s) => s.trim().split(/\s+/)[0])
          .filter((s) => s && !s.startsWith('//'))
          .map(coordinate),
      );
    }
    if (name === 'gemfile')
      return [...text.matchAll(/^[ \t]*gem\s+["']([^"']+)["']/gm)].map((m) => m[1]);
    const xml = text.replace(/<!--[\s\S]*?-->/g, '');
    if (name === 'pom.xml')
      return [
        ...xml
          .replace(/<dependencyManagement\b[^>]*>[\s\S]*?<\/dependencyManagement>/g, '')
          .matchAll(/<dependency\b[^>]*>([\s\S]*?)<\/dependency>/g),
      ]
        .filter((m) => !/<scope>\s*(?:test|provided|import)\s*<\/scope>/.test(m[1]))
        .flatMap((m) => m[1].match(/<artifactId>\s*([\w.-]+)\s*<\/artifactId>/)?.[1] ?? []);
    if (/\.(?:csproj|fsproj)$/.test(name))
      return [
        ...xml.matchAll(/<PackageReference\b[^>]*?\b(?:Include|Update)\s*=\s*["']([\w.-]+)["']/gi),
      ].map((m) => m[1]);
    if (/^build\.gradle/.test(name))
      return [
        ...text.matchAll(/^\s*(?:implementation|api|runtimeOnly)\s*\(?["'][^:"']+:([^:"']+)/gm),
      ].map((m) => m[1]);
    if (name === 'cmakelists.txt')
      return [...text.matchAll(/^\s*find_package\s*\(\s*([\w.-]+)/gim)].map((m) => m[1]);
  } catch {
    /* A malformed manifest supplies no dependency evidence. */
  }
  return [];
}
