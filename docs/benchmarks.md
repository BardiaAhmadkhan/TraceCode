# Benchmarks

TraceCode is measured the way people use it. The same coding request goes to the same model twice, once through TraceCode and once through the model's own client, and an executable check decides whether the work is correct.

## How the workflow benchmark works

Each case gives both arms the same visible request and the same starting files in a fresh, disposable project. The direct arm uses the official Codex client. The TraceCode arm uses the same model through the desktop's managed session. A case counts as a success only when every requested stage passes its executable checks.

The benchmark has three parts:

- **Repository tasks.** 68 tasks on pinned open-source projects, including Django, Datasette, MkDocs, Beets, Leaflet, Marked, chi and fmt. They cover investigations, fixes, new features and follow-up requests. Each task runs on two OpenAI models, GPT-6.2 Sol and GPT-6.1 Terra, for 136 cases.
- **Alternate phrasings.** Eight tasks asked in a second, everyday wording, for 16 cases.
- **Multi-stage missions.** Twelve longer missions on four small applications built from those projects. Each mission asks for three or four changes in sequence within one session.

## Latest complete run

| Cases                | Direct model | Through TraceCode |
| -------------------- | ------------ | ----------------- |
| Repository tasks     | 73 of 136    | 129 of 136        |
| Alternate phrasings  | 2 of 16      | 16 of 16          |
| Multi-stage missions | 11 of 12     | 2 of 12           |

On the 70 repository tasks that both arms completed, TraceCode used about 5% more model cost and 4% more elapsed time. Opening projects with more than 1,000 files took noticeably longer.

The full benchmark last ran on a pre-release build a few releases before 0.1.0. Local testing since then shows considerable improvement, and the next complete run will be published here.

## Where TraceCode helps most

TraceCode does best when the hard part is finding the right code in a real repository: tracing a reported behavior to the function that produces it, keeping a follow-up request anchored to the earlier change, and handling a request phrased in everyday words instead of code identifiers.

Long multi-stage missions are the current weak spot. In a single session the assistant can spend its call budget verifying earlier stages and run out before finishing the last one, sometimes after the code is already correct. This is an active area of work.

## Reading these numbers

The repository tasks were also used during development, so they show how well TraceCode handles these kinds of workflows rather than how it performs on unseen tasks. Each case ran once, and model behavior varies from run to run, so small differences between runs are not meaningful.

## Run local benchmarks

These checks need no assistant account or API key.

```sh
npm run bench
npm run bench:selection
npm run assess
```

`npm run bench` measures archive ingestion and queries over 16,000 spans. `npm run bench:selection` builds a source packet for one function in a 400-file TypeScript project and reports its size. `npm run assess` runs the investigation engine against labelled fixtures with known answers.
