# TraceCode desktop

For installation and platform prerequisites on Windows, macOS and Linux, see the [desktop platform guide](desktop-platforms.md).

## Start a conversation

Open a project, choose **Coding desk**, and pick **Codex** or **Claude Code** at the top. Write a question or describe the change you want. Enter sends the message. Shift+Enter adds a new line. **Model and reasoning** lets you use your preferred settings. You can keep typing your next message while a reply is in progress.

Use **Add** to attach an image, choose a part of the project, or record a workflow. Selecting an existing item also opens its request details. You can inspect the prepared source and edit a working file there. TraceCode sends your verified excerpts and reference image with your message.

While a reply is pending, the assistant’s character perches on a strand of the TraceCode wave. **Waiting for a reply** stays still in the open space beneath the perch. At large text sizes in a narrow window, the caption moves below the drawing. The scene follows your system’s reduced-motion setting. It gives way to the first text, attachment, question, or permission request. If the assistant resumes work after your answer, the scene appears beneath that answer.

The conversation shows the assistant’s replies and the media it shares with you. Select an image to enlarge it. Supported recordings have playback controls. **Save** downloads the original attachment, including formats the viewer cannot play. An external media link identifies the hosting site and loads when you choose to view it. Local attachments are captured when shared and remain available after the project file changes.

When your assistant cites a file and line, select the reference to inspect it. TraceCode checks the source that the assistant actually saw. If the project capture has changed, the link opens the saved excerpt, including its starting column on long lines. When the assistant saw several revisions of that location, the excerpt shows the observed revisions.

When a citation includes a column, TraceCode opens the captured file at that position and marks the code. Two controls on one long line can have separate excerpts. When a reply cites just the line and several excerpts fit, the link shows the observed locations so you can choose one. The source shown for one control does not give the assistant permission to replace the whole line. Asking about a selected control can also attach its recorded action, including when another control has the same label. If the source and the recorded action cannot be distinguished reliably, the selected source is still available.

### Follow up after a change

You can keep a selection while you or your assistant edit the working folder. When you preview or send another message, TraceCode checks the current files. An exact line, a unique excerpt, an unchanged file that moved, or a recognizable control or declaration can reconnect your selection. **Request details** shows when a location moved or needs to be selected again. An earlier click, screenshot or failure still describes the version you ran.

A selection can follow code into a different file. For example, if a developer extracts a booking button into a new page and changes its caption, TraceCode checks the control’s identity and its surrounding code. A selected calculation can also follow a distinctive block of source across a file split or indentation change.

If a refactor creates multiple plausible copies, the message composer offers their screen names or file paths. Choose the one you mean or select **Remove from request**. Your draft, attachments and other selected items stay in place. You can preview the evidence and ask read-only questions while a location is unresolved. Change requests use the locations you have resolved. A subsequent edit in a file you chose is checked against the revision you saw when you made that choice.

While the project stays open, TraceCode remembers where it last verified the item you selected. If that item moves again, or another screen takes over its old filename, follow-ups start from the verified location. Renamed controls and functions can be matched using independent details in their implementation. Open **Request details** and expand **How the selection was matched** to see the locations. Typing a draft does not confirm a move. If a long session exhausts the local history, TraceCode asks you to confirm an older location before using it again.

When two screens use the same button label, the composer asks which screen you mean before sending a change. A button with matching visible text and an accessibility label appears once. Your choice follows that screen in later requests. Requests that expressly ask for every occurrence can still cover multiple screens. These checks run locally without an additional assistant call.

A request can find a source file added since the project opened. Open its range in **Request details** to see the working file. A citation in a past reply still opens the evidence the assistant saw for that reply.

When reviewing a change, **Try feature again** compares the operations attached to the selected action. Use the same control in the updated preview. TraceCode can follow its verified source to a new line. When two controls are indistinguishable, it explains what to record again.

### Local security checks

Opening a desktop project starts a local worker. It checks eligible source and configuration files, then watches for edits, additions, renames and deletions. A periodic inventory picks up changes when filesystem notifications are missing. You can continue coding during the initial pass. Closing or switching projects releases the worker and its watchers. [Node filesystem watch behavior](https://nodejs.org/api/fs.html#caveats)

Each requested assistant turn includes a short security brief. TraceCode considers the selected files, nearby package or build declarations, recognized imports and the task. A visual change receives one sentence. A database or sign-in change can receive guidance about parameter binding or record access. The brief uses fixed instructions. Scanning has no model, network or account dependency. The brief uses ordinary input tokens in the request you send. The existing assistant explanations for permission decisions continue to use the configured provider.

Choose **Project status → View security report** to see current findings. When findings exist, a shortcut also appears in the project toolbar. Each finding gives its file, line and a suggested fix. **Add to draft** appends a repair request that you can edit and send. No message is sent by that button.

The editor holds newly introduced recognizable private tokens, private keys, credential-bearing connection addresses and strong credential assignments. It returns a repair suggestion to the assistant in the active turn. It also masks recognized values in managed source excerpts and searches, preserving their positions. An existing finding elsewhere can stay visible while you make an unrelated edit. Static checks can also flag supported JavaScript, TypeScript and Python paths from an outside input to a query or HTML sink, and explicit settings that disable TLS verification. These findings describe evidence in source. Runtime reachability and credential validity require separate evidence. [OWASP secrets management](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html) · [OWASP SQL injection prevention](https://cheatsheetseries.owasp.org/cheatsheets/SQL_Injection_Prevention_Cheat_Sheet.html) · [OWASP safe HTML rendering](https://cheatsheetseries.owasp.org/cheatsheets/Cross_Site_Scripting_Prevention_Cheat_Sheet.html)

Published Stripe and Supabase client keys are recognized as client configuration. Google-style API keys receive a restrictions check because their effective privileges depend on provider settings. TraceCode never contacts a provider to validate a key. [Stripe API keys](https://docs.stripe.com/keys) · [Supabase API keys](https://supabase.com/docs/guides/api/api-keys) · [Firebase key restrictions](https://firebase.google.com/docs/projects/api-keys)

TraceCode also checks the local Git index for tracked private configuration paths such as `.env`. It reads index metadata only. Ordinary untracked local settings and example templates stay out of the findings. This check supports standard v2–v4 indexes and linked worktrees with matching metadata. Unsupported, sparse, split or oversized indexes show incomplete coverage. [Git index format](https://git-scm.com/docs/gitformat-index)

The live review covers recognized regular text files up to 2 MiB and at most 12,000 files or 256 MiB of source. Semantic checks cover files up to 256 Ki UTF-16 code units. SQL and HTML input-flow checks operate within a function. The authentication checks can additionally follow direct calls to short helpers in the same file. Dynamic code, unknown transformations and cross-service data flow can require manual review. Generated directories, dependencies, links, binary assets, private configuration and key files are excluded. The review reports limits and unreadable files. It analyzes the open working folder. Git history, binary attachments and arbitrary command output are outside its coverage.

### Authentication code and diagnostic output

When work involves account recovery, password storage or authentication logs, the request gets a matching design reminder. A separate study of LLM-generated Java examples also documented misuse of security APIs. These results motivated checking how a primitive is used as well as which API was selected. [Security API study](https://arxiv.org/abs/2404.03823)

Local source checks follow values through supported JavaScript, TypeScript and Python syntax, imports, aliases, branches and short same-file helper calls. The desktop review identifies the use and its source line so you can prepare a fix directly from the finding.

- **Token generation.** TraceCode looks for a predictable source used for an explicitly named access token, recovery link, CSRF token or one-time code. Use the platform’s cryptographically secure generator. A published study of AI-generated snippets observed insufficient randomness among its recurring weakness categories. [Empirical study](https://doi.org/10.1145/3716848) · [OWASP account recovery](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html) · [Python secrets](https://docs.python.org/3/library/secrets.html)
- **Password verification.** A general-purpose digest of a password that becomes a password verifier receives a finding. File checksums and recognized uses of a password-specific key derivation function remain available. [OWASP password storage](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)
- **Diagnostic output.** A password, authorization header or recognized private environment value that reaches a supported logger receives a finding, including through structured log fields. The suggested repair keeps the event and removes the credential. Findings contain file locations and fixed guidance. [OWASP logging](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html)

For a confirmed, newly introduced use, TraceCode returns repair guidance to the assistant before saving. Conditional flows, standard output, and token or hash examples in test files receive an advisory. A comparison against a stored verifier in an explicitly named legacy or migration path also gets an advisory. Creating a new weak verifier in that path still triggers the edit hold. TraceCode also checks whether project-local Python modules share a relevant import name. These ambiguous bindings receive a review note. The check reads path metadata without importing the module. Moving an existing finding down the file preserves its identity. Closing the loop uses the active assistant turn. A separate local worker checks proposed source so a folder scan can continue in parallel. If that worker is busy or unavailable, an eligible authentication proposal remains unsaved and the assistant can retry it. The worker retires after 15 idle seconds. Ordinary style edits skip it entirely.

The checks infer intent from explicit names and supported APIs. Unknown libraries, dynamic dispatch, runtime settings and cross-file flows can require review. A case-suite pass measures behavior on those fixtures. Detection rates in other projects require independent measurement.

While a reply is pending, the three lines from the TraceCode mark move in the conversation. The fold travels across the three lines and leans gently toward the pointer. With system reduced motion enabled, the drawing stays still. **Stop reply** ends the actual request.

In **Source files**, open a folder to see its captured files and subfolders. The folder path takes you back up the hierarchy. **Find a file** searches the entire capture. Large folders and search results support paging.

In **Interaction evidence**, select a timing row to inspect its recorded operation. Operations on the same service and clock share a time axis. Across clocks, the view compares individual durations. A workflow that reaches several systems shows how many operations each step recorded in the interface, requests, backend and database. Selecting a recorded step opens its evidence.

### When permission is needed

TraceCode pauses the action and asks the assistant to explain what it wants to do, why it helps your request, and what could change. The review also identifies the affected location and possible effects inferred by TraceCode. Choose **Allow once** or **Decline**. You can continue the conversation after either choice. If a permission explanation cannot be obtained, the action stays blocked.

For a focused change, the assistant can send just the replacement lines for the source you selected or the lines it read. If another editor changes this file in the meantime, TraceCode keeps the independent change whenever the original lines still have one unambiguous location. A conflict asks the assistant to read those lines again. All edits submitted together for one file share one save.

Routine project inspection and ordinary requested text edits use scoped file tools. TraceCode checks the previous file contents before publishing an edit. It asks before changing recognized automation, replacing most of a file’s existing text, changing unread material in a partially read file, or taking an action the assistant flags for permission. Questions identified as read-only can use protected reads and the isolated verifier. Project edits and general commands require a change request.

TraceCode can answer executable lookups, directory listings, literal text searches and bounded file pipelines locally. Generated command diagnostics and permission receipts conceal recognized credentials. An unresolved proposal expires and releases its sandbox copy. [Terminal commands, privacy and limits](terminal-commands.md) It interprets the entire supported command, including conditional steps. The assistant can also ask for an inventory of named tools. For a custom Linux image, TraceCode reads executable metadata from a stopped container. A missing executable, an inconclusive lookup and an unavailable runner have different outcomes. [Docker container path metadata](https://docs.docker.com/reference/api/engine/version/v1.51/)

For a JavaScript behavior check, TraceCode follows literal project inputs and supported test helpers. The verifier receives up to eight reviewed text files. It runs in a digest-pinned, network-disconnected Node 24.12.0 container with a read-only filesystem, no project mount, and limits on execution time, memory, processes and output. A simulated canvas check can compare positions and button behavior. A visual comparison requires a rendered preview. First-use download of the shared runtime requires permission. The installed assistant can still explicitly request a decision. [Node permissions](https://nodejs.org/download/release/v24.12.0/docs/api/permissions.html) · [Docker runtime controls](https://docs.docker.com/reference/cli/docker/container/run/)

Open **TraceCode’s review** to see which inspected script and line led to a finding. TraceCode follows supported npm declarations and literal shell-script paths in the frozen project copy. It accounts for package directories, lifecycle steps, and the working directory on conditional branches. Dynamic code, unsupported syntax and inspection limits are identified where they interrupt that analysis. [npm run](https://docs.npmjs.com/cli/v11/commands/npm-run/) · [npm lifecycle scripts](https://docs.npmjs.com/cli/v11/using-npm/scripts/) It treats unfamiliar programs as capable of running additional instructions. Commands outside the supported read and verification operations run after consent in a resource-limited, network-disconnected Linux copy. TraceCode verifies the bytes sent to that copy against the reviewed snapshot before starting the command. Shared output files can be brought back into chat. Lasting text edits go through the versioned project editor. The installed client can also ask for its own permission. TraceCode obtains a separate explanation from that provider for supported individual actions. Broader access requests are declined. [Codex app-server protocol](https://developers.openai.com/codex/app-server) · [Claude Code permissions](https://code.claude.com/docs/en/agent-sdk/permissions)

For a label, message, or other literal, the assistant can search across source lines and replace an individual occurrence. Each result identifies its file, revision, and exact start and end. If another editor changes the same line, TraceCode compares the characters between stable neighboring lines. It applies the replacement only if every minimum insertion/deletion alignment in that window places the whole occurrence at the same location. When the evidence is ambiguous, the assistant receives up to four current excerpts to inspect. Saving after a permission decision still checks the current revision.

### Ask in your own words

You can ask “What would happen if I removed a contact?” or “Could you show me how to change the address?” The composer shows **Answer only** when TraceCode recognizes a question. The assistant can inspect the project and explain. To request the change itself, say so directly, for example “Move the address below the name.” A saved read-only or planning preference still applies.

For a wording change, give the name you see and the name you want. “In Billing, rename the Save button to Save invoice” gives TraceCode both the screen and the current label. TraceCode checks the actual text at each candidate source line. If several locations still fit and have distinct nearby headings, you can choose one by its heading in the composer. Sending without choosing passes the alternatives to the assistant. To change a label throughout the project, say “every” or “both.” A selected item or an explicit file and line takes priority. Generated text, unsupported syntax and labels split across several expressions can still require inspection. This English-language analysis runs locally as part of preparing your message.

### Follow up and review

Send another message in the same conversation, or use **Review changes** under a reply to compare versions. **Stop reply** interrupts the current turn. Edits already saved remain available for review. Different projects and assistants have separate histories. TraceCode retains the latest 80 messages and replies per project and assistant in local application data. Each new message includes a bounded excerpt from up to eight previous exchanges. Local files are deduplicated and the stored bytes are released after their last retained reference is removed. Each message can hold up to 12 local attachments, 64 MiB per file and 128 MiB in total.

**Recent requests** in the Conversation header brings together the latest 20 requests from both assistants for the current project on this computer. They are grouped by local calendar day. Search for words from the message, then expand a result to read the complete wording, its saved context and any recorded reply. **Reuse wording** places it in the composer for editing and asks before replacing a different draft. **Forget request** removes the saved entry, including its turn in the conversation for chat requests. Use **Source files** or **Changes** in the project sidebar to leave the Coding desk with your draft in place.

## Evidence for different kinds of work

For a **visual change**, choose the element inside the running preview. TraceCode measures its viewport, rendered size, typography, colors and spacing. It matches accessible stylesheet selectors to unambiguous authored rules in captured CSS and inline HTML styles. Computed values describe the rendered result. Matching rules are candidates in the cascade. If the requested width differs from the measurement, **Inspect at the requested width** reflows the running preview and returns your next selection to the draft.

**Attach an image** accepts PNG, JPEG and WebP. You can also paste an image into the task field. Select its thumbnail to inspect the exact reference prepared for the assistant. TraceCode re-encodes it as a PNG with a longest edge of up to 1,440 pixels and a maximum size of 1 MiB. The image accompanies the message sent to your chosen assistant.

For **logic, data and diagnosis**, a recorded interaction supplies the operations, layers, source anchors, HTTP results and reported failures available from instrumentation. The longest measured operation is a starting point for investigation. **Record in preview** lets you perform a workflow and attach its ordered steps to the same draft. You can combine a recorded workflow with selected interface items or source lines. Each step carries its trace identity, observed layers and verified source locations, so an assistant can revisit the evidence for a particular action. The operation count updates as evidence arrives. Saved workflows carry an ordered source-to-operation summary into the request. A supported Python control can also supply its bound handlers without executing them. Explicit paths and line references can add code to a selected request.

TraceCode weighs the request, its success criterion, the selected file or table, measured appearance, and recorded failures. A local wording change stays close to its source. A diagnosis can follow verified callers and recorded operations. A recent recording is attached automatically when its control can be distinguished from the other candidates. Ambiguous recordings stay out. The evidence panel shows what the assistant receives. Project-wide search covers captured paths and indexes up to 1,600 candidate file bodies within 12 MiB. Digests are checked again before sending.

For folder navigation, whole-file delivery, and image or video attachments, see [the source workspace](source-workspace.md).

## Select several items

**Choose items** starts a new selection on the current preview page. Click a control again to remove it from that selection. **Save and keep browsing** attaches the selection and leaves the application on its current page. **Use N items** attaches it and opens the coding desk. When you choose in the separate session window, it also brings the TraceCode window to the front. Both use the active selection's count. One control becomes a single attachment. Two or more become a named preview group. The same control can belong to different groups.

To collect one group across pages or application states, use **Browse preview**, navigate or interact with the project, then select **Resume choosing**. A new page reconnects the picker to its own document. Items already selected retain the original source and measurement. Older measurements are marked in the tray. No page URL or query value is added to the assistant request. Tab reaches focusable controls. Enter or Space toggles a control, Ctrl+Enter or Command+Enter opens the selection in the coding desk, and Escape cancels the visit.

**In your request** shows the saved groups, workflows and separate items while you browse. **Review request** opens the draft. In request details, **Edit group** reopens just that group. Removing a member, editing a group down to one member, or canceling an edit preserves the other attachments and the draft text. You can interleave as many confirmed batches, individual controls and recorded workflows as you need. Existing source and transport byte budgets apply when preparing evidence.

![Two selected items in a running desktop preview](multiple-selection.png)

Visible borders and halos follow the element through rounded corners, transforms, clipping and scrolling. Transparent layout wrappers highlight their painted contents and individual runs of text. Picking does not activate the application control.

## From a click to a change

1. On Windows x64, extract the complete desktop ZIP and open **TraceCode.exe**. The portable includes Node.js. It uses the Microsoft Edge WebView2 Evergreen Runtime already present on most Windows 10 and 11 installations. [Microsoft runtime distribution](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution)
2. Choose **Open project folder**, or try **Parcel counter**. Desktop examples open as editable working copies in the current user’s TraceCode data folder. Reopening an example keeps your edits.
3. In the application preview, select **Choose items**. Click a mapped element or focus it with Tab and press Enter. Confirm the selection with **Use 1 item** or keep selecting. The control stays inactive while you pick. A retained interaction from the current run is included when its named feature, source location and content digest match. To record a new execution, use the application normally and select **Work on this interaction**. You can also start from a source line, operation, scene or database relation.
4. Choose **Codex** or **Claude Code**. TraceCode detects the official client and checks its sign-in status. **Sign in** runs that client’s account flow. If it is missing, **Install client** opens its official installation guide. **Refresh** checks again.
5. Describe the change and press **Send**. **Add** then **Request details** opens the evidence and a preview of the request.
6. Open a file from **Selected source** to inspect or edit it. **Compare** shows an unsaved edit against disk. **Save** or Ctrl+S writes to the working file. **Changes** in the sidebar opens version history across the project.

## Move between the request and its source

The project rail keeps the preview, source files, coding desk and changes available. Select the project status to inspect run details. On a narrow window the same views move to the bottom. **Find in project** opens with Ctrl+K or Command+K in Studio. Type a file name, a few path fragments, or a location such as `game.js:22`. Use the arrow keys and Enter to open a result. Escape returns to the field you were using. The finder searches the local capture.

Start writing before picking an item. The **Add** menu lets you choose a control, table or project files and bring them back to your draft. Open **Working folder** inside **Request details** to see the checkout path. The desktop refreshes changed source when the project view is ready.

The finder uses a modal dialog and an editable list of matches. Keyboard focus stays in the search field as the highlighted match changes. [W3C combobox keyboard pattern](https://www.w3.org/WAI/ARIA/apg/patterns/combobox/) · [W3C modal dialog keyboard pattern](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/)

## Model and reasoning

Open **Model and reasoning** at the top of the conversation. TraceCode reads the installed client’s catalog and supported effort levels. Custom model IDs are available where the client supports them. **Save as defaults** remembers the choices per assistant. The model and reasoning you select apply to the next message.

## Review a finished request

When a change request ends, TraceCode compares the working folder with its starting version. **Matches request edits** means the recorded writes connect the original and final contents. **Includes other edits** means those writes explain only part of the difference. **Observed in working folder** means the file changed during the request and its author is unverified. These labels apply to the selected request’s own before-and-after pair. **Review changes** opens the saved result. A stopped or failed conversation can still contain edits that reached disk.

**Changes** opens the project’s version history. Choose a request to see its original wording, result, checks and changed files. Choose any two saved versions and **Run side by side**. Both sides start from independent working copies using the normal project runner. Websites and browser games share a display size. Databases show live tables and rows. Native games use their display and console programs show output. Unavailable targets report their launch state. Comparisons open expanded. Use **Fit page width** for normal reading, **Fit whole page** for a visual overview, or give either version the full width. Use **Slide to compare** when both versions have a browser preview. Drag the divider across a single aligned view, click the Reveal slider, or use its arrow keys, Home and End. **Scroll together** follows the same relative position side by side. In the sliding view it aligns both previews at the same distance from the top. **Stop comparison** releases both runtimes.

The history list distinguishes requests with saved edits, questions with no file change, and the original capture. With six or more entries, **Find a request** searches the entire local history, including entries beyond the visible page. Arrow keys move focus through the matching entries. The working-folder indicator identifies the saved version whose files match. The selected request keeps its identity when you change the comparison pair.

The assistant’s formatted report opens with its first passage. **Read full report** expands longer replies. Local references become links to saved file differences only when the path is present in this request’s own version pair. Links can open another page of the file list. **Back to changed files** returns focus to that file, including a supporting file. The added, edited, and removed counts cover the complete pair across all pages and update when the comparison direction changes.

**Active version** marks a preview whose captured files match your working folder. Restore is available on the other side. When comparing two historical versions, choose the one to restore using the shared control. Equivalent snapshots can match the same working files. Review the affected paths and confirm **Restore working folder**. TraceCode saves the current working files first and records the result as another version. You can restore the saved checkpoint if you change your mind. A new edit after the review requires a fresh confirmation. Save an open editor draft before restoring.

When a text comparison includes multiple sections of edits, **Edit locations** maps removed and added lines onto the full length of each file. Select a mark, choose a section by its line numbers, or use **Go to edit** to focus the code. This works for saved versions and current working files.

Choose **Mark reviewed** to record the exact version you checked. When you reopen the project, the coding desk brings back its latest result awaiting review. **Ask for an adjustment** prepares another request in the current working folder and carries the earlier request and version into its brief. Use **Inspect current working files** for the live file diff and **Try feature again** for a recorded interaction.

Each project has a local SQLite version store keyed to its folder. It saves the opening capture, changes at request boundaries, and checkpoints taken during review. Identical file contents are stored once across versions. Existing snapshot exclusions apply to credentials, version-control directories, installed dependencies and unsafe links. Test screenshots and other supporting files stay inspectable. A request with no file changes points to its starting version. Edits outside a request and edits during overlapping requests are labelled accordingly. Timing identifies the interval in which a change appeared. It cannot identify the author of concurrent writes. Earlier TraceCode requests with no retained snapshot are listed as such.

![Two independently running desktop versions of the Orbital survey project](version-comparison.png)

## Accounts

Sign-in and billing belong to the installed provider. Existing CLI sign-ins work in the conversation. Login and sign-in status use the official CLI commands. TraceCode stores the preferred client name. Account credentials remain under the official client’s management. Each provider determines supported plans, usage limits, workspace approval policies, configuration and regional availability. [OpenAI Codex authentication](https://developers.openai.com/codex/auth) · [Claude Code authentication](https://code.claude.com/docs/en/authentication) · [Anthropic guidance for platforms running the official client](https://code.claude.com/docs/en/legal-and-compliance)

## What reaches the assistant

The packet includes the task, measured or observed evidence where available, and source excerpts with file paths and line numbers. TraceCode automatically budgets the initial source according to the request. You can inspect the exact brief in **Request details**. The assistant can read other relevant project files through its scoped tools.

| Starting point    | Evidence TraceCode can supply                                                                                                                                              |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Interaction       | Recorded operations and source anchors with matching capture and checkout digests. Imported code is labeled separately.                                                    |
| Operation         | The operation, its observed parent, and immediate children with available source positions.                                                                                |
| Source or scene   | The selected line and its enclosing JavaScript or TypeScript declaration, or a numbered window for other languages.                                                        |
| Database relation | Catalog column types, declared keys and a matched definition line where the project includes recognizable SQL. Database row samples are excluded from the catalog summary. |

For a long line with a reported column, the packet reserves space around each selected position before using spare bytes for surrounding code. Nearby positions can share one excerpt. Column ranges use one-based UTF-16 positions and an exclusive end. The selection MCP tool `read_selection_source` accepts `column`, `endColumn` and `maxBytes` and returns `structuredContent.next` when another page is available. Reuse the same file and revision with that cursor. Each page checks the source digest. A line-only observation can still be retrieved by paging when its whole line exceeds the inline budget.

For JavaScript and TypeScript, the compiler resolves local relative imports, named aliases and re-exports. A bounded traversal follows referenced declarations up to two hops. It retains import bindings and coalesces overlapping ranges. Direct locations receive space before supporting declarations. Further lines are available on demand. Dynamic dispatch, external packages, path aliases and unsupported language semantics can leave gaps.

The compiler runs in a worker with limits of 64 parsed modules, 6 MiB of static input, 384 initial locations and 20 seconds per analysis. A matching digest establishes that a source file still matches the captured revision. TraceCode withholds stale excerpts and asks for a fresh capture when a checked file changes before handoff. For previously recorded traces, a checkout match without a runtime digest is labeled separately.

Each chat turn opens a private, authenticated local connection for project tools. The installed client starts in a disposable directory. The temporary files and tool connection are released when the reply finishes, the project closes, or the app exits.

## Build and verify

From the source folder on Windows x64, run `npm ci`, then `npm run desktop`. The host build uses the Windows .NET Framework compiler and the pinned Microsoft WebView2 SDK. The builder reuses the local NuGet package when available. The portable release uses the upstream SHA-256-verified Windows Node 24.12.0 executable, its license, production dependencies and the compiled WebView2 host. Each coding client is installed separately.

| Command                   | What it exercises                                                                                                                                          |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run check`           | Source formatting, SDK types and unit/integration tests, including real stdio MCP and editor conflicts                                                     |
| `npm run build:desktop`   | Compiles the native executable and copies its WebView2 runtime loader                                                                                      |
| `npm run test:desktop`    | Drives the native WebView2 window through selection, a real edit, a conflict, and schema inspection                                                        |
| `npm run test:chat`       | Both installed clients, actual tool calls, permission decisions, file edits and attachments against a loopback model with throwaway profiles               |
| `npm run test:providers`  | Sends a synthetic fixture through both installed CLIs to a loopback model endpoint and checks edit or permission outcomes. Uses throwaway client profiles. |
| `npm run bench:selection` | Measures the packet for a 400-file generated project and verifies it selects the three relevant files                                                      |
| `npm run dist:desktop`    | Builds the Windows ZIP and npm tarball under `output/package` and exercises the packaged pseudoterminal                                                    |

The portable includes the verified native host and Node runtime. Set `TRACECODE_CHAT_JOURNEY` to `codex` or `claude` when running the native desktop smoke test to exercise a complete conversation. Set `TRACECODE_TEST_EXE` to test an extracted portable. The native bridge is confined to the top-level Studio document. Project previews run on separate origins. [WebView2 security guidance](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/security)

## How TraceCode places a focused edit

Line numbers belong to the exact revision the assistant saw. When the file has changed, TraceCode uses Myers’ shortest-edit distance to bound a second comparison. Forward and backward costs identify each line that must map to the same position in every minimum insertion/deletion alignment. A replacement also requires its lines to remain consecutive. An insertion needs an intact boundary. Conflicting matches or an exceeded computation budget ask the assistant to reread the relevant lines. The stale-file check supports up to 128 inserted or deleted lines, 100,000 lines per revision, and two million alignment cells. Edits against a current, verified revision bypass alignment. [Myers, An O(ND) difference algorithm and its variations](https://doi.org/10.1007/BF01840446)

TraceCode keeps byte hashes from successful file saves. Version history checks the first input against the starting version, each successive input against the preceding output, and the last output against the finished version. The request’s exact version pair provides the basis for the file labels. Older requests remain readable. If an application target was never chosen, reviewing a reply opens the saved differences. **Run side by side** remains available.

## Context measurement

The focused-edit assessment changes one line in a 900-line fixture. A whole-file write uses 26,890 bytes of JSON arguments, and the equivalent line edit uses 115. Prompt context, tool definitions, tool results, model output, retries and billing are separate measurements. Run `npm run assess:actions` to reproduce the measurement and conflict checks.

The included benchmark has 400 TypeScript files, 397 of them unrelated to the selected function. In the measured fixture the three relevant files produced a 471-byte, nine-line source packet from 2,254,046 bytes of project text. Using the o200k_base tokenizer, the packet measured **114 tokens**. Reading every file and its path measured **637,245 tokens**. This comparison measures supplied source context. Actual account usage also includes the client’s instructions, tools, conversation, reasoning and output. An assistant that finds the right files independently can already use far less than a full-repository read.

For the tokenizer measurement set `TRACECODE_TOKENIZER` to the file URL of the o200k_base module in gpt-tokenizer 4.1.2. Production packet building and the ordinary benchmark use no tokenizer or model.

Side-by-side comparison restores the application selected for the original request when that identity was recorded. If a version lacks that application, choose a target on that side.

### Source retrieval assessment

Search pages use a private text capture and resume inside a file. Starting a fresh search checks for changes to files and directories. The last two views can serve continuations. Each turn retains up to 512 page positions and 4,096 occurrence references. Source text is bounded to 2 MiB per file. Long-line excerpts use one-based UTF-16 columns and exclusive end positions. The worker uses content-keyed trigram filters to rule out impossible matches, then checks the literal itself. A filter collision costs an extra check. [Trigram indexing for code search](https://swtch.com/~rsc/regexp/regexp4.html)

Run `npm run assess:retrieval` for a deterministic 51-file fixture. It checks positions against an independent exhaustive search. It reports cold and warm worker file reads separately from capture and filesystem metadata checks. Repeated occurrences within an already shown excerpt refer back to its result number. Reply history stores only explicitly cited excerpts, up to 32 references or 64 KiB per turn. Search copies and match references are released when the turn ends.
