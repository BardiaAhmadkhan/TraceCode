# Project opening, browsing and file handoff

Opening a folder starts the best eligible target. TraceCode runs its launch checks, prepares the sandbox and starts the application. The project toolbar reports progress. Selecting that status opens the evidence used to choose the runtime and the current security report. A finding links directly to the report. The first installation of a system runner still requires the computer owner’s authorization. Blocked dependencies or a failed prerequisite remain visible in the application view.

On an ordinary open, one independent application starts automatically. If several exist, the chooser shows each project name and entry path, including the most recent choice. Opening the same folder again shows that choice. A source refresh and an explicit version comparison retain the selected application identity. If a comparison's requested application disappeared, that side asks for a target. A CMake project with multiple built executables asks which program to start. Selecting it resumes the existing sandbox and build. [First-open discovery](project-studio.md)

## What updates automatically

The desktop’s existing source-security worker watches eligible directories, debounces notifications and periodically reconciles the source inventory. It compares inspected source hashes and captured asset metadata with the snapshot. Completing a versioned assistant change or saving in the working editor also signals that the capture is out of date. When the application or source view is available, or the coding desk has an empty conversation with no draft or selection, Studio takes a new snapshot, repeats the normal launch path and releases the previous sandbox. It defers refresh during an active assistant session, unsaved source edit, modal dialog, item selection or workflow recording. A finished workflow keeps its saved review and allows the updated application to start. A failed update exposes a retry action. Browser-only Studio does not run the desktop source-security worker.

The request draft and its selected files transfer when refreshing the same folder. Selected file paths are rebound to the new capture. Transferred visual previews must match the source file and its hash. Changing projects releases project-specific workers, attached previews and sandbox resources. [State ownership and cleanup](state-and-recovery.md)

## Selecting preview items

**Choose items** opens one selection session. Clicking a supported item again removes it. The confirmation shows the current count and becomes available after each remaining item resolves its source. Keyboard users can toggle a focused item, confirm with Ctrl+Enter or Command+Enter, and cancel with Escape. The preview’s own controls stay inactive during picking. Cancelling leaves the previous draft and its attachments intact. The Flet direct picker and its named-control fallback use the same confirmation.

## Navigating source

The file tree exposes folders in place, with indented children, connecting guides and descendant counts. The document path shows the currently open file. Back and Forward restore folder, file, line and search history, with up to 80 locations per project view. **Up one folder** opens the containing directory. Search matches names and relative paths across the capture. Directories and search results are paginated in groups of 100. The tree can reveal a deep result even when its ancestor is beyond the first page.

Use Up and Down in the tree to move between visible entries. Right expands a folder or enters it. Left collapses it or returns to the parent. Home, End and type-ahead navigate the visible rows. Enter opens an entry. Space toggles a file in the request selection. The document header also provides a named attachment button. [W3C tree view keyboard pattern](https://www.w3.org/WAI/ARIA/apg/patterns/treeview/) · [W3C breadcrumb pattern](https://www.w3.org/WAI/ARIA/apg/patterns/breadcrumb/)

Scrolling reads adjacent pages on demand and retains up to 168 rendered lines. Back and Forward restore the visible reading position. The reader colors source using text nodes, supports line wrapping and preserves file, line and column navigation from traces and chat citations. HTML headings come from parsed markup. Other supported formats expose identifiable source sections. **Find in file** searches literal text, navigates matching lines and wraps in either direction. A search can reach a column beyond the normal display width. Source outlines are bounded to 160 locations per file, 512 KiB of input and 16 recently opened files. Existing media, CSS inspection and focused source citations use the same document pane.

A verified text attachment also gives the reasoning engine a file to check against recorded executions. Request details can show **Recorded uses of selected files**, with a link to the matching operation at its actual source line. The file and the observation must share a digest. A subsequent edit can leave the new file with no matching recording. [Reasoning across a project](project-reasoning.md)

## What reaches an assistant

Open **Source files** from the rail or **Add → Attach project files** in the composer. Add files from different folders and confirm once with **Use files**. Studio keeps other selected controls or workflows and the user’s wording. A whole-file selection identifies the project-relative path. For supported UTF-8 text up to 2 MiB, the worker verifies the working bytes and records the complete line range. A cited line or column can guide the first excerpt while the complete file stays selected. Small files can travel in full. For larger files, a bounded first message includes request-relevant lines and lists the extent of each selected file. The desktop assistant can request additional content through its managed reader, and the selection MCP interface can page through the entire verified range. A read against a superseded digest fails. [Assistant protocol](assistant-protocol.md)

Large or line-dense selections keep a bounded sample of complete display lines for initial delivery. The original total and revision are retained for later reads. Masking applies to source sent to assistants. An additional manifest or similar filename cannot substitute for a missing explicitly selected path.

Captured images travel as labeled PNG previews. A decodable video produces a still image of sampled frames for visual context. The original video remains playable in the source pane. Rendering uses a local canvas, processes one file at a time and caps each preview at 192 KiB. The existing Windows media converter can supply a compatible input when needed. A project retains at most 64 bounded visual references. Files with unavailable visual decoding, opaque binaries and text beyond the supported size travel as named project references. The request details and handoff identify the difference. The selection MCP tool `get_selection_image` accepts an optional selected project file path for retrieving its recorded PNG. Reviewing or choosing files does not send an assistant message. [Desktop coding](coding-desktop.md) · [Verification](verification.md)

## Project-owned private paths

Create a UTF-8 file named `.tracecodeignore` in the project root. Give one literal, slash-separated project-relative file or directory per line. Blank lines and lines beginning with `#` are ignored. Directory entries cover descendants. For example, the following excludes an input folder and one file elsewhere in the project.

```text
private-input/
operations/customer-export.csv
```

The policy supports 256 entries in 32 KiB. Absolute paths, wildcards, negation, traversal, malformed text and linked policy files cannot authorize capture. Comparisons follow Windows case folding on Windows. The declaration file itself stays out of captures. Corresponding SQLite journal and WAL sidecars are covered with their database.

The scanner reads this policy locally. New snapshots and command copies omit matching files. Working reads, paged search, evidence delivery, saved-version materialization and restore paths check current visibility. A path added to the policy may still exist in a prior immutable local history or in an already open preview. Changing the policy cannot undo an earlier transfer. Historical restoration preserves currently private paths. For mixed public/private text where the program still needs its original bytes, use the scoped declarations in the [assistant protocol](assistant-protocol.md).
