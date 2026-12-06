import { createBrowserTracer, inspectElement } from 'tracecode-workbench/browser';
import { createNodeTracer } from 'tracecode-workbench/node';
import { tracecodeJsx } from 'tracecode-workbench/jsx';

const options = { service: 'example', endpoint: 'http://127.0.0.1:4319/v1/traces' };
const node = createNodeTracer(options);
const result: Promise<string> = node.span({ name: 'save', layer: 'database' }, (ctx) => ctx.traceId);
const browser = createBrowserTracer(options);
document.addEventListener('click', (event) => {
  const source = inspectElement(document.body)?.source;
  void browser.interaction(event, { name: 'save', source }, (ctx) => ctx.fetch('/api/save'));
});
void result;
void node.span(
  {
    name: 'batch',
    kind: 'consumer',
    links: [{ traceId: '0'.repeat(31) + '1', spanId: '0'.repeat(15) + '1' }],
  },
  () => 42,
);
void tracecodeJsx({ root: '.' });
