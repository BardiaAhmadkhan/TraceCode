# Command-line reference

Run commands from an installed application with `npx --no-install tracecode`. From the TraceCode source checkout, use `node bin/tracecode.js` in place of `tracecode`. In a Windows portable installation, `.\runtime\node.exe .\app\bin\tracecode.js` runs the bundled CLI from the extracted folder.

## Choose the entry point

| Command        | Purpose                                                                    | Options                                                                                                                                        |
| -------------- | -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `studio`       | Open Project Studio. Running the CLI without a command also starts Studio. | `--project PATH`, `--port PORT` (default 4321), `--state-dir PATH`, `--ephemeral`, `--no-open`                                                 |
| `demo`         | Start the instrumented Dispatch sample and its trace workbench.            | `--port PORT` (default 4319), `--db PATH`, `--max-traces COUNT`, `--scenario latency` or `--scenario batch`                                    |
| `serve`        | Accept traces and resolve source against one local checkout.               | `--root PATH` (default current directory), `--db PATH`, `--port PORT` (default 4319), repeatable `--allow-origin ORIGIN`, `--max-traces COUNT` |
| `query NAME`   | Print one archive query’s JSON result.                                     | `--url URL`, named query arguments, and `--format mermaid` for `get_graph`                                                                     |
| `mcp`          | Start a local stdio MCP server that reads a running workbench.             | `--url URL`                                                                                                                                    |
| `plan`         | Explain the launch TraceCode would choose and list alternative targets.    | `--project PATH`, `--target ID`, `--json`                                                                                                      |
| `setup-engine` | Install or start the dedicated Windows WSL 2 runner.                       | Takes no arguments.                                                                                                                            |
| `help`         | Print command usage.                                                       | `--help` and `-h` also work as the first argument.                                                                                             |
| `--version`    | Print the installed package version.                                       | `-v` also works.                                                                                                                               |

Ports are integers from 0 through 65535. Port 0 asks the operating system for an available port. Use the address printed at startup. `serve` and `demo` retain 1,000 traces by default. `--max-traces` accepts a positive integer. Setting `--root` changes source resolution. Setting `--db` explicitly selects the archive file. [Data model and operation](operations.md)

## Inspect a project before running it

Run `tracecode plan --project "./my project" --json` to capture the folder privately and print its launch plan. The result contains the selected target, requirements, commands by phase and working directory, plus the IDs of alternate targets. Pass one of those IDs with `--target` to inspect a different application. The command closes its temporary capture when it exits. Its result describes local evidence. Actual interpreter versions and HTTP responses become available when Studio runs the project.

## Start and verify a workbench

From one terminal in the checkout, start the sample. Leave the process running.

```sh
node bin/tracecode.js demo --scenario batch
```

From a second terminal in the same checkout, find the failed worker call.

```sh
node bin/tracecode.js query search_spans --service parcel-worker --httpStatus 503 --status error
```

Each result includes a trace ID and a span ID. Replace `TRACE_ID` and `SPAN_ID` below with the actual values from the same result. Open the displayed workbench URL to see the same execution visually.

```sh
node bin/tracecode.js query get_source --traceId TRACE_ID --spanId SPAN_ID
node bin/tracecode.js query get_span_links --traceId TRACE_ID --spanId SPAN_ID
node bin/tracecode.js query get_graph --traceId TRACE_ID --format mermaid
```

Stop the server with Ctrl+C. The next run with the same archive and source root can read the retained traces. [Follow a batch through its publishers](trace-discovery.md#try-the-workflow)

## Use an existing application

Start `serve` in the matching checkout. If the browser application runs at `http://localhost:5173`, add that exact origin. Configure the application’s trace exporter for `http://127.0.0.1:4319/v1/traces`, perform the action and use `list_features` or `list_traces` to see what arrived. Existing applications can use the SDK or a compatible OTLP/HTTP exporter. [Application integration](integration.md)

## Choose an archive for a query or agent

`query` and `mcp` default to `http://127.0.0.1:4319`. Use `--url` for an explicit override or set `TRACECODE_URL` for the process. Supply a loopback HTTP origin, including its port. Studio provides a separate workbench address for an opened project under **Project status**. Choose that project’s address to inspect its archive. The Studio page URL and the ingestion path serve different purposes.

The portable archive includes the CLI and its dependencies. Run `tracecode help` or `tracecode --version` from the same installation you intend to query when diagnosing a mismatch.

The HTTP query form is `GET /api/query/NAME` with URL-encoded arguments. The MCP form accepts the archive schema in a tool call over stdio. The CLI accepts its listed flags. The query reference identifies fields currently available only over HTTP and MCP. Check `/health` for availability and `/api/info` for archive limits. Query and connection errors from the CLI appear on standard error with a nonzero exit status. [Query fields and examples](agents.md#queries)
