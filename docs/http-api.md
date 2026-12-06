# HTTP ingestion and archive queries

A workbench started by `tracecode serve` or `tracecode demo` listens on IPv4 loopback. Its printed origin identifies one archive and one canonical source root. Each project opened in Studio has a separate archive origin. Use that origin for archive queries and external MCP clients. The desktop management connection serves the native window and has a different access boundary.

## Endpoint contracts

| Method and path       | Request                                                                                              | Successful response                                                                                                              |
| --------------------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health`         | No parameters                                                                                        | JSON `{"status":"ok"}`. This confirms the process is answering.                                                                  |
| `GET /api/info`       | No parameters                                                                                        | JSON fields `name`, `demo`, `studio`, `maxTraces`, and `maxSpans` for this workbench.                                            |
| `POST /v1/traces`     | OTLP trace export. Use `application/json` or `application/x-protobuf` and identity or gzip encoding. | HTTP 200 with an OTLP export response in the request media type. Inspect partial success before treating every span as retained. |
| `OPTIONS /v1/traces`  | An allowed browser origin making an export preflight                                                 | HTTP 204. The receiver advertises POST and the content-type and content-encoding headers.                                        |
| `GET /api/query/NAME` | A registered query name and URL-encoded arguments                                                    | The query’s JSON result. Page using a returned `nextOffset` when present. [Query-by-query reference](agents.md#queries)          |

The collector validates the request host. Browser telemetry writers on another origin must match an exact `--allow-origin` value, including port. Read requests from a different browser origin are rejected. The standalone read interface is designed for trusted local processes with access to the workstation. A query can return application source. Keep the checkout and the local archive within the same trust boundary.

## Receipts, rejection and retry

The wire and decoded bodies are each limited to 2 MiB. A single export can contain up to 4,096 spans. Protobuf decoding also bounds the number of fields visited. Accepted records and per-span rejection counts are determined in the ingest transaction. Identical repeats of a retained span are idempotent. A conflicting reuse of that identity adds a rejection. Eviction changes what can be recognized as a repeat. [Retention and source hashes](operations.md)

A fully accepted JSON export returns `{}`. A partially accepted export returns `partialSuccess` with `rejectedSpans` and `errorMessage`. Successful HTTP delivery and acceptance of each individual record are separately observable. A malformed envelope, unsupported media type or exceeded request limit can reject the whole request.

| HTTP status | Usual cause                                                                                                       | Caller action                                                                               |
| ----------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| 400         | Malformed export, invalid argument, repeated query field or missing required filter                               | Correct the request. For a read, inspect the JSON `error` field.                            |
| 403         | Disallowed host or browser origin, or a request to the private desktop workspace without its native authorization | Check the printed archive origin and the exporter’s configured browser origin.              |
| 404         | Unknown query, trace, span or resource                                                                            | Check the name and both IDs against the same archive. An older trace may have been evicted. |
| 405         | Unsupported HTTP method                                                                                           | Use the method listed for the endpoint.                                                     |
| 413         | Export exceeds a wire, decoded, or count limit                                                                    | Split the export into smaller batches.                                                      |
| 415         | Unsupported media type or content encoding                                                                        | Select a supported OTLP/HTTP encoding.                                                      |
| 503         | Database contention, unavailable reader or full analysis queue                                                    | Observe the short `Retry-After` response header when supplied, then retry.                  |

## Reproduce a read

Start `node bin/tracecode.js demo --port 4319 --scenario batch` in the TraceCode checkout. In a second terminal, this Node command prints one recorded worker failure. Replace the origin if the demo uses a different port.

```sh
node --input-type=module -e "const r=await fetch('http://127.0.0.1:4319/api/query/search_spans?service=parcel-worker&httpStatus=503&status=error&limit=1'); if(!r.ok) throw Error(String(r.status)); console.log(await r.json())"
```

Use the returned `traceId` and `spanId` together with `get_source`. To inspect an entire trace through a bounded context packet, use `get_context` with that trace ID. Supplying a span ID focuses the result. The archive packet budget is measured in serialized JavaScript string characters. The coding desk separately budgets included source in bytes. [CLI examples](cli.md#start-and-verify-a-workbench) · [Workflow source budgets](workflow-evidence.md)

## Read consistency

The store reads a query inside a snapshot. For sufficiently large on-disk archives, the analysis reader can route historical investigations, linked-work queries, impact, span search and archive-wide graphs to a read-only worker. The threshold is 4,096 retained spans. Equivalent pending requests for one archive revision share work. The queue admits eight distinct pending jobs and reports overload. Later spans can change a subsequent answer. Capture the IDs, observed source digest, archive identity and query arguments when reproducing a result. The implementation is in `lib/server.js`, `lib/otlp-wire.js`, `lib/queries.js` and `lib/analysis-reader.js`.
