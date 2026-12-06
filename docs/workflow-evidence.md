# How a recorded workflow becomes an assistant request

Step review counts descendants of the recorded UI root. When a request changes a location reached by that step, version history can recommend repeating it. [Source and execution evidence](project-reasoning.md)

A workflow records the UI actions the user actually performed. TraceCode follows each action's retained parent and child span IDs. A background operation that shares a trace ID needs an observed parent path to participate in that action. Selecting a single operation retains its observed ancestors, direct children, and deeper failed descendants on its branch. Missing parents, multiple UI roots and cycles produce explicit coverage notes.

Recording another workflow or reusing one from the library adds it to the open request. After finishing a recording in the Application view, **Save and keep browsing** keeps you on the current page with the workflow and previously selected groups attached. The first and last step identify each workflow in the composer. Two recordings with the same steps can still represent separate runs. Request details and the assistant handoff keep both step sequences in recorded order. Removing a workflow from a draft leaves its saved recording available to reuse.

Open **Recorded workflows** to review the saved sequence. A single recording opens directly. With several recordings, the library shows each ending action, starting action and timestamp. Five or more recordings also expose a local search. Arrow keys move between recordings, Home and End jump to the ends of the filtered list, and Escape returns to the control that opened the review.

**Steps** keeps the original action order. Selecting a step opens its recorded evidence. Its source-file count expands to the available file paths. Operation bars compare each step with the busiest step in the same recording. **Systems** appears when at least two steps span more than one system. The matrix shows recorded operations across the interface, requests, backend and database where instrumentation supplies them.

The action at the bottom of the review shows how many steps can be attached when traces have expired or their roots are ambiguous. The unavailable steps keep their places in the timeline. Removing a recording from the list requires a separate confirmation and does not edit the project files.

## Work that continues in a queue

A checkout can finish while a background worker is still processing the order. When the selected action contains an OpenTelemetry producer span, TraceCode also looks for consumer spans that explicitly link to that producer’s trace and span IDs or use it as their parent. The coding desk identifies the worker, the publishing operation, the originating workflow step and any failure sites in the worker’s own branch. Reopening the request preview after a worker exports its spans picks up the new evidence. Open **Background work** in the coding desk to jump to a verified worker failure or its nearest verified caller. A purely visual request continues to scope its source to the selected interface.

A worker’s ambient HTTP request, unrelated roots, and nested subscriptions can belong to different jobs. TraceCode walks descendants of the linked consumer, stopping at nested consumers. An independently linked subscription can be reached through its own publisher. A subsequent publish can lead to another worker. The worker’s duration and errors stay separate from those of the selected action. A single recorded input link establishes a relationship. Sampling and instrumentation still limit what can be concluded about an individual message.

A consumer with multiple recorded references, dropped or invalid links, or a declared batch size other than one retains its connection in the report. TraceCode withholds its downstream source from that attribution. It takes the same precaution for a batch publisher and for archives that predate batch-size capture until a matching replay supplies the missing metadata. The engine uses no queue payloads, message identifiers, timing guesses or infrastructure credentials for this analysis.

The source assessment uses a Go publisher, a Rust worker, a failed SQL statement and a subsequent Python job. TraceCode includes all three linked worker files and omits the separate subscription, the health poll and the shared batch’s child. Run `npm run assess:workers` to reproduce it. Run `npm run test:engine-runtime` for the separate Python thread and real SQLite failure in the disposable sandbox.

## When someone asks why a workflow got slower

A performance question triggers historical investigation for up to four selected operation windows. TraceCode restricts timing findings to their recorded branches before ranking them. It promotes checked source for the coordinating operation when the same child calls have lost overlap. For an individually slower call, the brief distinguishes time exposed in the enclosing window from time covered by other branches. A visual-only request keeps its interface evidence.

The coding desk shows the measured change and opens the relevant source line. The assistant request carries the current and earlier operation identities and a bounded timing explanation. History arrivals and metadata upgrades invalidate cached timing requests. An unavailable historical reader leaves the current recording usable and the next request can retry. [Timing methods and limits](investigations.md#timing-under-concurrency)

## Choosing source under a byte limit

TraceCode looks for the deepest reported errors along each retained branch. Either an error status or an HTTP response of 400 or above can identify a failure. A verified source location on that span is a strong candidate for the coding desk. If the location is unavailable, TraceCode identifies the nearest verified caller and labels that relationship. Establishing the underlying cause still requires inspecting the code and inputs.

The engine merges identical source positions across actions, preserves their membership, and interleaves observations from different steps before applying the source-location cap. At prompt construction it accounts for the actual UTF-8 bytes of each source line and file heading. Explicit selections and terminal failures come first. Among equally strong positions it favors new step and layer coverage per byte. The ledger retains identified source ranges for on-demand reads, subject to the 384 distinct anchor limit and the source-analysis limits.

For an automatically sized diagnostic request with a verified failure or caller, TraceCode includes short declarations and nearby lines around the selected evidence. A visual-only workflow request uses the recorded interface locations and matching styles. When a location cap or a changed file withholds captured evidence, coverage reports the captured total alongside what reached the request. Receiving a source range through MCP still requires a digest check against the working file.

Workflow summaries show an observed parent chain for each step. Additional operations on separate branches appear separately. Repeated identical tails can share a numbered path when the references and definition together take fewer UTF-8 bytes. Each step keeps its own trace ID. The full structured paths remain available in the prepared recording.

For timing, TraceCode subtracts the union of recorded child intervals from the enclosing operation. It withholds this comparison for parents whose direct children cross clock domains or extend outside the parent interval. The remaining elapsed time can include waits and work outside the instrumentation. [OpenTelemetry tracing API](https://opentelemetry.io/docs/specs/otel/trace/api/)

## Check the engine locally

`npm run assess:engine` exercises a two-step workflow with 446 reported spans. It includes 440 rendering observations, a storage failure, an HTTP 503, and an independent failed root. The assessment checks that both verified failure sites reach the 4,096-byte source packet and the source ledger, that each step names its failing site in the branch summary, and that the independent background failure stays out of the workflow.
