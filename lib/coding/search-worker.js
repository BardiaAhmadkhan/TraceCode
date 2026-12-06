import { parentPort } from 'node:worker_threads';
import { LiteralIndex } from './literal-search.js';

const engine = new LiteralIndex();
parentPort.on('message', ({ seq, op, args }) => {
  try {
    let value;
    if (op === 'open') engine.open(args.id, args.root, args.files, args.blobRoot, args.buffers);
    else if (op === 'protect') engine.protect(args.values);
    else if (op === 'drop') engine.drop(args.id);
    else if (op === 'scan') value = engine.scan(args);
    else throw Error('Unknown source search operation.');
    parentPort.postMessage({ seq, value });
  } catch (error) {
    parentPort.postMessage({ seq, error: error.message });
  }
});
