import { LinkedWork } from '../linked-work.js';
import { scheduleRecovery } from './leases.js';
import { WorkflowRecorder } from './workflow.js';
import { ingestPreviewEvents } from './preview-events.js';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { InputError } from '../otlp.js';
import { Studio, pickFolder } from './manager.js';
import { readBody } from './preview.js';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { serveMedia, sourceMedia } from './source-media.js';
import { MediaCopies } from './media-copies.js';
import { findCapturedPaths, browseCapturedPaths } from './file-search.js';
import { readStyleRules } from './stylesheets.js';
const examples = new Set(['parcel-counter', 'warehouse', 'native', 'orbit']);
const reviewRoutes = new Set([
  'pick',
  'releasePicks',
  'changes',
  'change',
  'previewTask',
  'prepareTask',
  'resolveSourceChoice',
  'chatSend',
  'chatState',
  'chatSource',
  'securityReport',
  'chatDecision',
  'chatStop',
  'reference',
  'requestHistory',
  'removeRequest',
  'requestIdeas',
  'referencePreview',
  'ask',
  'answerState',
  'stopAnswer',
  'beginCheck',
  'checkResult',
  'dismissCheck',
  'refreshCapture',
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
]);
export function studioRoutes(origin, options) {
  const studio = new Studio(origin, options);
  void scheduleRecovery();
  let choosing = false;
  return {
    studio,
    async handle(req, res, url) {
      const route = url.pathname.slice('/studio-api/'.length);
      if (!url.pathname.startsWith('/studio-api/')) return false;
      const headers = req.headers;
      if (headers['sec-fetch-site'] === 'cross-site' || (headers.origin && headers.origin !== origin))
        throw new InputError('Open Project Studio on its own local origin.', 403);
      const json = (data) => {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(data));
        return true;
      };
      const arg = (k) => url.searchParams.get(k);
      if (route === 'desktop-setup') {
        if (!options.desktop?.installation || headers['x-tracecode-desktop'] !== options.desktop.key)
          throw new InputError('Setup is available in the desktop app.', 403);
        if (req.method === 'GET') return json(await options.desktop.installation.view());
        if (
          req.method !== 'POST' ||
          headers.origin !== origin ||
          headers['x-tracecode-studio'] !== '1' ||
          headers['content-type']?.split(';')[0] !== 'application/json'
        )
          throw new InputError('Use the desktop setup window.', 403);
        let action;
        try {
          const value = JSON.parse((await readBody(req, 512)).toString());
          if (value && Object.keys(value).length === 1) action = value.action;
        } catch {}
        if (!['check', 'install', 'later'].includes(action))
          throw new InputError('Unknown setup action.', 400);
        return json(await options.desktop.installation.act(action));
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && route === 'media-copy') {
        const p = studio.require(arg('project'));
        if (!p.mediaCopies) throw new InputError('This prepared preview is unavailable.', 404);
        return p.mediaCopies.serve(arg('id'), arg('hash'), req, res);
      }
      if (
        (req.method === 'GET' || req.method === 'HEAD') &&
        (route === 'media' || route === 'version-media')
      ) {
        const p = studio.require(arg('project')),
          file = arg('file');
        if (route === 'version-media') {
          if (!options.desktop?.versionMedia || headers['x-tracecode-desktop'] !== options.desktop.key)
            throw new InputError('Open the saved media in the desktop workspace.', 403);
          return options.desktop.versionMedia(p, req, res, {
            file,
            version: Number(arg('version')),
            hash: arg('hash'),
          });
        }
        const media = sourceMedia(file, p.snapshot.files.get(file));
        if (!media || arg('hash') !== media.hash)
          throw new InputError('This captured media is unavailable.', 404);
        return serveMedia(req, res, media, (start, end) =>
          createReadStream(path.join(p.snapshot.root, file), { start, end }),
        );
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && route === 'chat-media') {
        if (!options.desktop?.chatMedia || headers['x-tracecode-desktop'] !== options.desktop.key)
          throw new InputError('Open this attachment in the desktop conversation.', 403);
        return options.desktop.chatMedia(
          studio.require(arg('project')),
          req,
          res,
          arg('id'),
          arg('download') === '1',
        );
      }
      if (req.method === 'GET') {
        if (
          route === 'version-display' &&
          options.desktop?.versionDisplay &&
          headers['x-tracecode-desktop'] === options.desktop.key
        ) {
          options.desktop.versionDisplay(Object.fromEntries(url.searchParams), res);
          return true;
        }
        if (route === 'recent-projects') return json({ projects: studio.library?.list() ?? [] });
        if (route === 'identity') return json({ product: 'TraceCode', protocol: 1 });
        if (route === 'state') {
          const encoded = JSON.stringify(studio.state()),
            tag = '"' + createHash('sha256').update(encoded).digest('base64url') + '"';
          res.setHeader('etag', tag);
          if (req.headers['if-none-match'] === tag) {
            res.writeHead(304);
            res.end();
            return true;
          }
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          res.end(encoded);
          return true;
        }
        const p = studio.require(arg('project')),
          run = p.run;
        if (route === 'pages' || route === 'page-session' || route === 'page-guide') {
          if (!run?.preview || run.id !== arg('run'))
            throw new InputError('Open the current running application.', 409);
          if (route === 'page-session') return json(run.preview.pageSession.urls);
          if (route === 'page-guide') return json(await run.readPageGuide());
          return json(await run.readPageCatalog());
        }
        if (route === 'files') {
          if (arg('file') !== null) {
            const file = arg('file'),
              meta = p.snapshot.files.get(file);
            return json({ file, hash: meta?.hash ?? null });
          }
          if (arg('finder') === '1')
            return json(findCapturedPaths(p.snapshot.files.keys(), arg('q') ?? ''));
          if (arg('dir') !== null)
            return json(
              browseCapturedPaths(p.snapshot.files, {
                directory: arg('dir'),
                query: arg('q') ?? '',
                offset: Number(arg('offset')),
                reveal: arg('reveal') ?? '',
                entry: arg('entry') ?? '',
              }),
            );
          const needle = (arg('q') ?? '').toLowerCase();
          const found = [...p.snapshot.files.keys()].filter((f) => f.toLowerCase().includes(needle));
          return json({ files: found.slice(0, 150), total: found.length });
        }
        if (route === 'source')
          return json(
            await studio.source(
              p.id,
              arg('file'),
              Number(arg('line') ?? 1),
              ['reader', 'text'].includes(arg('view')),
              arg('view') === 'reader',
              arg('column') === null ? undefined : Number(arg('column')),
              arg('find') === null
                ? undefined
                : {
                    term: arg('find'),
                    from: Number(arg('from') ?? 1),
                    direction: Number(arg('direction') ?? 1),
                  },
            ),
          );
        if (route === 'trace') return json(studio.trace(p.id, arg('trace')));
        if (route === 'evidence') {
          const context = arg('context');
          return json(studio.evidence(p.id, arg('trace'), arg('span'), context === 'surrounding'));
        }
        if (route === 'styles' && arg('file') !== null) {
          const file = arg('file');
          if (!/\.css$/i.test(file) || !p.snapshot.files.has(file))
            throw Error('Choose a captured CSS file.');
          return json(await readStyleRules(p.snapshot, [file]));
        }
        if (route === 'styles' && run?.styles) return json(run.styles);
        if (route === 'schema' && run?.schema) return json(run.schema);
        if (route === 'layout' && run?.schema)
          return json(await run.layout(arg('table'), arg('direction') ?? 'RIGHT'));
        if (route === 'rows' && run?.schema) {
          const args = { table: arg('table'), offset: Number(arg('offset') ?? 0) };
          return json(await run.rows(args));
        }
        if (route === 'frame' && run?.target.view === 'native-game' && run.status === 'running') {
          const data = await run.runner.frame();
          res.writeHead(200, { 'content-type': 'image/jpeg' });
          res.end(data);
          return true;
        }
        if (
          route === 'display' &&
          run?.target.view === 'native-game' &&
          run.status === 'running' &&
          run.id === arg('run')
        ) {
          run.runner.display.subscribe(res);
          return true;
        }
        throw new InputError('Project resource unavailable.', 404);
      }
      if (
        req.method !== 'POST' ||
        headers['x-tracecode-studio'] !== '1' ||
        headers.origin !== origin ||
        !headers['content-type']?.startsWith('application/json')
      )
        throw new InputError('Use a same-origin Project Studio action.', 403);
      const review = route.startsWith('review/') ? route.slice(7) : null;
      if (
        review !== null &&
        (!options.desktop?.review ||
          headers['x-tracecode-desktop'] !== options.desktop.key ||
          !reviewRoutes.has(review))
      )
        throw new InputError('This action requires the desktop workspace.', 403);
      let body;
      try {
        body = JSON.parse(
          await readBody(
            req,
            route === 'preview-events'
              ? 256 * 1024
              : route === 'review/reference'
                ? 1500000
                : review === 'prepareTask'
                  ? 19 * 1024 * 1024
                  : ['previewTask', 'ask', 'chatSend'].includes(review)
                    ? 65536
                    : 8192,
          ),
        );
      } catch (error) {
        if (error.status === 413)
          throw new InputError(
            review === 'prepareTask'
              ? 'The selected evidence exceeds the desktop request size. Split these selections across two requests.'
              : 'The project action exceeds its size limit.',
            413,
          );
        throw new InputError('Invalid project action.');
      }
      if (!body || typeof body !== 'object' || Array.isArray(body))
        throw new InputError('Invalid project action.');
      if (route === 'reopen') {
        const entry = typeof body.id === 'string' && studio.library?.get(body.id);
        if (!entry) throw new InputError('This project is no longer in Recent projects.', 404);
        return json(await studio.open(entry.folder));
      }
      if (route === 'forget-project') {
        studio.library?.forget(body.id);
        return json({ projects: studio.library?.list() ?? [] });
      }
      if (route === 'preview-events') {
        const run = studio.require(body.project).run;
        if (!run?.preview || run.id !== body.run || run.status !== 'running')
          throw new InputError('The running preview changed.', 409);
        const receipt = ingestPreviewEvents(run, body.spans);
        return json({ saved: !receipt.partialSuccess });
      }
      if (route === 'workflow') {
        const p = studio.require(body.project),
          run = p.run;
        if (body.action === 'review') {
          const saved = p.workflowArchive.get(body.id);
          if (!saved) throw new InputError('This recording is no longer in the project archive.', 404);
          return json(
            WorkflowRecorder.review(
              saved,
              (id) => studio.trace(p.id, id),
              p.snapshot.files,
              () => new LinkedWork(p.archive.store),
            ),
          );
        }
        if (body.action === 'forget') {
          if (typeof body.id !== 'string') throw new InputError('Choose a recording.');
          p.workflowArchive.forget(body.id);
          return json({ removed: true });
        }
        if (!run?.preview || run.id !== body.run || run.status !== 'running')
          throw new InputError('Open the current running preview to record a workflow.', 409);
        if (body.action === 'start') return json(run.workflow.begin(body.id));
        if (['finish', 'cancel'].includes(body.action))
          return json(
            run.workflow.end(
              body.id,
              body.action === 'cancel',
              (id) => studio.trace(body.project, id),
              body.incomplete === true,
            ),
          );
        throw new InputError('Unknown workflow recording action.');
      }
      if (route === 'media-copy') {
        const p = studio.require(body.project);
        let meta, input;
        if (body.version !== undefined) {
          if (!options.desktop?.storedMedia || headers['x-tracecode-desktop'] !== options.desktop.key)
            throw new InputError('Open the saved file in the desktop workspace.', 403);
          ({ meta, input } = await options.desktop.storedMedia(p, body));
        } else {
          meta = sourceMedia(body.file, p.snapshot.files.get(body.file));
          if (meta) input = { path: path.join(p.snapshot.root, body.file) };
        }
        if (!meta || meta.hash !== body.hash)
          throw new InputError('The chosen media has changed. Open it again.', 409);
        if (studio.require(p.id) !== p) throw new InputError('The project changed.', 409);
        p.mediaCopies ??= new MediaCopies(p.snapshot.parent);
        return json(await p.mediaCopies.prepare(meta, input));
      }
      if (review !== null) {
        try {
          return json(await options.desktop.review(review, body));
        } catch (error) {
          throw new InputError(error.message, error.status ?? 409);
        }
      }
      if (route === 'choose') {
        if (choosing) throw new InputError('A folder picker is already open.', 409);
        choosing = true;
        try {
          const folder = await pickFolder(
            studio.current?.snapshot.origin,
            options.desktop ? process.ppid : undefined,
          );
          return json(folder ? await studio.open(folder) : { cancelled: true });
        } finally {
          choosing = false;
        }
      }
      if (route === 'open') return json(await studio.open(body.path));
      if (route === 'example' && examples.has(body.name))
        return json(
          await studio.open(
            options?.desktop?.example
              ? await options.desktop.example(body.name)
              : fileURLToPath(new URL('../../examples/studio/' + body.name, import.meta.url)),
          ),
        );
      if (route === 'launch')
        return json(await studio.launch(body.project, body.target, body.executable, body.dialect));
      if (route === 'retry-services') return json(await studio.retryServices(body.project, body.run));
      if (route === 'stop') return json(await studio.stop(body.project));
      if (route === 'close') return json(await studio.closeProject(body.project));
      if (route === 'setup') return json(studio.setup(body.project, body.target));
      if (route === 'input') {
        const p = studio.require(body.project),
          run = p.run;
        if (run?.status !== 'running') throw new InputError('Application is not running.');
        if (run.target.view === 'native-game') await run.runner.control(body);
        else if (
          run.target.view === 'console' &&
          run.runner.app &&
          typeof body.text === 'string' &&
          body.text.length <= 2048
        )
          run.runner.app.stdin.write(body.text + '\n');
        else throw new InputError('Unsupported application input.');
        return json({ accepted: true });
      }
      throw new InputError('Unknown project action.', 404);
    },
  };
}
