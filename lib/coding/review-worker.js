import { expectedAction } from './review-action.js';
import { parentPort, workerData } from 'node:worker_threads';
import { Store } from '../store.js';
import { changeImpact } from '../impact.js';
import { scanChanges, reviewPage, findChange, compareChange } from './review-files.js';

const { snapshot, archive } = workerData;
let scan, reader;
parentPort.on('message', ({ id, method, args }) => {
  try {
    let value;
    if (method === 'changes') {
      if (!args.id) scan = scanChanges(snapshot);
      value = reviewPage(scan, args);
    } else {
      const c = findChange(scan, args.id, args.file),
        detail = compareChange(snapshot, c);
      let features = [],
        unattributed = 0;
      if (c.before && archive) {
        reader ??= new Store({ db: archive, root: snapshot.origin, readOnly: true });
        const impact = changeImpact(
          reader,
          c.from ?? c.file,
          c.before.hash,
          detail.edits,
          args.interactions,
        );
        features = impact.features.sort(
          (a, b) =>
            Number(!!b.editedLineSpans) - Number(!!a.editedLineSpans) ||
            b.traces - a.traces ||
            a.feature.localeCompare(b.feature),
        );
        unattributed = impact.unattributedSpans;
      }
      if (method === 'prepare') {
        const feature = features.find(
          (f) =>
            f.feature === args.feature &&
            f.checkTraceId === args.trace &&
            (!args.rootSpanId || args.rootSpanId === f.checkRootSpanId),
        );
        if (!feature)
          throw new Error(
            'Record this feature in the current running preview before checking it again.',
          );
        const expected = [
          { file: c.file, hash: c.after?.hash ?? null, executable: c.after?.executable },
        ];
        if (c.from) expected.push({ file: c.from, hash: null });
        const target = expectedAction(reader, feature, snapshot);
        if (target?.file && !expected.some((e) => e.file === target.file))
          expected.push({ file: target.file, hash: target.hash });
        value = {
          expected,
          feature: feature.feature,
          before: feature.checkTraceId,
          rootSpanId: feature.checkRootSpanId,
          target,
        };
      } else if (method === 'change') {
        const offset = args.featureOffset ?? 0;
        if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid recording page.');
        const { edits, ...display } = detail;
        value = {
          ...display,
          features: features.slice(offset, offset + 25),
          featureCount: features.length,
          featureOffset: offset,
          unattributed,
        };
      } else throw new Error('Unknown review action.');
    }
    parentPort.postMessage({ id, value });
  } catch (e) {
    parentPort.postMessage({ id, error: e.message });
  }
});
parentPort.once('close', () => reader?.close());
