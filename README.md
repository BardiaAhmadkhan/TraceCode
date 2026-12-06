# TraceCode

TraceCode shows you the code behind any feature of a running application. Click a button in your app's preview and see the component, the request, the backend function and the database operation that actually ran, with verified source lines. Then ask your coding assistant for a change with that evidence attached, and compare the result side by side before you keep it.

Everything runs on your computer. TraceCode works with the Codex and Claude Code assistants you already use, reads standard OpenTelemetry traces, and exposes the same evidence to agents through MCP.

![The Parcel counter sample running in TraceCode, with the interface, request, backend and database operations behind one click and their verified source](docs/studio-evidence.png)

## What you can do

- **Follow a click to its code.** Open a project folder and TraceCode runs it in a preview. Click a control and the evidence panel lists each operation it triggered, across the browser, HTTP, your backend and SQL, with the matching source lines.
- **Ask for a change with evidence attached.** The Coding desk connects to Codex or Claude Code. Choose items in the preview, record a multi-step workflow, attach files or a reference image, and describe what should be different.
- **Review every change safely.** Each request saves a version. Run the before and after versions side by side, see which files changed and which recorded actions to repeat, and restore any version.
- **Investigate behavior over time.** Compare two executions, find calls that stopped overlapping, follow background jobs across queues, and search the archive by service, status, HTTP code or error type.
- **Bring your own application.** Point an OpenTelemetry HTTP exporter at TraceCode, or use the included browser, Node, JSX and Vite adapters. Static sites, Node, Python (Django, Flask, FastAPI, Streamlit, Flet), compiled and multi-service projects can run in the local sandbox.
- **Give agents the same evidence.** A read-only MCP server, a command-line tool and an HTTP query API expose traces, source excerpts and size-bounded context packets.

## Download

TraceCode 0.1.0 is available for Windows, macOS and Debian-family Linux. Download the file for your computer from the [Releases page](https://github.com/BardiaAhmadkhan/TraceCode/releases/latest).

| System                             | Download                                      | Open it                                                                                  |
| ---------------------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Windows 10 or 11, x64              | `TraceCode-0.1.0-windows-x64-Setup.exe`       | Run the installer, or extract `TraceCode-0.1.0-windows-x64.zip` and open `TraceCode.exe` |
| macOS 13.5 or later, Apple silicon | `TraceCode-0.1.0-macos-arm64-development.pkg` | Open the package and follow the installer                                                |
| macOS 13.5 or later, Intel         | `TraceCode-0.1.0-macos-x64-development.pkg`   | Open the package and follow the installer                                                |
| Debian or Ubuntu, x64              | `TraceCode-0.1.0-linux-x64-Setup.deb`         | `sudo apt install ./TraceCode-0.1.0-linux-x64-Setup.deb`                                 |
| Debian or Ubuntu, ARM64            | `TraceCode-0.1.0-linux-arm64-Setup.deb`       | `sudo apt install ./TraceCode-0.1.0-linux-arm64-Setup.deb`                               |
| Node.js 24.12 or later, any system | `tracecode-workbench-0.1.0.tgz`               | `npm install ./tracecode-workbench-0.1.0.tgz` for the collector, CLI, MCP server and SDK |

`TraceCode-0.1.0-SHA256SUMS.txt` lists the checksum of every download. The Windows and macOS installers are not yet signed with a publisher certificate. Windows SmartScreen may ask you to choose **More info** and **Run anyway**. On macOS, if the package is blocked, choose **Done**, then **Open Anyway** under **System Settings → Privacy & Security**. [Installation guide](docs/installation.md)

On first launch, **TraceCode Setup** checks the local tools it uses and offers to install what is missing. Choose **Assistants** to sign in to Codex or Claude Code with their own installers and accounts.

## Get started

1. Open TraceCode and choose a sample project, or **Open project folder** for your own.
2. TraceCode finds a way to run the project and opens it in the **Application** view.
3. Use the app. The **Interaction evidence** panel shows what each click ran and where in the code it happened.
4. Choose **Work on this interaction**, or open the **Coding desk**, and describe the change you want.
5. When the assistant finishes, open **Changes** to compare, keep or restore the result.

[Project Studio guide](docs/project-studio.md) · [Coding desktop guide](docs/coding-desktop.md) · [App pages and sign-in flows](docs/project-pages.md)

## Try the trace workbench from source

The workbench is the developer view behind every trace. It runs from a source checkout with Node.js 24.12 or later.

```sh
npm ci
npm run demo
```

Open the [Dispatch sample](http://127.0.0.1:4319/demo) and click **Calculate shipping**, then **Inspect this execution** to see the component, HTTP client, route, middleware, SQLite query and carrier service in one trace. Change **Carrier response** to **Service unavailable**, run it again and choose **Compare** to see the extra operation in the failed request.

![Execution path for a failed shipping quote with the carrier source line selected](docs/workbench.png)

Run `npm run demo -- --scenario latency` for a timing investigation or `npm run demo -- --scenario batch` to follow a failed background job back to the requests that queued it. [Investigations](docs/investigations.md) · [Finding the operation behind a symptom](docs/trace-discovery.md)

## Use TraceCode with your application

Download `tracecode-workbench-0.1.0.tgz` from the [Releases page](https://github.com/BardiaAhmadkhan/TraceCode/releases/latest), install it in your application and start the collector in its checkout.

```sh
npm install ./tracecode-workbench-0.1.0.tgz
npx --no-install tracecode serve --root . --allow-origin http://localhost:5173
```

Point an existing OpenTelemetry HTTP trace exporter (protobuf or JSON) at `http://127.0.0.1:4319/v1/traces`, or use the included browser and Node adapters. Source attribution uses runtime code attributes, explicit instrumentation or a local source map, and TraceCode labels how strong each match is. [Application integration](docs/integration.md) · [Command line](docs/cli.md) · [HTTP API](docs/http-api.md)

To give a coding agent the same evidence, register the MCP server with Codex or Claude Code. [Agent setup and query reference](docs/agents.md)

## How well it works

In the most recent complete run of our workflow benchmark, the same models completed 129 of 136 tasks on real open-source repositories through TraceCode, compared with 73 of 136 when used directly. On a separate set of twelve long, multi-stage missions, direct sessions completed more (11 of 12 against 2 of 12). That full benchmark ran on a pre-release build a few releases before 0.1.0. Local testing since then shows considerable improvement. [Benchmark summary](docs/benchmarks.md)

TraceCode describes what it observed. An uninstrumented handler, an unsampled request or an opaque downstream service leaves a visible gap, and source excerpts are withheld when the checkout no longer matches. [Data model and operations](docs/operations.md)

## Build and contribute

```sh
npm ci
npm run check
npm start
```

`npm start` opens Studio in your browser. On Windows you can also double-click `TraceCode.cmd`. `npm run desktop` starts the native desktop, and `npm run dist:desktop` builds the downloadable packages. [Contributing](CONTRIBUTING.md) · [Documentation](docs/README.md) · [Architecture](docs/architecture.md)

## License

TraceCode is licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for bundled components. The Barlow Condensed, Instrument Sans and IBM Plex Mono fonts keep their [SIL Open Font Licenses](web/fonts/README.md).
