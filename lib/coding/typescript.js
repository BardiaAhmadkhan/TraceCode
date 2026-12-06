import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let compiler;

// The retrieval worker also serves projects with no JavaScript. Load the
// locked compiler at the first operation that actually inspects JS or TS.
export function typeScript() {
  return (compiler ??= require('typescript'));
}
