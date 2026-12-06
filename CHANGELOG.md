# Changelog

TraceCode follows [Semantic Versioning](https://semver.org/). Each release lists the changes that affect people using or integrating TraceCode.

## 0.1.0

The first public release.

### Desktop and Project Studio

- Open a project folder and run it in a preview. TraceCode recognizes static sites, Node, Python (Django, Flask, FastAPI, Streamlit, Flet), compiled and multi-service projects, and runs them in a local sandbox.
- Click a control in the preview to see each operation it triggered across the browser, HTTP, the backend and SQL, with verified source lines.
- Record multi-step workflows, revisit recent recordings and take their evidence into a request.
- Browse project files, preview images and videos, and attach whole files to a request.
- App pages lists the pages, sections and views of the running app, with a separate window for sign-in and long forms. Finishing a choice in that window brings TraceCode back to the front.
- Desktop apps for Windows, macOS and Debian-family Linux with a guided setup for local tools.

### Coding desk

- Work with Codex or Claude Code through their own clients and accounts.
- Choose items in the preview, attach images, files and recordings, and add a success check to a request.
- Every request saves a version. Compare before and after side by side, see which recorded actions to repeat, and restore any version.
- Commands and edits that need approval explain their effects first. Recognized credentials are withheld from assistants.

### Traces and integration

- Local collector for OpenTelemetry OTLP/HTTP traces in JSON and protobuf, with gzip.
- Trace workbench with execution routes, span search, comparison, timing investigations, impact and architecture views.
- Browser, Node, JSX and Vite adapters for source attribution.
- Read-only MCP server, command-line tool and HTTP query API over the same archive.
