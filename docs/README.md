# TraceCode documentation

Start with the guide for what you want to do. The technical references describe the contracts that each part of TraceCode keeps.

## Use TraceCode

| Task                                                                            | Guide                                                                                                         |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Install the desktop on Windows, macOS or Linux, or update and remove it         | [Installation](installation.md) · [Desktop platforms](desktop-platforms.md)                                   |
| Open a project, read what a click ran, and understand how a project is launched | [Project Studio](project-studio.md) · [Runtime and attribution coverage](runtime-coverage.md)                 |
| Ask Codex or Claude Code for a change and review the result                     | [Desktop coding](coding-desktop.md)                                                                           |
| Reach other pages, sign-in screens and multi-step flows in the preview          | [App pages and sessions](project-pages.md)                                                                    |
| Browse project files and attach whole files to a request                        | [Project opening, browsing and file handoff](source-workspace.md)                                             |
| Find what to retest after a change and compare recorded responses               | [Reasoning across a project](project-reasoning.md)                                                            |
| Understand when a command or edit needs your approval                           | [Terminal commands and permissions](terminal-commands.md)                                                     |
| Investigate a regression or a delayed downstream operation                      | [Historical investigations](investigations.md) · [Finding the operation behind a symptom](trace-discovery.md) |

## Integrate and extend

| Task                                                                             | Reference                                                                                                          |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Add telemetry or JSX source attribution to an application                        | [SDK, browser and Node adapters, Vite and OTLP](integration.md)                                                    |
| Start Studio or a workbench and query an existing checkout                       | [Command line](cli.md)                                                                                             |
| Connect a collector, check an acknowledgement or build an archive client         | [HTTP ingestion and query contracts](http-api.md)                                                                  |
| Connect an external agent and look up query fields                               | [MCP and archive query reference](agents.md)                                                                       |
| Work on provider handoff, scoped reads or focused edits                          | [Assistant protocol and edit contracts](assistant-protocol.md)                                                     |
| Trace a project selection from the running application into an assistant request | [Source selection engine](engine.md) · [Repository context and verification](repository-context.md)                |
| Change how a multi-step workflow selects evidence                                | [Workflow attribution and packet budgets](workflow-evidence.md)                                                    |
| Understand persistence, concurrent edits, restore and cleanup                    | [State ownership and recovery](state-and-recovery.md) · [Archive operation and source verification](operations.md) |
| Understand the design goals and component boundaries                             | [Architecture and design](architecture.md)                                                                         |

## Project

| Task                                                                 | Reference                               |
| -------------------------------------------------------------------- | --------------------------------------- |
| See how TraceCode performs on real repository work                   | [Benchmarks](benchmarks.md)             |
| See what was tested for this release                                 | [Release verification](verification.md) |
| Keep documentation and contracts current, and build release packages | [Maintaining TraceCode](maintenance.md) |

## Which interface owns a result?

The **trace archive** answers questions about retained operations. The **project runner** selects and launches a captured project. The **coding desk** prepares current source for a particular request and records changes in the working folder. For example, an archived span can still identify an old call site after a refactor. The selection engine may locate its current implementation on a later request. A new recording provides evidence about execution of the changed code.

The public archive CLI, HTTP API and read-only MCP server share the query registry. Desktop project control, selection delivery and assistant editing use separate, project-scoped interfaces. For a new integration, start with the public archive contract or SDK. [HTTP interfaces](http-api.md) · [Agent interfaces](agents.md)
