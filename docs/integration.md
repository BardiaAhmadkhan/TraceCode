# Instrument an application

Start the collector in the application's checkout. Set `--root` to the directory relative to which source paths are emitted. Set `--allow-origin` once for each browser origin that writes telemetry. The browser address bar determines the origin, including its port. The workbench listens on loopback.

## SDK entry points

| Import                        | Runtime exports                                                               | Use                                                                                       |
| ----------------------------- | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `tracecode-workbench/browser` | `createBrowserTracer`, `inspectElement`, `enableInspection`, `mountInspector` | Record a browser event or inspect an annotated DOM element.                               |
| `tracecode-workbench/node`    | `createNodeTracer`                                                            | Accept a trace parent, record nested work and propagate to an allowed downstream service. |
| `tracecode-workbench/vite`    | `tracecode`                                                                   | Add development-time JSX source metadata through a Vite plugin.                           |
| `tracecode-workbench/jsx`     | `tracecodeJsx`, `annotations`, `functionName`, `intrinsic`, `sourceFileName`  | Add the same metadata in a TypeScript transformer pipeline.                               |

Both tracers require `service` and `endpoint`. Optional settings include `version`, `propagateTo` and `onExportError`. Node also accepts the source `root`. Supply `name` for each operation. A span can carry `kind`, `layer`, `feature`, `source`, `attributes` and explicit `links`. The callback receives `traceId`, `spanId`, `flags` and `fail()`. The browser additionally exposes `ctx.span` and `ctx.fetch`. Node exposes `tracer.span`, `incoming`, `fetch`, `traceparent()` and `flush()`. TypeScript declarations ship with all four entry points. The declared JSX transformer is `tracecodeJsx`. Its JavaScript module also exposes the helpers shared with Vite. The `sourceFileName` helper resolves a project-relative path, `intrinsic` recognizes an intrinsic JSX node, `functionName` returns a recognized name for a function-like node, and `annotations` supplies missing attribute name/value pairs.

## Vite and JSX

Put TraceCode ahead of JSX-lowering plugins. The adapter adds file, line, column, component and digest attributes to intrinsic JSX elements and emits a composable source map. Existing JSX attributes take precedence. The development server enables it by default. Set `includeBuild: true` for a deliberately instrumented build. This publishes repository-relative source metadata into that build's DOM.

```js
// vite.config.js
import { defineConfig } from 'vite';
import { tracecode } from 'tracecode-workbench/vite';

export default defineConfig({
  plugins: [tracecode()],
});
```

Enable the inspector once in your development entry point. The button lets a developer examine an element without activating it, then jump to observed executions of its named feature. Escape cancels selection. The returned function removes the widget and its listeners. A `nonce` option supports a document that requires a style nonce.

```js
import { mountInspector } from 'tracecode-workbench/browser';

if (import.meta.env.DEV) {
  const removeInspector = mountInspector({ workbench: 'http://127.0.0.1:4319' });
  import.meta.hot?.dispose(removeInspector);
}
```

For a TypeScript compiler pipeline, install `tracecodeJsx({ root })` from `tracecode-workbench/jsx` in `transformers.before`. The Dispatch example uses this path. Other renderers can put `data-tracecode-feature`, `data-tracecode-file`, `data-tracecode-line`, `data-tracecode-column`, and `data-tracecode-symbol` on authored DOM elements. `inspectElement(element)` and `enableInspection(callback)` also work independently of the widget.

## Connect a browser action

Give user-visible behavior a stable feature ID. Wrap the real handler and use the context's fetch method for requests belonging to this action. React supplies its native event through `event.nativeEvent`. Reading the event during the callback preserves the actual clicked element.

```jsx
import { createBrowserTracer } from 'tracecode-workbench/browser';

const tracer = createBrowserTracer({
  service: 'checkout-web',
  version: '1.0.0',
  endpoint: 'http://127.0.0.1:4319/v1/traces',
});

export function SaveOrder({ onSaved, onError }) {
  return (
    <button
      data-tracecode-feature="order.save"
      onClick={async (event) => {
        try {
          await tracer.interaction(event.nativeEvent, { name: 'Save order' }, async (ctx) => {
            const response = await ctx.fetch(
              '/api/orders',
              { method: 'POST' },
              { name: 'POST /api/orders' },
            );
            if (!response.ok) throw new Error('Order could not be saved');
            onSaved(await response.json());
          });
        } catch (error) {
          onError(error);
        }
      }}
    >
      Save order
    </button>
  );
}
```

The browser injects W3C `traceparent` on same-origin requests. For an API on another origin add its origin to `propagateTo` and allow the `traceparent` header in that API's CORS configuration. The collector's `--allow-origin` governs a separate request, the telemetry export. Each interaction owns an explicit context so overlapping clicks can finish in either order. Call `ctx.fail()` for handled application failures. A child HTTP error records its own status. Export uses a bounded queue. `await tracer.flush()` returns cumulative sent and dropped counts and can be used when closing or testing the app. [W3C Trace Context](https://www.w3.org/TR/trace-context/)

## Connect the server and database

Create one tracer per service. `incoming` parses the upstream header. `span` preserves the current parent across asynchronous work. The route below accepts an existing Node HTTP request and an application-owned orders repository.

```js
import { createNodeTracer } from 'tracecode-workbench/node';

const tracer = createNodeTracer({
  service: 'orders-api',
  endpoint: 'http://127.0.0.1:4319/v1/traces',
  root: process.cwd(),
  version: '1.0.0',
});

export function saveOrder(req, orders) {
  return tracer.incoming(req.headers.traceparent, { name: 'POST /api/orders' }, () =>
    tracer.span(
      {
        name: 'Insert order',
        kind: 'client',
        layer: 'database',
        attributes: { 'db.system.name': 'postgresql', 'db.operation.name': 'INSERT' },
      },
      () => orders.insert(),
    ),
  );
}
```

The adapter captures an application call site inside its configured root. You can supply a `source` object containing `file`, one-based `line` and `column`, `symbol`, and optionally `sha256`. Set `generated: true` for a bundled position with a local sidecar source map. Use the same root in the tracer, JSX adapter and workbench. Node outbound requests can use `tracer.fetch`. Add trusted downstream origins to its `propagateTo` array to carry the trace header. An instrumented downstream server will then contribute its own observations.

## Export behavior

Both adapters use the exporter in `sdk/wire.js`. It queues sampled spans, holds up to 1,024 waiting spans and drains batches of up to 64. The normal flush timer is 10 ms. A transmission has a four-second timeout. Transport failures and HTTP 429, 502, 503 or 504 can trigger one retry. An OTLP partial-success acknowledgement counts rejected spans as dropped. `flush()` waits for the outstanding drain and returns cumulative `sent` and `dropped` span counts. Errors can be reported to `onExportError`. The callbacks preserve the application’s result or rethrow its original exception.

Use the same canonical source root in the Node tracer and receiver. The source digest identifies the bytes required for excerpts. The trace and span IDs identify a location in the archive even when the current checkout can no longer supply matching source. [Receiver limits and response handling](http-api.md#receipts-rejection-and-retry)

## Existing OpenTelemetry pipelines

Both adapters accept a `links` array of objects containing `traceId` and `spanId` on the span specification. Capture those two fields from each originating context when enqueuing work and attach them to the operation processing the batch. The adapters' fetch methods record the returned HTTP code. Their span wrappers record identifier-shaped names for thrown JavaScript errors and preserve the original exception. The batch example demonstrates this with two independently queued requests. [Batch example and query walkthrough](trace-discovery.md)

TraceCode accepts trace exports at `POST /v1/traces` using `application/x-protobuf` or `application/json`, with identity or gzip encoding. Set `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf` and `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:4319/v1/traces` for an SDK that reads these environment variables. JSON exporters can select `http/json`. Success, partial acceptance and protocol errors use the request encoding. Both the transmitted and decompressed body are limited to 2 MiB and each export to 4,096 spans. Binary projection also limits the fields it visits to 160,000 per export. [OpenTelemetry trace export](https://opentelemetry.io/docs/specs/otlp/) · [Exporter configuration](https://opentelemetry.io/docs/specs/otel/protocol/exporter/)

A local OpenTelemetry Collector can forward an existing gRPC pipeline to TraceCode through an HTTP exporter. This example uses JSON. The component name below follows current upstream configuration. [Collector HTTP exporter](https://github.com/open-telemetry/opentelemetry-collector/tree/main/exporter/otlphttpexporter)

```yaml
exporters:
  otlp_http/tracecode:
    endpoint: http://127.0.0.1:4319
    encoding: json
service:
  pipelines:
    traces:
      receivers: [otlp]
      exporters: [otlp_http/tracecode]
```

Preserve any existing receivers, processors and export destinations when incorporating that fragment. Resource attributes `service.name` and `service.version` identify the emitter. Span attributes `code.file.path`, `code.line.number`, `code.column.number` and `code.function.name` carry source evidence. Set `tracecode.feature` on the feature boundary. Database and HTTP spans can be imported from other languages without a TraceCode-specific SDK. [OpenTelemetry code attributes](https://opentelemetry.io/docs/specs/semconv/registry/attributes/code/)
