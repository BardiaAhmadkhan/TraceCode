import { XMLParser } from 'fast-xml-parser';
import path from 'node:path';
function major(v) {
  const value = String(v ?? '')
    .trim()
    .replace(/^1\.(?=\d)/, '');
  return /^\d{1,2}(?:\.\d+)*$/.test(value) ? value.split('.')[0] : null;
}
export async function jvmPlan({ maven, manifest, read, has, dir, mainFiles }) {
  const text = await read(manifest),
    pin = (await read('.java-version')).trim(),
    requirements = [];
  let js,
    entry,
    web = false,
    application = false;
  if (maven) {
    if (/<!DOCTYPE/i.test(text)) throw new Error('This project has an external XML type declaration.');
    const p = new XMLParser({ processEntities: false, parseTagValue: false }).parse(text).project;
    if (!p) throw new Error('Invalid Maven project.');
    if (p.packaging === 'pom')
      throw new Error('Aggregate Maven project. Select a module with an application entry point.');
    const props = p.properties ?? {};
    js = props['maven.compiler.release'] ?? props['java.version'] ?? props['maven.compiler.target'];
    if (js?.startsWith('${')) js = props[js.slice(2, -1)];
    entry = /<mainClass>\s*([\w.$]+)\s*<\/mainClass>/.exec(text)?.[1];
    web = /spring-boot-starter-(?:web|webflux)/.test(text);
  } else {
    js = /JavaLanguageVersion\.of\(\s*(\d+)\s*\)|JavaVersion\.VERSION_(\d+)/
      .exec(text)
      ?.slice(1)
      .find(Boolean);
    entry = /mainClass(?:Name)?\s*(?:=|\.set\()?\s*['"]([\w.$]+)['"]/.exec(text)?.[1];
    application = /\bapplication\b/.test(text);
    web = /spring-boot-starter-(?:web|webflux)/.test(text);
  }
  if ((js && !major(js)) || (pin && !major(pin)))
    throw new Error('Unsupported JDK declaration. Provide a resolved version or a container build.');
  const release = major(pin) ?? major(js) ?? '21';
  if (pin && js && Number(release) < Number(major(js)))
    throw new Error('The pinned JDK cannot compile the requested Java release.');
  if (pin) requirements.push({ tool: 'JDK', value: pin, file: '.java-version' });
  if (js) requirements.push({ tool: 'Java release', value: js, file: manifest });
  if (!entry) {
    const matches = [];
    for (const f of mainFiles.slice(0, 80)) {
      const code = await read(f);
      if (/static\s+void\s+main\s*\(/.test(code)) {
        const pkg = /^\s*package\s+([\w.]+)\s*;/m.exec(code)?.[1];
        matches.push((pkg ? pkg + '.' : '') + path.posix.basename(f, '.java'));
      }
    }
    if (matches.length === 1) entry = matches[0];
  }
  const wrapper = maven ? 'mvnw' : 'gradlew',
    hasWrapper = has(wrapper);
  const tool = hasWrapper ? './' + wrapper : maven ? 'mvn' : 'gradle';
  const propFile = maven
    ? '.mvn/wrapper/maven-wrapper.properties'
    : 'gradle/wrapper/gradle-wrapper.properties';
  const distribution = /^distributionUrl\s*=\s*(.+)$/m.exec(await read(propFile))?.[1]?.trim();
  requirements.push({
    tool: maven ? 'Maven' : 'Gradle',
    value: hasWrapper ? (distribution ?? 'project wrapper') : maven ? '3.9' : '8.14.3',
    file: hasWrapper ? propFile : manifest,
  });
  const image = hasWrapper
    ? 'eclipse-temurin:' + release + '-jdk'
    : maven
      ? 'maven:3.9-eclipse-temurin-' + release
      : 'gradle:8.14.3-jdk' + release;
  return {
    adapter: 'oci',
    view: web ? 'web' : 'console',
    port: 8080,
    image,
    onlineBuild: true,
    requirements,
    probe: ['java', '--version'],
    buildTool: [tool, '--version'],
    jvm: { maven, application, entry },
    run: [],
    build: maven
      ? [
          [
            tool,
            '-B',
            '-DskipTests',
            'package',
            'dependency:copy-dependencies',
            '-DincludeScope=runtime',
          ],
        ]
      : [[tool, '--no-daemon', application ? 'installDist' : 'assemble']],
  };
}
export async function jvmCommand(runner, t) {
  if (t.jvm.application && !t.jvm.maven) {
    const data = await runner.execute([
      'find',
      'build/install',
      '-type',
      'f',
      '-path',
      '*/bin/*',
      '!',
      '-name',
      '*.bat',
      '-print0',
    ]);
    const scripts = data.toString().split('\0').filter(Boolean);
    if (scripts.length === 1) return ['./' + scripts[0]];
  }
  const dir = t.jvm.maven ? 'target' : 'build/libs';
  const jars = (
    await runner.execute(['find', dir, '-maxdepth', '1', '-type', 'f', '-name', '*.jar', '-print0'])
  )
    .toString()
    .split('\0')
    .filter(Boolean);
  const apps = [];
  for (const jar of jars.slice(0, 40)) {
    const file = path.posix.join(runner.cwd, jar);
    const manifest = await runner.execute([
      'sh',
      '-c',
      'd=$(mktemp -d) && cd "$d" && jar xf "$1" META-INF/MANIFEST.MF && if test -f META-INF/MANIFEST.MF; then cat META-INF/MANIFEST.MF; fi',
      'tracecode',
      file,
    ]);
    if (/^Main-Class:\s*\S+/m.test(manifest.toString())) apps.push(file);
  }
  if (apps.length === 1) return ['java', '-jar', apps[0]];
  if (t.jvm.maven && t.jvm.entry)
    return ['java', '-cp', 'target/classes:target/dependency/*', t.jvm.entry];
  throw new Error(
    'The JVM build produced no unique runnable distribution. Select the main class or artifact in a project recipe.',
  );
}
