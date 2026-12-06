# Maintaining TraceCode

Update the affected reference in the same change as its implementation. Use the [documentation index](README.md) to find the owning document. Describe the observable contract, the evidence required for a result, its failure or partial-result behavior, and the check that exercises it.

## Where a change belongs

| Implementation change                                                       | Documentation to review                                                                                           | Verification evidence                                                                                                                                 |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workbench routes, OTLP decoding, retention or source attribution            | [HTTP contract](http-api.md), [operations](operations.md), [integration](integration.md)                          | A successful export and query, and the relevant partial acceptance, missing source or limit case.                                                     |
| Archive query schema, transport support or CLI defaults                     | [MCP reference](agents.md), [CLI](cli.md)                                                                         | Regenerate the query table. Exercise the actual CLI or MCP client as well as the query implementation.                                                |
| SDK entry point, exported function or propagation behavior                  | [Integration](integration.md)                                                                                     | Compare package exports and declarations. Use an independent browser or Node caller for behavior changes.                                             |
| Runtime discovery, launch recipe, sandbox or renderer                       | [Studio](project-studio.md), [runtime coverage](runtime-coverage.md), [state and recovery](state-and-recovery.md) | Identify the platform, runtime version, project fixture, verified surface and cleanup outcome.                                                        |
| Selection, wording, packet budgeting or command decisions                   | [Engine](engine.md), [assistant protocol](assistant-protocol.md), [workflow evidence](workflow-evidence.md)       | Test the intended selection and a case requiring abstention or user choice. For delivery claims, inspect the source that actually reaches the client. |
| Versioning, restore, retention, known file exclusions or provider data flow | [State and recovery](state-and-recovery.md), [desktop coding](coding-desktop.md)                                  | Check revisions before and after the operation, including interrupted or concurrent changes when applicable.                                          |
| Desktop packaging, installers or platform support                           | [Installation](installation.md), [desktop platforms](desktop-platforms.md)                                        | Install the package on the platform, open a project, and record the result in the [release verification](verification.md).                            |

## Check the documentation

Install the locked dependencies with `npm ci`. The checker reads the source checkout, package manifest, public SDK modules, archive schemas, conversation tool names and arguments, and the CLI’s own help. It also checks local Markdown destinations and section links, referenced engine modules, current npm script examples and the release heading. It runs without an assistant account.

```sh
node docs/tools/check-docs.mjs
```

The generated portion of the query reference is bounded by two HTML comments in `docs/agents.md`. Change the query definition first, then regenerate and inspect the result. Edit the surrounding explanations and examples by hand when semantics change.

```sh
node docs/tools/check-docs.mjs --update-reference
git diff -- docs
```

The source test suite runs the checker, exercises public examples against a disposable local archive and feeds the documented launch recipe through the actual project planner.

```sh
node --test test/technical-docs.test.js
npm run check
```

## Build release packages

Set the release version in `package.json` and `package-lock.json`, add its section to the [release verification](verification.md) and the changelog, then build on each platform. Products are written to `output/package`.

| Platform             | Command                                                                     | Products                                                    |
| -------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Windows x64          | `npm run dist:desktop` then `npm run dist:installer`                        | Portable ZIP, npm tarball and Setup EXE                     |
| macOS on a Mac       | `npm run dist:desktop` and `npm run dist:installer`                         | App archive and Installer package for the host architecture |
| macOS from Linux x64 | `npm run dist:installer -- --target=darwin-arm64` and `--target=darwin-x64` | Development Installer packages                              |
| Debian-family Linux  | `npm run dist:installer` on x64, with the cross toolchain for ARM64         | Setup DEB for each architecture                             |

`npm run test:package` installs the npm tarball in an isolated application and checks its public entry points. Publish a `SHA256SUMS` file covering every product. Publisher signing and notarization are described in the [installation guide](installation.md#build-and-qualify-an-installer).

## Verify changes that require judgment

Automation can detect a changed schema or missing file. For a new behavior, follow the documented steps from the normal entry point using a disposable project. Check the advertised result and a failure case, including whether the user’s working files changed. A startup or source-matching check establishes its own behavior. A claim about observed backend execution needs a recorded backend operation. A claim about hosted model quality needs a separate evaluation.

When updating the release verification, distinguish the source test run, packaged consumer check, native desktop run and hosted services. Include a result only for a check that was actually run. [Contributor workflow](../CONTRIBUTING.md)
