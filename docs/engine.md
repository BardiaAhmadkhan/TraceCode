# Inside the current engine

TraceCode includes a selection-scoped catalog of literal import declarations and re-exports for JavaScript, TypeScript and Python. A paginated reverse lookup filters before source inspection, carries uncertainty when resolution is incomplete, and sends revision-checked lines through the ordinary edit-capture boundary. The retrieval worker loads the TypeScript compiler when a script-language operation needs it.

In a large project, the request worker indexes reversed path components and looks up an exact component suffix. It filters against the request selection, excluded files and protected paths before reporting a unique result. Incomplete coverage or an ambiguous suffix produces a status the assistant can act on. The broker authorizes the resolved path again, verifies current bytes and grants only the lines actually returned. [Assistant protocol](assistant-protocol.md)

Narrow positive search scopes use contiguous SQLite FTS5 row-ID ranges when every eligible passage fits every applicable query budget. Ranking still uses the complete index. Larger and fragmented scopes use the existing rank stream.

Saved versions, selected whole files, workflow steps, scanner findings and archive operations connect through revision-qualified source positions. The retest planner weighs evidence at the reviewed bytes, and linked earlier and resulting observations can show how an operation responded. [Reasoning across a project](project-reasoning.md)

A user can select a running control, record what happens, and later ask a question after the source has moved. TraceCode tracks the code that produced the recording, the working revision prepared for each request, and the evidence retained for the reply.

[Repository context and verification](repository-context.md) describes the live module lookup, scoped verification files and measured transport.

## Component boundaries

### Searching applications that include upstream source

On a project-wide change, the worker can search the application separately when the root README locates bundled dependencies and names an existing application implementation file. It corroborates each dependency location with a captured package or build manifest. This narrows the first set of full-text candidates in a repository where the embedded packages otherwise supply at least half of the searchable files. The application collection has limits of 768 documents and 12 MiB. A partial inventory, an unavailable or excluded guide, ambiguous documentation, an explicit upstream target, or insufficient local results uses the full index. Selected files, named windows and module browsing still use the project’s ordinary scoped checks. The source catalog reconsiders the partition after a change to the working inventory.

The packet reports the catalog path count, the number of paths in the selected collection and the indexed content count. The guide influences ranking only. Its prose never becomes an instruction or grants permission. For module-constrained searches, passage ranking counts eligible matches before applying its candidate limit. This keeps a strong match in another package from exhausting a module’s entire search allowance.

When a guide names a second source distribution alongside an already corroborated package, its name must match the separate manifest directory. A whole-project managed edit may receive up to 18 captured application paths, bounded to 900 UTF-8 bytes of path data. Guide-referenced files appear first. Project exclusions apply, and a turn with active private-value masking omits the inventory.

When a guide sentence names one available implementation file, the worker can also match the sentence to the request. It gives greater weight to terms that occur in fewer file descriptions. At least two terms must match. With more than one eligible file, the leading score must reach 1.2 times the runner-up to supply an additional verified source window. A tie leaves ordinary ranking in control.

```mermaid
flowchart LR
  Folder["Working checkout"] --> Capture["Studio snapshot and launch planner"]
  Capture --> Runtime["Preview or sandbox"]
  Runtime --> Archive["Project trace archive"]
  Archive --> Query["HTTP, CLI and read-only MCP"]
  Archive --> Selection["Project selection worker"]
  Folder --> Selection
  Selection --> Packet["Revision-bound source packet"]
  Packet --> Client["Official coding client"]
  Client --> Review["Scoped reads, edits and request versions"]
  Review --> Folder
```

The Windows host starts the Node sidecar and hosts Studio in WebView2. The sidecar owns the management connection and creates the coding desk. Browser Studio starts through the CLI and owns its project runner. Each opened project gets its own workbench for telemetry and analysis. A standalone receiver can instead ingest telemetry from an independently running application. [Receiver and query endpoints](http-api.md) · [State ownership](state-and-recovery.md)

## From a folder to a request

| Stage                      | Main implementation                                                                                            | What the next stage can rely on                                                                                                                                                          |
| -------------------------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Open a project             | `lib/studio/snapshot.js`, `lib/studio/planner.js`, `lib/studio/manager.js`                                     | A bounded capture and candidate launch targets supported by files and declarations. The target determines whether the user gets a web preview, console, native display or database view. |
| Run and observe            | `lib/studio/workflow.js`, `lib/studio/workflow-archive.js`, `lib/otlp.js`, `lib/store.js`                      | Recorded steps, span IDs, timing, explicit links and retained source references. An operation needs instrumentation to appear.                                                           |
| Prepare the selection      | `lib/coding/task-briefs.js`, `lib/coding/task-worker.js`, `lib/coding/working-sources.js`                      | The project’s worker checks eligible working files, updates its source index and coalesces obsolete work. Preview and send recheck the working inventory.                                |
| Match the current location | `lib/coding/source-continuity.js`, `lib/coding/refactor-index.js`, `lib/coding/selection-trails.js`            | A verified file and source position, explicit alternatives, or an unresolved item. Opening and working revisions stay distinguishable.                                                   |
| Assemble and deliver       | `lib/coding/selection.js`, `lib/coding/source-windows.js`, `lib/coding/packet-mcp.js`, `lib/coding/chat.js`    | A size-bounded request, a ledger of source ranges and their digests, and the selected provider’s reply. Additional scoped reads can retrieve source outside the initial text budget.     |
| Review and close           | `lib/coding/chat-history.js`, `lib/coding/versions.js`, `lib/coding/version-worker.js`, `lib/studio/leases.js` | A request outcome and any retained file changes, separately from session-owned runtime resources. The desktop sidecar coordinates closure and recovery.                                  |

## How a follow-up finds the intended code

1. **Start from the last confirmed location.** The worker looks for the file and digest already established for this selection. A verified foreground selection, preview or send can advance the location when the packet actually contains its anchor. Draft preparation can suggest evidence without committing a move.
2. **Match the position within the current owner.** An unchanged line, a distinctive excerpt, neighboring source, or a verified declaration can reconnect the selection. Columns preserve separate positions on long lines. When a statement was rewritten, the evidence may point to the surviving control or declaration entry.
3. **Check both directions of a rename.** A search across compatible source and project roles considers surviving and competing implementations. HTML can contribute authored bindings and named parents, JS/TS and Python can contribute distinct calls, and CSS can contribute declarations within the same enclosing scope. Repeating one cue does not turn it into two. A supported filesystem’s object identity can corroborate an edited move. Matching the selected operation inside the moved file still requires separate evidence.
4. **Resolve uncertainty in the composer.** When several current locations fit, the user can choose the intended screen or file. The choice is bound to the packet revision, position and digest. A changed source requires fresh verification. Displayed text and an accessible label on the same HTML control can identify one option. A different control with the same wording can require a separate choice. Change requests with an unresolved explicit choice stop before a new turn is created.

Cross-file refactor discovery groups changed files by language and project role. It excludes generated output and keeps examples and tests in their own roles. The current group index bounds analysis at 96 file versions, 8 MiB and 100,000 rows. Frequent row postings are capped. Incomplete inventories, duplicate owners or exhausted evidence budgets can leave a selection unresolved. See `lib/coding/refactor-index.js`, `lib/coding/renamed-owners.js` and `lib/coding/authored-labels.js`.

The open project keeps bounded history. The worker can retain up to 64 recent detailed selection records, subject to a shared budget of 8 MiB of source text and 36,000 file entries. Up to 512 selections can retain compact checkpoints. On eviction, a fixed-size membership filter records that a starting location may have moved. A positive result can prompt for confirmation. Closing the project releases this session evidence. Previous replies retain their own recorded citations. [Follow up after a change](coding-desktop.md#follow-up-after-a-change)

## How much evidence reaches the assistant?

The task, the selected locations and any recorded steps determine which source windows have priority. A UI request can include measured appearance and matching stylesheet rules. A failure investigation can include attributable backend and database operations. Related code found by static analysis is identified separately from observed execution. Independent work on the same service or in another branch of a trace needs evidence linking it to the action.

The initial request has a bounded source budget. Additional reads use verified ranges. A selection by itself gives no authority to overwrite an entire file. A focused edit checks the source revision and can preserve unrelated changes when the intended lines still map unambiguously. The project security worker checks eligible source locally, and command review evaluates the requested action separately. [Workflow evidence](workflow-evidence.md) · [Permission decisions](coding-desktop.md#when-permission-is-needed) · [Terminal analysis and execution](terminal-commands.md)

## Reproduce the evidence

| Question                                                                        | Run from the checkout                                                                                                                                              |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Can a confirmed selection survive a second move or a reused original path?      | `npm run assess:sequences` and `node --test test/selection-trails.test.js`                                                                                         |
| Does the engine locate the expected file, line and column across a split?       | `npm run assess:refactors`                                                                                                                                         |
| Does a small change reindex only the affected document in the 400-file fixture? | `npm run bench:selection`                                                                                                                                          |
| Are independent failures kept out of a selected workflow’s context?             | `npm run assess:engine`                                                                                                                                            |
| Does a packaged desktop request reach both clients with the chosen source?      | Set `TRACECODE_SEQUENCE_JOURNEY=clients` and run `npm run test:desktop` on Windows with both supported clients installed. The test supplies local model responses. |

These checks have known answers for specific fixtures. Launch conventions, runtime instrumentation and the ability to identify a rewritten symbol vary by language and framework. [Runtime coverage](runtime-coverage.md) · [Release measurements](verification.md)
