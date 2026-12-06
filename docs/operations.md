# Data model and operation

An archive belongs to one canonical checkout. By default `serve` writes `.tracecode/traces.sqlite` under the current directory. The sample uses `.tracecode/demo.sqlite`. Choose `--db PATH` for a dedicated local state directory, including when the checkout is cloud-synced. A database with another application identity or source root is rejected. Stop the workbench before copying its database files.

## Ingestion and retention

The collector accepts up to 2 MiB of compressed input and 2 MiB after decompression, with up to 4,096 spans per request. The default archive retains 1,000 traces and up to 2,048 spans per trace. Configure trace retention with `--max-traces`. Retention removes whole, least-recently-touched traces. Identical retained span identities are idempotent. A replay after eviction can create an incomplete trace again.

Batches commit in one SQLite transaction. Invalid spans, conflicting reuse of an identity, and per-trace capacity rejections are counted in the OTLP partial-success response. Malformed envelopes receive an HTTP error. A successful export can precede other services' exports. The archive list refreshes periodically while visible. A comparison reflects the currently retained evidence and can change when delayed spans arrive.

Nanosecond times are stored as padded decimal strings. The UTC epoch is shared across emitters, but their clocks may differ. Parent IDs determine the tree. The displayed elapsed time and timeline bars use reported timestamps. Suppressed spans, sampling and unsynchronized clocks limit conclusions about time and completeness.

## Source verification

| State                                                          | What the source evidence establishes                                                                             |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `runtime-hash`                                                 | The supplied digest of the instrumented source matches the checkout file.                                        |
| `map-content`                                                  | The local source map's embedded original content matches the checkout file. The map itself is operator-supplied. |
| `workspace-at-ingest`                                          | The reported or mapped coordinates existed in the local file when the span was ingested.                         |
| `file-only`                                                    | A readable file was reported without a line.                                                                     |
| `hash-mismatch`, `invalid-position`, `unmapped`, `unavailable` | The workbench reports the reference and the specific reason it cannot show a verified excerpt.                   |
| `changed-since-capture`                                        | The current file differs from the digest recorded during ingestion.                                              |

Source locations are one-based. For generated positions, set `tracecode.source.generated=true` and provide the emitted file, line and column. Put its version-3 source map at `generated-file.js.map`. Local relative sources in regular and indexed maps are supported by the mapping library. Only code files inside the configured root are eligible for excerpts. Local matching is sensitive to the exact checkout. Keep the matching build and maps available during capture.

JS/TS syntax can identify the enclosing named function. Other supported text source files use runtime symbol names when supplied. Impact aggregates exact file and optional symbol labels. Different functions that export the same unqualified label from a single file may share an impact result. Use trace and span IDs and their coordinates to disambiguate them. The tool does not perform a whole-program dependency proof.

## Historical analysis

The workbench can investigate a single observed execution against a bounded reference set. Findings link to current or historical evidence. The collector upgrades schema-1 archives to schema 2 before opening its read-only analysis worker. Stop other writers before upgrading the archive. Keep a closed, pre-upgrade copy if you need to reopen it with an older binary. [Selection, timing, cache behavior and limits](investigations.md) · [Search, links and migration](trace-discovery.md)

## Comparison rules

A path is keyed by the sequence of service, layer and operation name from the observed root. Compare counts and recorded errors for each path. Moving an operation under another parent yields an added and removed path. Differing timestamps, IDs, service versions alone, or sibling scheduling order do not change the structural result. Missing parents and cycles are listed. Only rooted paths enter the comparison. A recorded terminal error identifies a place to investigate and can still be downstream of unobserved work.

## Local data boundaries

The archive keeps identifiers, service and operation labels, parentage, explicit span link endpoints, timing, status, source references and a narrow set of database fields. It also accepts an HTTP response code, an identifier-shaped error type, and up to four exception type names. Raw SQL, event messages, stacks, link attributes, bodies and headers are discarded. Exporters control names and type values, so use static labels suitable to retain. Source excerpts are read on demand and can contain application code. Processes and agents allowed to read the local workbench can retrieve them.

The workbench binds to IPv4 loopback and validates its request host. Trusted browser origins can write traces after explicit configuration. The query API is same-origin for browsers. This release targets a trusted single-user development machine. The instrumented sample's carrier service and disposable SQLite tariffs run locally.

## Troubleshooting

| Symptom                               | Inspect                                                                                                                                      |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Empty archive                         | Check `/health`, the signal-specific `/v1/traces` endpoint, HTTP protobuf or JSON encoding, browser origin, and exporter drop statistics.    |
| Two traces for one click              | Inspect the actual `traceparent` crossing the route and downstream allowlist. Wrap asynchronous browser work in its own interaction context. |
| Generic span without source           | Supply code attributes, annotate the control, or install a matching map and mark the position generated.                                     |
| Empty impact result                   | Verify the exact file and symbol and whether a named ancestor feature was retained.                                                          |
| MCP tool reports a connection failure | Start `serve` or `demo` and match the URL, port and local machine in the MCP subprocess arguments.                                           |
| Browser check cannot start            | Install Chromium with `npx playwright-core install chromium` or set `TRACECODE_BROWSER` to an installed executable.                          |
