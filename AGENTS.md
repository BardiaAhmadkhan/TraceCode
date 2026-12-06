# Guidance for coding agents

This file tells coding agents how to work in the TraceCode repository. People should start with [CONTRIBUTING.md](CONTRIBUTING.md).

- Use Node.js 24.12 or later. Install with `npm ci` and run `npm run check` before finishing a change.
- Update the reference in `docs/` that owns a behavior in the same change as the code. Use [the documentation index](docs/README.md) to find it and [the maintenance guide](docs/maintenance.md) to verify it.
- When you change an archive query, regenerate the reference with `node docs/tools/check-docs.mjs --update-reference` and review the diff.
- Run the suites listed in [CONTRIBUTING.md](CONTRIBUTING.md#run-the-checks-for-your-change) for the area you changed. They use local fixtures and make no paid model calls.
- Keep fixtures disposable. Never add real credentials, private source or customer data to tests or documentation.
