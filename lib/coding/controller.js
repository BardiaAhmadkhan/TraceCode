import { verifyAsset } from './files.js';
import { projectEvidence, selectionSites } from '../reasoning/project-context.js';
import { citedSource } from './source-witnesses.js';
import { ChatDesk } from './chat.js';
import { RenderedTemplates } from './template-index.js';
import { releaseInOrder } from '../studio/release.js';
import { launchChoice } from '../studio/project-library.js';
import { createRequire } from 'node:module';
import { resolveSourceChoice } from './source-choices.js';
import { existsSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { allocateLease } from '../studio/leases.js';
import { ChangeReview, checkRecording, resolvePick } from './review.js';
import { TerminalInput } from './terminal-input.js';
import { randomBytes } from 'node:crypto';
import { clientInfo, findClient, providers } from './providers.js';
import { ProjectBriefs, packetNavigator } from './task-briefs.js';
import { AnswerDesk, questionText } from './answers.js';
import { RequestHistory } from './request-history.js';
import { callCapabilities, normalizeSettings } from './call-settings.js';
import { formatHandoff, pasteHandoff, requestDelivery } from './packet-mcp.js';
import { ProjectVersions, versionDirectory } from './versions.js';
import { openSource, saveSource, sourceDiff } from './editor.js';
import { verifiedText } from './files.js';
const require = createRequire(import.meta.url);
const dim = (n, min, max, fallback) =>
  Number.isSafeInteger(n) ? Math.max(min, Math.min(n, max)) : fallback;
function ideasFor(p) {
  const run = p.run,
    target = p.needsChoice ? null : (run?.target ?? p.targets.find((t) => !t.blocked) ?? p.targets[0]),
    ideas = [];
  if (run?.interactions?.length) {
    const records = p.archive.store.sql.prepare(
      "SELECT record FROM spans WHERE trace=? AND parent IS NULL AND layer='ui' LIMIT 1",
    );
    const errors = p.archive.store.sql.prepare(
      "SELECT 1 FROM spans WHERE trace=? AND (json_extract(record,'$.status')='error' OR json_extract(record,'$.httpStatus')>=400) LIMIT 1",
    );
    for (const traceId of run.interactions.slice(0, 5)) {
      const row = records.get(traceId);
      if (!row) continue;
      const span = JSON.parse(row.record),
        name = span.feature || span.name;
      if (ideas.some((i) => i.label === name)) continue;
      const failed = !!errors.get(traceId);
      ideas.push({
        label: name,
        title: failed ? 'Investigate this recorded failure' : 'Explain this recorded interaction',
        detail: name + ' · recorded in this run',
        choice: failed ? 'diagnose' : 'explain',
        task: failed
          ? 'Find out why ' + name + ' failed and show me how to verify a fix.'
          : 'Walk me through ' + name + ' from the click to the code that ran.',
        selection: { kind: 'interaction', traceId },
      });
      if (ideas.length >= 2) break;
    }
  }
  const data = run?.schema;
  if (data?.tables?.length) {
    const counts = new Map();
    for (const e of data.edges ?? [])
      for (const id of [e.from, e.to]) counts.set(id, (counts.get(id) ?? 0) + 1);
    const table = data.tables.toSorted((a, b) => (counts.get(b.id) ?? 0) - (counts.get(a.id) ?? 0))[0];
    ideas.push({
      label: table.name,
      title: 'Understand ' + table.name,
      detail: table.columns.length + ' columns · live database catalog',
      task: 'Explain what ' + table.name + ' stores, its keys, and how it connects to other tables.',
      choice: 'explain',
      selection: { kind: 'relation', table: table.id },
    });
  }
  const dir = target?.dir || '',
    entry = [target?.entry, dir && target?.entry ? path.posix.join(dir, target.entry) : null].find(
      (f) => f && p.snapshot.files.has(f),
    );
  if (
    entry &&
    p.snapshot.files.get(entry).size <= 2 * 1024 * 1024 &&
    !p.snapshot.files.get(entry).sqlite
  ) {
    const isVisual = !!run?.preview && ['web', 'game'].includes(target.view);
    if (isVisual && ideas.length === 0)
      ideas.push({
        label: entry,
        title: 'How does this project start?',
        detail: target.kind + ' · ' + entry,
        task:
          'Explain how ' +
          p.snapshot.name +
          ' starts, what ' +
          entry +
          ' does, and what I should try first.',
        choice: 'explain',
        selection: { kind: 'source', file: entry, line: 1 },
      });
    ideas.push({
      label: entry,
      title: isVisual ? 'Review the interface' : 'Explore the entry file',
      detail: entry + ' · launch target',
      task: isVisual
        ? 'Review the interface in ' +
          entry +
          ' for readability and keyboard use. Show where a small change would make the most difference.'
        : 'Explain the purpose of ' + entry + ' and the important behavior it starts.',
      choice: isVisual ? 'visual' : 'explain',
      selection: { kind: 'source', file: entry, line: 1 },
    });
  }
  return ideas.slice(0, 3);
}
export class CodingDesk {
  constructor(studio, emit, stateDir) {
    this.history = new RequestHistory(stateDir);
    this.stateDir = stateDir;
    this.answers = new AnswerDesk();
    this.chat = new ChatDesk(this.history);
    this.studio = studio;
    this.emit = emit;
    this.active = null;
    this.packet = null;
    this.discovery = null;
  }
  async call(method, a = {}) {
    if (method === 'clients') {
      if (!this.discovery || a.refresh)
        this.discovery = Promise.all(Object.keys(providers).map((id) => clientInfo(id, !!a.refresh)));
      return { clients: await this.discovery };
    }
    if (method === 'status') {
      const s = this.active;
      return { session: s ? { id: s.id, provider: s.provider, mode: 'login' } : null };
    }
    if (method === 'login') return this.login(a);
    if (['input', 'resize', 'end'].includes(method)) {
      const s = this.active;
      if (!s || s.id !== a.session) throw new Error('This assistant session has ended.');
      if (method === 'end') {
        await this.end(s);
        return {};
      }
      if (method === 'input') {
        if (typeof a.data !== 'string' || a.data.length > 65536)
          throw new Error('Terminal input too large.');
        s.pty.write(s.input.encode(a.data));
      } else s.pty.resize(dim(a.cols, 20, 400, 100), dim(a.rows, 5, 160, 30));
      return {};
    }
    const p = this.studio.require(a.project);
    if (method === 'securityReport')
      return p.security?.report ?? { phase: 'unavailable', total: 0, items: [] };
    if (method === 'chatSource') return citedSource(this.chat.history.lookup(p, a.turn), p.snapshot, a);
    if (method === 'chatState') return this.chat.state(p, a.provider, a.known);
    if (method === 'chatDecision') return this.chat.decide(p, a.turn, a.action, a.value);
    if (method === 'chatStop') {
      await this.chat.stop(p, a.turn);
      return {};
    }
    if (method === 'chatSend') {
      if (this.closed || this.active || this.starting)
        throw Error('Finish signing in before sending this message.');
      const { file, settings } = await this.options(a.provider, a.settings, p.snapshot.origin);
      if (this.studio.require(p.id) !== p || this.closed) throw Error('The project changed.');
      const prepared = this.validateTask(a, p);
      return this.chat.start({
        p,
        provider: a.provider,
        exe: file,
        prepared,
        settings,
        choice: launchChoice(p.run),
        versionStore: () => this.versionStore(p),
        question: a.question === true,
        requestId: a.requestId,
      });
    }
    if (
      [
        'versions',
        'versionCheckpoint',
        'versionDiff',
        'versionCompare',
        'versionState',
        'versionStop',
        'versionLaunch',
        'versionRows',
        'versionInput',
        'versionReviewed',
        'versionRestorePlan',
        'versionRestoreApply',
      ].includes(method)
    ) {
      const store = this.versionStore(p);
      if (method === 'versions') {
        const list = await store.list(!!a.refresh, a.knownGeneration);
        if (list.unchanged) return list;
        const known = new Set(list.requests.map((r) => r.id));
        list.earlier = this.history
          .list(p)
          .filter((r) => r.delivery !== 'question' && !known.has(r.id))
          .map(({ id, task, provider, stamp }) => ({ id, task, provider, stamp }));
        return list;
      }
      if (method === 'versionRestorePlan' || method === 'versionRestoreApply') {
        if (this.chat.active?.p === p || (this.active?.project === p.id && !this.active?.result))
          throw Error('Finish or end the active assistant request before restoring this project.');
        return store.work(
          method === 'versionRestorePlan' ? 'restorePlan' : 'restoreApply',
          method === 'versionRestorePlan' ? { version: a.version } : { token: a.token },
        );
      }
      if (method === 'versionCheckpoint') return store.work('checkpoint', { id: a.id });
      if (method === 'versionReviewed') return store.work('reviewed', { id: a.id, version: a.version });
      if (method === 'versionDiff') {
        const result = await store.work('diff', {
          left: a.left,
          right: a.right,
          file: a.file,
          offset: a.offset,
          references: a.references,
          request: a.request,
          withEvidence: true,
        });
        if (result.changeBasis) {
          const basis = result.changeBasis;
          delete result.changeBasis;
          try {
            result.reasoning = basis.unavailable ? basis : await projectEvidence(p, basis);
          } catch {
            result.reasoning = { unavailable: true };
          }
        }
        if (this.closed || this.studio.require(p.id) !== p)
          throw Error('The project changed during review.');
        return result;
      }
      if (method === 'versionCompare') {
        const request = a.request ? await store.work('request', { id: a.request }) : null;
        return store.startPair(a.left, a.right, request?.targetChoice ?? launchChoice(p.run));
      }
      if (method === 'versionState') return store.comparisonState(a.pair);
      if (method === 'versionLaunch') return store.launch(a);
      if (method === 'versionRows') return store.rows(a);
      if (method === 'versionInput') return store.input(a);
      return store.stopPair(a.pair);
    }
    if (method === 'releasePicks') {
      if (this.briefs?.project === p) this.briefs.releasePicks(a.ids);
      return {};
    }
    if (method === 'resolveSourceChoice') return resolveSourceChoice(p, this.briefs?.latest?.packet, a);
    if (['pick', 'prepareTask', 'reference'].includes(method)) {
      this.projectBriefs(p);
      if (method === 'reference') return this.briefs.reference(a);
      if (method === 'prepareTask') {
        const briefs = this.briefs;
        const r = a.followupId && (await this.versionStore(p).work('request', { id: a.followupId }));
        let changeBasis;
        if (r && !a.drafting && !a.selection && r.base !== r.outcome) {
          changeBasis = await this.versionStore(p).work('reasonSites', {
            left: r.base,
            right: r.outcome,
            request: r.id,
          });
        }
        if (this.closed || this.studio.require(p.id) !== p || this.briefs !== briefs)
          throw Error('The project changed during preparation.');
        const packet = await briefs.prepare({
          ...a,
          previousReadOnly: this.chat.continuation(p, a.provider, a.task, r)?.readOnly,
          priorSites: changeBasis?.sites,
          previousRequest: r ? { id: r.id, task: r.task.slice(0, 1200), version: r.outcome } : null,
        });
        const recorded = packet.recordedAnchors;
        delete packet.recordedAnchors;
        if (a.drafting || !p.archive?.store || packet.brief.wordingChoice) return packet;
        const ownedSites = changeBasis?.sites?.filter(
          (s) => s.attribution === 'confirmed' && !(a.excluded ?? []).includes(s.file),
        );
        const basis =
          ownedSites && packet.brief.previousEdits
            ? {
                ...changeBasis,
                sites: ownedSites,
                otherSites: changeBasis.sites.length - ownedSites.length,
              }
            : !packet.brief.visual ||
                /\b(?:retest|impact|affect|depend|uses?|recorded|verify)\b/i.test(a.task)
              ? selectionSites(packet, p, recorded)
              : null;
        if (changeBasis?.unavailable) packet.brief.reasoning = { unavailable: true };
        if (basis?.sites.length) {
          try {
            packet.brief.reasoning = await projectEvidence(p, basis);
          } catch {
            packet.brief.reasoning = { unavailable: true };
          }
          if (
            this.closed ||
            this.studio.require(p.id) !== p ||
            this.briefs !== briefs ||
            briefs.latest?.packet !== packet
          )
            throw Error('The request changed during preparation.');
        }
        return packet;
      }
      if (!a.src?.file && Array.isArray(a.src?.trail) && p.run?.id === a.run) {
        p.templates ??= new RenderedTemplates(p.snapshot);
        const found = await p.templates.match(a.src.trail);
        if (this.studio.require(p.id) !== p || p.run?.id !== a.run)
          throw Error('The project changed. Choose the item again.');
        if (found?.ambiguous)
          throw Error(
            'Several templates contain this markup. Open the intended source: ' +
              found.files.join(', ') +
              '.',
          );
        if (found) {
          const raw = {
            ...a.src,
            file: found.file,
            line: found.line,
            column: found.column,
            hash: found.hash,
          };
          const selection = {
            kind: 'source',
            file: found.file,
            line: found.line,
            column: found.column,
            captureHash: found.hash,
            origin: 'template',
          };
          const picked = {
            label: typeof raw.label === 'string' ? raw.label.slice(0, 80) : raw.trail[0].tag,
            evidence: 'template',
            selection,
          };
          return { ...picked, ...this.briefs.pick(p, picked, raw) };
        }
      }
      const picked = resolvePick(p, a);
      return { ...picked, ...this.briefs.pick(p, picked, a.src) };
    }
    if (method === 'ask') {
      const settings = { ...a.settings, mode: 'default' };
      const options = await this.options(a.provider, settings, p.snapshot.origin);
      if (this.studio.require(p.id) !== p || this.closed)
        throw Error('The project changed before the question was sent.');
      const prepared = this.validateTask(a, p);
      return this.answers.start({
        p,
        prepared,
        provider: a.provider,
        exe: options.file,
        settings: options.settings,
        previous: a.previous,
        history: this.history,
      });
    }
    if (method === 'answerState') return this.answers.state(p, a.id, a.version);
    if (method === 'stopAnswer') {
      this.answers.state(p, a.id);
      await this.answers.stop(a.id);
      return this.answers.state(p, a.id);
    }
    if (method === 'referencePreview') {
      const image = this.briefs?.project === p && this.briefs.references.get(a.id);
      if (!image) throw Error('This image is no longer available. Attach it again.');
      return { data: image.data, ...image.meta };
    }
    if (method === 'requestIdeas') return ideasFor(p);
    if (method === 'requestHistory') return this.history.list(p);
    if (method === 'removeRequest') return this.history.remove(p, a.id);
    if (method === 'previewTask') {
      const prepared = this.validateTask(a, p);
      if (a.workflow === 'question') {
        let prior;
        if (a.previous) {
          prior = this.answers.state(p, a.previous);
          if (prior.phase !== 'complete') throw Error('Choose an available answer to follow up.');
        }
        const text = questionText(prepared.packet, prepared.task, prior);
        return { text, copy: text, escaped: 0, bytes: Buffer.byteLength(text) };
      }
      const copy = pasteHandoff(prepared.packet, prepared.task);
      const delivery =
        a.delivery ??
        requestDelivery(prepared.packet, prepared.task, !!a.session && a.session === this.active?.id);
      const text = delivery === 'paste' ? copy.text : formatHandoff(prepared.packet, prepared.task);
      return { text, copy: copy.text, escaped: copy.escaped, bytes: Buffer.byteLength(text) };
    }
    if (method === 'refreshCapture')
      return this.studio.open(p.snapshot.origin, { from: p.id, target: p.run?.target.id });
    if (method === 'checkResult') return checkRecording(p, this.check);
    if (method === 'dismissCheck') {
      this.check = null;
      return {};
    }
    if (['changes', 'change', 'beginCheck'].includes(method)) {
      if (!this.review || this.review.closed) this.review = new ChangeReview(p);
      const run = p.run,
        review = this.review;
      const answer = await review.call(method === 'beginCheck' ? 'prepare' : method, {
        ...a,
        interactions: run?.interactions ?? [],
      });
      if (this.studio.require(p.id) !== p || review !== this.review)
        throw new Error('The project changed during review.');
      if (method === 'change' && answer.media?.right) {
        const versions = this.versionStore(p),
          params = { file: answer.file, hash: answer.media.right.hash };
        let version = await versions.work('workingMedia', params);
        if (!version) {
          await versions.work('checkpoint');
          version = await versions.work('workingMedia', params);
        }
        if (this.studio.require(p.id) !== p || this.review !== review || !version)
          throw Error('This media changed after the scan. Scan the folder again.');
        answer.media.version = version;
      }
      if (method !== 'beginCheck') return answer;
      if (!run || run !== p.run || !['web', 'game'].includes(run.target.view))
        throw new Error('Open the original application preview first.');
      const state = await this.studio.open(p.snapshot.origin, {
        from: p.id,
        run: run.id,
        target: run.target.id,
        requiredTarget: true,
        expected: answer.expected,
      });
      const current = this.studio.require(state.project.id);
      this.check = {
        project: current.id,
        run: current.run.id,
        feature: answer.feature,
        before: answer.before,
        rootSpanId: answer.rootSpanId,
        target: answer.target,
      };
      return { state, check: checkRecording(current, this.check) };
    }
    if (method === 'select') return this.select(p, a);
    if (method === 'checkout') {
      const folder = p.snapshot.origin,
        state = versionDirectory(folder, this.stateDir);
      if (this.versions || (state && existsSync(path.join(state, 'versions.sqlite')))) {
        try {
          return { folder, pendingReview: await this.versionStore(p).work('resume') };
        } catch (e) {
          return { folder, versionNotice: 'Could not reopen the saved review. ' + e.message };
        }
      }
      return { folder };
    }
    if (['start', 'attach'].includes(method))
      throw Error('Send the request from the project conversation.');
    let editProject = p;
    if (['file', 'diff', 'save'].includes(method) && !p.snapshot.files.has(a.file)) {
      const listed = [this.briefs?.latest?.packet, this.packet].some(
        (packet) =>
          packet?.project === p.id &&
          packet.ledger.some((r) => r.file === a.file && r.hash === a.expectedHash),
      );
      if (method === 'file' && listed) verifiedText(p.snapshot.origin, a.file, a.expectedHash);
      else if (this.openWorkingFile?.project !== p.id || this.openWorkingFile.file !== a.file)
        throw Error('Choose this file from the current request.');
      editProject = { ...p, workingFile: a.file };
    }
    if (method === 'file') {
      const source = openSource(editProject, a.file);
      if (a.expectedHash && source.hash !== a.expectedHash)
        throw Error('This file changed again. Preview the request to see its current source.');
      this.openWorkingFile = editProject.workingFile ? { project: p.id, file: a.file } : null;
      return source;
    }
    if (method === 'save') {
      const result = await saveSource(editProject, a);
      p.changedVersion = randomBytes(8).toString('hex');
      return result;
    }
    if (method === 'diff') return sourceDiff(editProject, a.file, a.draft);
    throw new Error('Unknown desktop action.');
  }
  versionStore(p) {
    if (!this.versions)
      this.versions = new ProjectVersions(
        p,
        this.stateDir,
        this.studio.origin,
        this.studio.browserCacheDir,
      );
    if (this.versions.origin !== p.snapshot.origin) throw Error('The version workspace changed.');
    return this.versions;
  }
  projectBriefs(p) {
    if (!this.briefs || this.briefs.closed || this.briefs.project !== p) {
      this.briefs?.close();
      this.briefs = new ProjectBriefs(p);
    }
    return this.briefs;
  }
  async select(p, a) {
    this.packet = null;
    const briefs = this.projectBriefs(p),
      packet = await briefs.select(a);
    if (briefs !== this.briefs || this.studio.require(p.id) !== p)
      throw Error('The selection changed.');
    this.packet = packet;
    return packet;
  }
  validateTask(a, p) {
    const draft = this.briefs?.latest;
    const useDraft = !!draft && draft.packet.id === a.revision;
    const packet = useDraft ? draft.packet : this.packet;
    if (useDraft && a.task?.trim() !== draft.task)
      throw new Error('The request changed. Prepare the updated request.');
    if (packet?.id !== a.revision || packet?.project !== p.id)
      throw new Error('Review the current selection before starting the task.');
    if (typeof a.task !== 'string' || !a.task.trim() || a.task.length > 8000)
      throw new Error('Describe the task in 1–8,000 characters.');
    for (const [file, hash] of new Map(packet.ledger.map((r) => [r.file, r.hash])))
      verifiedText(p.snapshot.origin, file, hash);
    if (a.delivery !== undefined && !['mcp', 'paste'].includes(a.delivery))
      throw new Error('Unknown request delivery.');
    for (const asset of packet.fileAssets ?? []) verifyAsset(p.snapshot.origin, asset);
    const photo = packet.brief?.reference && this.briefs?.references.get(packet.brief.reference.id);
    if (packet.brief?.reference && !photo)
      throw new Error('Attach the reference image again before sending.');
    return {
      navigate: packetNavigator(packet),
      packet: p.security ? { ...packet, securityBrief: p.security.brief(packet, a.task) } : packet,
      task: a.task.trim(),
      image: photo?.data,
      selectedVisuals: (packet.fileAssets ?? [])
        .filter((a) => a.visualId)
        .map((a) => {
          const v = p.selectedVisuals?.get(a.visualId);
          if (
            !v ||
            v.file !== a.file ||
            v.hash !== a.hash ||
            p.snapshot.files.get(a.file)?.hash !== v.hash
          )
            throw Error('The preview for ' + a.file + ' has expired. Add the file again.');
          return { file: v.file, data: v.data };
        }),
    };
  }
  async options(id, input, exclude) {
    const file = findClient(id, exclude);
    if (!file) throw new Error('Install the official client, then refresh the assistant list.');
    const cap = await callCapabilities(id, file);
    return { file, settings: normalizeSettings(input, cap), manual: cap.manual };
  }
  // Standalone selection MCP consumers can still export a verified manifest.
  persist(session, args, project) {
    const { packet, task, image, selectedVisuals } = this.validateTask(args, project),
      revision = randomBytes(8).toString('hex');
    writeFileSync(
      path.join(session.dir, revision + '.json'),
      JSON.stringify({ root: project.snapshot.origin, packet, task, image, selectedVisuals }),
      { mode: 0o600, flag: 'wx' },
    );
    session.revisions.push(revision);
    session.revision = revision;
    if (session.revisions.length > 8) {
      const old = session.revisions.shift();
      for (const ext of ['.json', '.read', '.done', '.turn'])
        rmSync(path.join(session.dir, old + ext), { force: true });
    }
    return { packet, task };
  }
  async login(a) {
    if (this.closed || this.active || this.starting || this.chat.active)
      throw Error('Finish the current conversation or sign-in first.');
    const open = async () => {
      const exe = findClient(a.provider);
      if (!exe) throw Error('Install the official client and refresh Assistant settings.');
      const pty = require('node-pty'),
        lease = await allocateLease();
      try {
        if (this.closed) throw Error('The app is closing.');
        const s = {
          id: randomBytes(12).toString('hex'),
          mode: 'login',
          provider: a.provider,
          input: new TerminalInput(),
          lease,
        };
        s.pty = pty.spawn(exe, a.provider === 'codex' ? ['login'] : ['auth', 'login'], {
          cwd: lease.dir,
          env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' },
          name: 'xterm-256color',
          cols: dim(a.cols, 20, 400, 100),
          rows: dim(a.rows, 5, 160, 30),
        });
        this.active = s;
        s.done = new Promise((resolve) => {
          s.finish = resolve;
        });
        s.pty.onData((data) => {
          s.input.observe(data);
          for (let i = 0; i < data.length; i += 32768)
            this.emit({ event: 'output', session: s.id, data: data.slice(i, i + 32768) });
        });
        s.pty.onExit(({ exitCode }) => {
          if (this.active === s) this.active = null;
          this.emit({ event: 'exit', session: s.id, exitCode, endedByUser: !!s.ending });
          s.finalizing = lease.release().catch(() => {});
          s.finish();
        });
        return { id: s.id, provider: a.provider, mode: 'login' };
      } catch (e) {
        await lease.release().catch(() => {});
        throw e;
      }
    };
    this.starting = open();
    try {
      return await this.starting;
    } finally {
      this.starting = null;
    }
  }
  async end(s = this.active) {
    if (!s) return;
    if (!s.ending) {
      s.ending = true;
      try {
        s.pty.kill();
      } catch {}
    }
    let timer;
    try {
      await Promise.race([
        s.done,
        new Promise((resolve) => {
          timer = setTimeout(resolve, 5000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    if (s.finalizing) await s.finalizing;
    if (this.active === s) throw new Error('The official client is still closing.');
  }
  async disposeProject(p, next) {
    const review = this.review,
      briefs = this.briefs;
    if (next && next.snapshot.origin === p.snapshot.origin) {
      next.selectedVisuals = new Map(
        [...(p.selectedVisuals ?? [])].filter(
          ([, v]) => next.snapshot.files.get(v.file)?.hash === v.hash,
        ),
      );
      if (briefs) next.requestReferences = new Map(briefs.references);
    }
    p.sourceChoices?.clear();
    this.review = this.briefs = this.check = this.packet = null;
    await releaseInOrder(
      [
        () => this.chat.transition(p, next),
        () => this.answers.clear(),
        () => briefs?.close(),
        async () => {
          if (this.active?.project !== p.id) return;
          if (next && next.snapshot.origin === p.snapshot.origin) this.active.project = next.id;
          else await this.end();
        },
        async () => {
          if (this.versions && (!next || next.snapshot.origin !== p.snapshot.origin)) {
            const store = this.versions;
            this.versions = null;
            await store.close();
          } else await this.versions?.stopPair();
        },
        () => review?.close(),
      ],
      'Could not release every coding workspace resource.',
    );
  }
  async close() {
    this.closed = true;
    this.briefs?.project?.sourceChoices?.clear();
    await this.starting?.catch(() => {});
    await releaseInOrder(
      [
        () => this.chat.stop(),
        () => this.review?.close(),
        () => this.answers.clear(),
        () => this.briefs?.close(),
        () => this.end(),
        () => this.versions?.close(),
        () => this.history.close(),
      ],
      'Could not release every coding workspace resource.',
    );
    this.versions = null;
  }
}
