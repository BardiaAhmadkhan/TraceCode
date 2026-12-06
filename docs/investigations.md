# Investigating an execution

Choose **Investigate execution** from the selected operation or open **Compare**. Trace findings link to real observations. **Inspect operation** opens the recorded span. **Focused agent context** opens a bounded packet for that operation and its callers. The baseline selector stays available while historical analysis runs.

## Try a known slowdown

```sh
npm run demo -- --scenario latency
```

Open the printed **Latency investigation** URL. The opt-in scenario records twelve ordinary pricing lookups and one intentionally delayed lookup through the Node adapter and the HTTP collector. Each execution queries a real, disposable SQLite tariff table. The delayed run adds an 85 ms wait around the instrumented lookup. All thirteen records use the separate `example.pricing.quote` feature. A new run of the command adds a new example series to that demo archive.

The source link leads to the operation containing the delay. **Use representative baseline** compares the two rooted paths. Their call counts and statuses match even though the timing investigation finds a difference. Use `--port 4320 --db ./pricing-demo.sqlite` for a separate local instance.

## How the reference set is chosen

TraceCode considers earlier retained captures in descending recorded start order. The entire previous execution must end by the selected run's recorded start. Matching requires the exact set of named features and the same multiset of root operations. Root identity includes the service, instrumentation layer, operation and explicit feature boundary. A descendant path incorporates all its recorded ancestors and their explicit feature boundaries.

The reference set can include different service versions and different outcomes. TraceCode holds out known orphans, cycles, and traces at the configured per-trace span ceiling. It withholds historical findings when the target itself has these limitations or lacks feature identity. Sampling and delayed exports can still hide work in any archive. A new observation can change the result of a later query.

The reader selects up to 24 matches, scans up to 96 candidate trace IDs and profiles at most 32,768 historical spans in one request. The response lists the included IDs, exclusion counts and stopping reason. Each run contributes one timing statistic per comparable path. A noisy run with many repeated calls has the same weight as another qualifying run.

A single unnamed UI root can also establish its identity through its recorded action label, the root operation and its verified repository file, content digest, line and column. This lets repeated uses of the same instrumented control form a baseline without an explicit feature tag. A changed UI file or an ambiguous root requires fresh history. The archive reports which matching rule it used.

## Timing under concurrency

Two unchanged calls can make checkout slower when they stop overlapping. TraceCode measures the enclosing operation, the union of the direct child intervals and the time outside that union. It looks for an unusually longer operation and materially less overlap than in earlier runs with the same child operations and multiplicities. At least seven qualifying runs are required. A parent occurrence needs a unique match for that child layout in each run.

To distinguish changed start times from changed call durations, the investigator replays the current call lengths at the earlier starts and the earlier lengths at the current starts. It averages the two estimates for each contribution. In each concrete comparison, the start-spacing contribution, the duration contribution and the change in uncovered time add up to the observed change in the enclosing duration. The replay measures the union of the intervals on a local timeline. The parent window itself is never stretched to fit a simulation.

Repeated calls with identical operation paths can have several possible correspondences. The engine tests every relevant assignment up to 24. For larger sets it uses conservative lower and upper bounds on interval coverage. It reports less overlap only when the lower estimate for start spacing accounts for at least half of the enclosing increase in at least 80 percent of comparable runs. Each finding links to an actual supporting capture. An illustrative pair of named calls can help locate a coordination change. Several pairs can cover the same instant.

A second sweep tracks which branches were active together. At each change of active calls, it credits the elapsed interval to the deepest common ancestor of the active branch tips. A single active tip can also receive time outside its own recorded children. Summing up the tree identifies how much of a branch was outside competing recorded branches. A slowdown with increased exposed time in a slower enclosing window gets higher priority. For repeated calls on one route, exposure is summed within a single enclosing window and compared at the same call count. Selecting one occurrence withholds timing statistics that require its siblings. A fully overlapped operation keeps its local timing evidence. A timing boundary can belong to one service within a request.

Cross-branch comparisons require nested intervals and matching reported service instance identities within each window. The collector retains a digest of the namespace, service name and instance value. New TraceCode SDK and Studio probes supply local instance identities. External exporters can supply the OpenTelemetry resource attribute `service.instance.id`. Captures without it retain the existing descriptive timings. A faithful replay can supply missing metadata without changing the original source attribution or eviction order. The tracing API describes span timing and parentage. Determining waits and end-to-end causal impact can require additional observations. [OpenTelemetry tracing API](https://opentelemetry.io/docs/specs/otel/trace/api/#span) · [Service instance identity](https://opentelemetry.io/docs/specs/semconv/resource/service/) · [The Mystery Machine, OSDI 2014](https://www.usenix.org/conference/osdi14/technical-sessions/presentation/chow)

Replay compares groups of up to 64 direct children and spends up to 131,072 child placements across one investigation. It reports a work-limit flag when another eligible comparison would exceed that budget. Subtracting parent start times before arithmetic preserves nanosecond precision. Extremely long windows that exceed the safe integer range for replay arithmetic are excluded. The response includes clock coverage and the number of uniquely matched layouts.

Run `npm run assess:elapsed` for the held-out scheduling and overlapping-work cases. Add `-- --scale` to exercise a disk archive with 25,600 spans, a concurrent writer and the historical reader. The mathematical tests compare the event sweep to a per-tick oracle and compare permutation bounds to exhaustive enumeration. Use the existing `investigate_trace` query with `timingSpanId` to focus its timing ranking on an observed operation and its descendants.

## An actual baseline

TraceCode chooses the observed run minimizing the sum of absolute differences in path counts to all other reference runs. Each path is a coordinate, and absence is a count of zero. The engine calculates these distances from sorted, sparse columns and prefix sums. It returns the newest candidate on an exact tie. The selected execution's timing and outcome never participate in this choice.

A representative can be offered with limited history. Seven qualifying observations are required before reporting historical pattern changes. A manually selected baseline remains available for an individual comparison.

## What the findings establish

| Finding                    | Evidence                                                                                                                                                                                                                                                                            |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Terminal error             | An error span with no observed failing descendant. Repeated leaves on the same rooted feature path are grouped. The report shows error-bearing ancestors and how often that terminal error appeared among earlier matching runs. Separate failing branches retain separate anchors. |
| Slower operation           | Increased recorded time outside direct-child intervals on a comparable path. The primary statistic is the median occurrence in each run. For a repeated operation, a slowest-call comparison uses reference runs with the same occurrence count as the target.                      |
| Less overlap between calls | Compares observed start spacing, call lengths and uncovered time against a concrete earlier execution. The finding includes the range of effects allowed by ambiguous matches.                                                                                                      |
| More calls                 | A higher invocation count on an observed path. The comparison uses runs containing that path and reports its support. This can direct a developer toward fan-out or repeated queries.                                                                                               |
| Previously unseen path     | A first divergence into a branch absent from every reference run. Its descendants are already represented by that boundary.                                                                                                                                                         |
| Previously present path    | A branch observed in every reference run and absent from the target. Its anchor points to a span in the historical representative where it actually existed.                                                                                                                        |

The engine ranks new or infrequent terminal errors ahead of timing and count increases. Often-recurring terminal errors and structural differences follow. Within timing or count findings it orders by observed excess. The report returns up to 12 findings and counts any remainder. These are inspection priorities. Establishing the cause of a failure still requires checking the named source, application inputs or additional instrumentation.

## Timing and variability

For each span, the engine clips direct-child intervals to its reported window and takes their union at integer-nanosecond precision. The result distinguishes elapsed wall time, measured child coverage, time outside captured children and excess overlap. For example, children occupying 10–70 ms and 30–90 ms cover 80 ms of a 100 ms parent. They leave 20 ms uncovered and overlap for 40 ms.

The historical timing comparison uses rooted occurrences with compatible sets of direct-child paths. It withholds a parent timing signal when direct children cross services, extend outside the parent's window, or have mixed child shapes across its repeated occurrences. Individual downstream operations can still supply their own timing evidence. Uncovered time can include waiting and uninstrumented work. A blocking critical path requires scheduling or wait evidence beyond a parent span ID. [OpenTelemetry tracing API](https://opentelemetry.io/docs/specs/otel/trace/api/)

For timing and call counts, the baseline includes its median, median absolute deviation (MAD), and nearest-rank 90th percentile. The excess above the median must exceed `3.5 × MAD / 0.67448975`. It must also exceed the upper observed regime by a practical margin of at least 2 ms and 25% for timing, or 2 calls and 50% for counts. The upper-regime check keeps a routinely slower input class from being flagged merely because the median belongs to a faster class. The response gives the observed value, reference statistics, support, delta and number of prior values at least as high. These thresholds are descriptive engineering defaults. [NIST discussion of robust outlier labeling](https://www.itl.nist.gov/div898/handbook/eda/section3/eda35h.htm)

## Context for the selected operation

`get_context` accepts an optional `spanId`. The focused packet starts with that span, reserves space for observed ancestor identities, then fills details and immediate children within the requested character budget. Sibling branches are outside this scope. A small packet can retain only identity for some ancestors. A one-line focused excerpt can fit when a surrounding excerpt is too large. Accepted source text is checked against the captured digest at read time.

`focus.eligibleSpans` counts the observed focus, distinct ancestors and eligible immediate children. `omittedSpans` counts omissions across the entire trace. Whole-execution context remains available through the scope selector or by omitting `spanId`.

## Keeping collection responsive

Read queries use a single SQLite snapshot. On a disk archive with at least 4,096 retained spans, historical investigations, file impact and whole-archive graphs use a dedicated read-only worker. Identical pending requests can share work within one archive revision. Eight distinct queued or active jobs are allowed. Overload returns HTTP 503 with a retry hint. A failed worker releases pending requests and can be recreated on the next call. The worker retires after a minute idle. In-memory stores use their owning connection. [SQLite snapshot isolation](https://www.sqlite.org/isolation.html) · [Node worker threads](https://nodejs.org/api/worker_threads.html)

Historical profiles are reused by trace ID and append revision within a bounded cache. Impact lookups memoize ancestry only for matching evidence. When the archive changes, the file index supplies the number of matching traces and their largest append tick. An append to a matching trace advances that maximum. Removing matching traces without such an append reduces the count. This permits reuse during unrelated traffic and invalidates results after a late parent or relevant eviction. These properties rely on the archive's immutable spans and whole-trace retention. Source excerpts are revalidated independently.

For JS/TS symbols, a compact index records entry and exit positions of nested named scopes. Lookup uses binary search, and cached files retain scope boundaries and line starts instead of compiler trees. The TypeScript compiler loads when syntax inference is first needed.
