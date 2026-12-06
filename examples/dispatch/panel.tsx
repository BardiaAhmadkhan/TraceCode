import { h, render } from './preact.js';
import { createBrowserTracer, enableInspection } from './browser.js';

const tracer = createBrowserTracer({
  service: 'dispatch-web',
  version: '1.0.0',
  endpoint: '/v1/traces',
});
const model = {
  mode: 'normal',
  busy: false,
  inspecting: false,
  inspected: '',
  result: '',
  traceId: '',
};
let disableInspection;

function inspectNext() {
  if (model.inspecting) {
    stopInspection();
    draw();
    return;
  }
  model.inspecting = true;
  draw();
  document.addEventListener('keydown', cancelOnEscape);
  disableInspection = enableInspection((info) => {
    stopInspection();
    model.inspected = info?.source
      ? info.source.file + ':' + info.source.line + ' · ' + (info.source.symbol ?? 'unnamed')
      : 'This element has no source annotation.';
    draw();
  });
}

function stopInspection() {
  disableInspection?.();
  disableInspection = undefined;
  model.inspecting = false;
  document.removeEventListener('keydown', cancelOnEscape);
}
function cancelOnEscape(event) {
  if (event.key === 'Escape') {
    stopInspection();
    draw();
    document.querySelector('[data-tracecode-widget]')?.focus();
  }
}

async function calculate(event) {
  if (model.busy) return;
  model.busy = true;
  model.result = '';
  model.traceId = '';
  try {
    await tracer.interaction(event, { name: 'Calculate shipping' }, async (ctx) => {
      model.traceId = ctx.traceId;
      draw();
      const response = await ctx.fetch(
        '/demo/api/quote?mode=' + model.mode,
        { method: 'POST' },
        { name: 'POST /quote' },
      );
      if (!response.ok) ctx.fail();
      model.result = (await response.json()).message;
    });
  } catch {
    model.result = 'The quote request could not complete.';
  } finally {
    await tracer.flush();
    model.busy = false;
    draw();
  }
}

function ShippingQuote() {
  return (
    <section class="sample-card">
      <div class="sample-form">
        <div class="sample-mark">Dispatch / Instrumented sample</div>
        <h1>Shipping quote</h1>
        <p>
          Calculate a parcel rate through the dispatch API, its SQLite tariff table, and a local carrier
          service.
        </p>
        <label class="field">
          Carrier response
          <select
            value={model.mode}
            disabled={model.busy}
            onChange={(e) => {
              model.mode = e.currentTarget.value;
              draw();
            }}
          >
            <option value="normal">Available</option>
            <option value="unavailable">Service unavailable</option>
          </select>
        </label>
        <div class="sample-actions">
          <button
            class="primary"
            data-tracecode-feature="shipping.quote"
            onClick={calculate}
            disabled={model.busy}
          >
            <span>{model.busy ? 'Calculating…' : 'Calculate shipping'}</span>
          </button>
          <button
            class="quiet"
            data-tracecode-widget=""
            onClick={inspectNext}
            aria-pressed={model.inspecting}
          >
            {model.inspecting ? 'Cancel inspection' : 'Inspect element'}
          </button>
        </div>
        <div role="status" class="sample-status">
          {model.inspecting ? 'Select an element to inspect its source.' : model.inspected}
        </div>
        {model.result && (
          <div class="sample-result">
            <strong>{model.result}</strong>
            <a href={'/#trace=' + model.traceId}>Inspect this execution →</a>
          </div>
        )}
      </div>
      <aside class="sample-topology" aria-label="Sample services">
        <h2>Sample services</h2>
        <ol class="route-stops">
          <li>
            <code>dispatch-web</code>
            <span>Browser interaction</span>
          </li>
          <li>
            <code>dispatch-api</code>
            <span>Quote route and SQLite tariffs</span>
          </li>
          <li>
            <code>carrier</code>
            <span>Delivery availability</span>
          </li>
        </ol>
      </aside>
    </section>
  );
}
function draw() {
  render(<ShippingQuote />, document.querySelector('#sample'));
}
draw();
