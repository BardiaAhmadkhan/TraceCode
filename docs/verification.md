# Release verification

This page records the checks that ran for each release, on which platform, and what they cover. A result appears here only for a check that actually ran.

## 0.1.0 release verification

### Source checks

All source checks ran on Windows x64 with Node.js 24.12.0 and Microsoft Edge 158.

| Check                        | Result                                                                                                                                                                    |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run check`              | Formatting, type check and 532 unit tests passed, with 1 skipped. Includes the documentation checks.                                                                      |
| `npm run test:browser`       | Workbench, browser instrumentation, the React and Vite fixture and the cross-origin collector passed.                                                                     |
| `npm run test:studio`        | Project Studio journeys passed without the container-backed workflows.                                                                                                    |
| `npm run test:project-pages` | App pages discovery, cookie sign-in, CSRF, hash and state-only views, source picking, the return from the session window to the coding desk and session isolation passed. |
| `npm run test:page-sandbox`  | Sandboxed Python sign-in, onboarding and a role denial passed.                                                                                                            |
| `npm run test:desktop`       | The native Windows desktop passed the account chooser, click to source, catalog, checkout edit, concurrent save protection, refresh and accessibility journeys.           |
| `npm run test:package`       | A clean production install of `tracecode-workbench-0.1.0.tgz` loaded the four SDK entry points, CLI, workbench, Studio catalog and analysis worker.                       |

### Packages

The Windows ZIP, Windows Setup EXE and npm tarball were built from source on Windows x64. The Debian and macOS packages reuse the verified native runtime, Electron and terminal components of the previous desktop build and replace the application files and the desktop host. Every Debian package member and every macOS bundle member was read back and compared after packaging, and the macOS builder rejected a deliberately modified resource. `TraceCode-0.1.0-SHA256SUMS.txt` lists the checksum of each download.

### Installation and launch

| Download                              | What ran                                                                                                                                                                          | Result                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Windows Setup and ZIP                 | On Windows 11 x64, Setup was built from the release payload under a separate test identity, installed for the current user and removed.                                           | Every installed file matched the ZIP and the command-line tool reported 0.1.0. The native desktop journey passed against the installed program. Removal left an unrelated user file in place.                                                                                                                                                                                                                                          |
| Linux x64 `.deb`                      | In fresh Debian 12, Ubuntu 22.04 and Ubuntu 24.04 containers, `apt install` installed the package. A normal user then ran TraceCode on a virtual X display with a window manager. | APT resolved every dependency. On each system the native desktop journey that runs on Windows passed, and Studio's pages ran inside Chromium's sandbox, including the setuid helper path on Ubuntu 24.04. Keyboard and mouse-wheel zoom, returning to the front from a minimized or covered window, the desktop entry, the window class and the `tracecode` command worked. `apt remove` removed the program and kept the user's data. |
| Linux ARM64 `.deb`                    | On Debian 12, Ubuntu 22.04 and Ubuntu 24.04, APT resolved the ARM64 package. Its runtime ran under user-mode QEMU.                                                                | Every ARM64 dependency resolved. The bundled ARM64 Node.js ran the command-line tool and opened a pseudoterminal.                                                                                                                                                                                                                                                                                                                      |
| macOS `.pkg`, Apple silicon and Intel | The packages were inspected on Linux.                                                                                                                                             | XAR checksums, install location, processor type and the macOS 13.5 minimum were verified. All 17 executables in each edition carry intact ad hoc signatures and target macOS 13.5. Sealed resources and library links were verified, and a modified member was rejected.                                                                                                                                                               |

### Not covered

- Container-backed Studio workflows (`TRACECODE_TEST_ENGINE=1`) and `npm run test:runtimes` were not part of this run.
- The macOS packages were not installed or opened on a Mac, and Gatekeeper was not assessed. The ARM64 desktop window was not opened on ARM hardware. The Linux checks used a virtual X display rather than a full GNOME or KDE session on Wayland. SmartScreen reputation was not checked. The Windows and macOS installers are not publisher-signed.
- Two optional desktop journeys, `TRACECODE_ASSISTANTS=after` and `TRACECODE_CHAT_JOURNEY=codex`, stop at known steps and are tracked as open issues.
