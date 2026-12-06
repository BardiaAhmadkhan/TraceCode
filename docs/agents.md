# Agent and CLI access

This interface exposes the retained trace archive to an external client. The desktop conversation establishes its own project-scoped selection and editing tools for a turn. An archive MCP connection requires a running workbench and only exposes its read queries. [Technical index](README.md) · [Archive HTTP contract](http-api.md)

Start the TraceCode workbench for the checkout you want to inspect. The MCP adapter is a local stdio process that queries that workbench over loopback. Configure the client with `node` and the absolute path to the TraceCode executable. Each example uses a placeholder path. On Windows forward slashes also work in JSON paths.

## Codex

```sh
codex mcp add tracecode -- node "/absolute/path/to/TraceCode/bin/tracecode.js" mcp --url http://127.0.0.1:4319
```

The first `--` introduces the stdio subprocess. On Windows `codex.cmd` is available with the npm CLI installation. [Codex MCP configuration](https://developers.openai.com/codex/mcp/)

## Claude Code

```sh
claude mcp add --transport stdio --scope local tracecode -- node "/absolute/path/to/TraceCode/bin/tracecode.js" mcp --url http://127.0.0.1:4319
```

Run this command in the project where you want the tools to appear. [Claude Code MCP setup](https://code.claude.com/docs/en/mcp)

## Cursor

Add a server entry to the project's `.cursor/mcp.json`. Preserve the existing entries if the project already has MCP servers. [Cursor MCP configuration](https://cursor.com/docs/mcp)

```json
{
  "mcpServers": {
    "tracecode": {
      "command": "node",
      "args": ["/absolute/path/to/TraceCode/bin/tracecode.js", "mcp", "--url", "http://127.0.0.1:4319"]
    }
  }
}
```

For the result structure and a source-position lookup, see [reasoning across a project](project-reasoning.md).

## Queries

<!-- tracecode:archive-queries -->

| Query | Required fields | Optional fields | Result |
| --- | --- | --- | --- |
| `list_features` | — | — | List named features observed in the retained archive and their trace counts. |
| `list_traces` | — | `feature` (up to 200 characters), `limit` (integer 1–100), `offset` (integer ≥ 0) | Page through recent traces, optionally filtering by an observed feature. |
| `get_trace` | `traceId` | — | Read observed spans, source attributions, parent IDs, service versions, and missing or cyclic parents. |
| `search_spans` | — | `traceId`, `feature` (up to 200 characters), `service` (up to 200 characters), `status` (`unset` / `ok` / `error`), `httpStatus` (integer 100–599), `errorType`, `limit` (integer 1–100), `offset` (integer 0–9007199254740891) | Find individual operations by exact service, recorded span status, HTTP response code, error type, trace ID or observed feature. A feature can be elsewhere in the same trace. All operation filters must match one span. Returns source locations and stable IDs. |
| `get_span_links` | `traceId`, `spanId` | `direction` (`outgoing` / `incoming`), `limit` (integer 1–100), `offset` (integer 0–9007199254740891) | Follow explicit OpenTelemetry links from one span or find retained spans linking to it. Includes unresolved target IDs and recording limits. Links do not establish parentage. |
| `get_linked_execution` | `traceId`, `spanId` | — | Follow consumer links and producer-parent relationships downstream from a publisher, through bounded worker branches and subsequent publishers. Returns the exact linked spans, shared-input boundaries and coverage limits. Worker failures are observations in related work. |
| `investigate_trace` | `traceId` | `timingSpanId` | Rank observed failure sites, timing and call-count changes, and path changes against earlier comparable runs. Supply timingSpanId to prioritize timing within the selected branch. Includes a representative baseline, interval replay evidence and coverage limits. |
| `get_source` | `traceId`, `spanId` | — | Read a digest-checked excerpt for one observed span in the configured checkout. |
| `explain_source` | `file` (up to 2048 characters), `line` (integer 1–2147483647) | `column` (integer 1–2147483647), `sourceHash` | Connect one position in an exact source revision to recorded actions, service calls, database operations and saved workflow steps. Returns supporting paths, suggested checks and evidence gaps. Omit sourceHash to use the current checkout bytes. |
| `find_impact` | `file` (up to 2048 characters) | `symbol` (up to 200 characters) | Find observed ancestor features for an exact repository file and optional symbol. |
| `get_context` | `traceId` | `maxChars` (integer 1200–48000), `spanId` | Return budgeted execution evidence. An optional spanId focuses the packet on that call, its observed parents and immediate children. |
| `get_graph` | — | `traceId` | Return observed architecture nodes, counted parent edges and a Mermaid flowchart. |
| `compare_traces` | `before`, `after` | — | Compare rooted paths, call counts and errors between baseline and candidate traces. |

Use HTTP or MCP for `investigate_trace` / `timingSpanId`. The current CLI has no corresponding flag.

<!-- /tracecode:archive-queries -->

Use the returned `nextOffset` for the next page. `search_spans` requires at least one identifying filter. Operation filters must match the same span. Feature filtering can refer to another span in that trace. `get_span_links` enumerates direct retained relationships in one direction. `get_linked_execution` follows linked worker branches downstream of a publisher and reports shared-input boundaries and incomplete coverage. Retained trace IDs are 32 lowercase hexadecimal characters and retained span IDs are 16.

To prioritize latency within a chosen branch, call `investigate_trace` over MCP with `{"traceId":"TRACE_ID","timingSpanId":"SPAN_ID"}` or send those fields in the HTTP query string. Use both IDs from the recorded operation. The selected branch scopes the timing evidence.

A useful investigation starts with “Find the latest failed `shipping.quote` execution, show the most specific observed error, and identify which captured file and line I should inspect.” An agent can list traces, request context for one ID, then inspect the specific span or check observed impact. The compact context budget counts serialized JavaScript string characters, independently of any model's tokenizer.

The CLI and browser use the same query implementations. After installing the package in an application, the following commands use its local executable.

```sh
npx --no-install tracecode query list_traces --feature shipping.quote
npx --no-install tracecode query search_spans --service parcel-worker --httpStatus 503 --status error
npx --no-install tracecode query get_span_links --traceId TRACE_ID --spanId SPAN_ID --direction incoming
npx --no-install tracecode query get_linked_execution --traceId PUBLISHER_TRACE_ID --spanId PUBLISHER_SPAN_ID
npx --no-install tracecode query investigate_trace --traceId TRACE_ID
npx --no-install tracecode query get_context --traceId TRACE_ID --spanId SPAN_ID --maxChars 4000
npx --no-install tracecode query find_impact --file examples/dispatch/shipping.js --symbol quoteShipment
npx --no-install tracecode query get_graph --format mermaid
npx --no-install tracecode query compare_traces --before BASELINE_ID --after CANDIDATE_ID
```

Replace uppercase ID placeholders with values returned by the archive. Use `--url` or `TRACECODE_URL` to choose a different local workbench. The read interface also accepts `GET /api/query/TOOL_NAME` with URL-encoded arguments. Successful MCP calls return structured data and its serialized text form.
