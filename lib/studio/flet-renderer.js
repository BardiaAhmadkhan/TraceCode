import { createHash } from 'node:crypto';

// Flet 0.28.3's createControl StoreConnector builder receives the control ID and
// its actual BuildContext. Read geometry through that exact Flutter build's
// Element.renderObject, RenderBox.getTransformTo and RenderView hit-test path.
// The adapter never dispatches a gesture. Unknown builds retain the catalog.
const rendererDigest = '12e000f4a56fa98ced13a2c7f00e83243c5edef951931533d8acd909d1853d92';
const builder = 's=a1.a\nr=s.bg("key","")';
const hook = [
  's=a1.a',
  '{const layout=globalThis[Symbol.for("tracecode.flet.layout")];if(layout){',
  'if(!layout.adapter)layout.connect({',
  'box:e=>e.w===B.jZ?e.gaj():null, depth:e=>e.d, parent:b=>b.d,',
  'size:b=>b.id, matrix:b=>b.ca(0,null).a, root:b=>b.y?.e, viewport:r=>r.fx,',
  'hit:(r,x,y)=>{const result=A.Ym();r.D$?.fg(A.cc7(result),new A.h(x,y));return result.a.map(entry=>entry.a);}',
  '});layout.mount(c.e,a0);}}',
  'r=s.bg("key","")',
].join('\n');
export function instrumentFletRenderer(bytes) {
  if (createHash('sha256').update(bytes).digest('hex') !== rendererDigest) return bytes;
  const script = bytes.toString('utf8'),
    at = script.indexOf(builder);
  if (at < 0 || script.indexOf(builder, at + builder.length) !== -1) return bytes;
  return Buffer.from(script.slice(0, at) + hook + script.slice(at + builder.length));
}
