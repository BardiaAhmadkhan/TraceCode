# Contributing to TraceCode

Thank you for helping improve TraceCode. This guide explains how to set up the project, which checks to run for each kind of change, and how to send a pull request.

## Set up

Use Node.js 24.12 or later.

```sh
npm ci
npm run check
```

`npm run check` formats, type-checks and runs the unit suite, including the documentation checks. `npm start` opens Studio in your browser, and `npm run desktop` starts the native desktop. On Windows you can also double-click `TraceCode.cmd`.

## Project layout

| Folder      | Contents                                                                     |
| ----------- | ---------------------------------------------------------------------------- |
| `bin/`      | Command-line entry points, the MCP servers and the desktop sidecar           |
| `lib/`      | Trace archive, query engine, project runner, coding desk and security checks |
| `sdk/`      | Browser, Node, JSX and Vite adapters published with the package              |
| `web/`      | Trace workbench and Studio interfaces                                        |
| `desktop/`  | Native Windows host, Electron shell for macOS and Linux, and installers      |
| `examples/` | Sample projects used by Studio and the tests                                 |
| `test/`     | Unit, browser, desktop and runtime suites                                    |
| `docs/`     | User guides and technical references                                         |

## Run the checks for your change

Every change runs `npm run check`. Add the suites that cover what you touched.

| Change                                               | Also run                                                                          |
| ---------------------------------------------------- | --------------------------------------------------------------------------------- |
| Workbench, browser instrumentation or SDK            | `npm run test:browser`                                                            |
| Project Studio or the project runner                 | `npm run test:studio`, and `npm run test:runtimes` with a local Linux engine      |
| Desktop app, coding desk or conversations            | `npm run test:desktop` on Windows, `npm run test:chat` for both assistant clients |
| App pages and sign-in sessions                       | `npm run test:project-pages` and `npm run test:page-sandbox`                      |
| Investigation ranking, timing or historical matching | `npm run assess`                                                                  |
| Source discovery, search and focused edits           | `npm run assess:retrieval` and `npm run assess:actions`                           |
| Authentication and security review                   | `npm run assess:auth` and `npm run assess:security`                               |
| Packaging or the CLI                                 | `npm run test:package`                                                            |

Browser suites need a Chromium browser. Run `npx playwright-core install chromium`, or set `TRACECODE_BROWSER` to an installed Edge or Chrome. Set `TRACECODE_SCREENSHOTS` to a folder to keep screenshots. With a local Linux engine, set `TRACECODE_TEST_ENGINE=1` to include the container-backed TypeScript and CMake workflows. `npm run test:runtimes -- compose godot postgres` selects individual runtime fixtures.

The desktop suite accepts journey switches for focused areas. `TRACECODE_CHAT_JOURNEY=codex` or `claude` exercises the conversation, permission, media and version controls with a local model fixture. `TRACECODE_VISUAL_TOOLS=after`, `TRACECODE_VISUAL_NAVIGATION=after`, `TRACECODE_WAIT_JOURNEY=after` and `TRACECODE_SECURITY_JOURNEY=1` cover the version reveal, source navigation, waiting states and security findings.

The suites use local fixtures and loopback model responders. They make no paid model calls.

## Make a good change

- Update the documentation that owns a behavior in the same change. The [maintenance guide](docs/maintenance.md) maps each area to its reference.
- Test the case where evidence is missing or inconsistent as well as the case with matching evidence. For an adapter, exercise a real application through its normal entry point. For protocol changes, use an independent producer or client.
- Preserve the application's return values and exceptions when instrumentation fails. A trace identity is immutable within the retained archive.
- Keep fixtures disposable. Leave private source, customer details, request headers and secrets out of shared fixtures.

## Send a pull request

1. Fork the repository and create a branch for your change.
2. Make the change with its tests and documentation.
3. Run `npm run check` and the suites listed above.
4. Open a pull request that describes what changed, why, and how you tested it. Include screenshots for interface changes.

The CI workflow runs the checks on Windows and Linux.

## Report a problem

Open an issue with the steps to reproduce it, what you expected, what happened, your operating system and Node version. For traces, include a minimal trace that shows the problem. Report security vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## License

By contributing, you agree that your contributions are licensed under the [Apache License 2.0](LICENSE).
