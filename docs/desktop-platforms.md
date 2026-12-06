# Desktop platforms

TraceCode uses the same Studio, source index, reasoning worker, revision history, safety policy and assistant handoff on each platform. The Windows shell uses WebView2. The macOS and Linux shells open Studio in a sandboxed Electron window and start a separate copy of the same pinned Node runtime. The app and inference provider have separate lifecycles. Signing in uses the installed provider client. An ordinary browser Studio has a smaller privilege surface.

## Install TraceCode

Open the [desktop installer](installation.md) for a guided installation on Windows, macOS or Debian-family Linux. The portable and developer formats below are also available.

## Packages

| Platform                                     | Artifact and normal launch                                                                                                                                                                                                       | Local runtime requirements                                                                                                                                    |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Windows x64                                  | Extract the Windows ZIP and open TraceCode.exe.                                                                                                                                                                                  | WebView2 and the bundled Node runtime.                                                                                                                        |
| macOS 13.5 or later, Apple silicon and Intel | Choose the matching macos-arm64 or macos-x64 package. A native distribution DMG contains TraceCode.app and an Applications shortcut. Open the copy in Applications. A development ZIP contains the app bundle for local testing. | A public download needs a Developer ID signature, Apple notarization and a passing Gatekeeper assessment. A development signature establishes file integrity. |
| Debian-family Linux x64 and ARM64            | Install the matching local .deb with the system software installer or `sudo apt install ./TraceCode-0.1.0-linux-x64-Setup.deb`. Launch **TraceCode** from Applications or run `tracecode-desktop` as your normal desktop user.   | A graphical session, a working Chromium process sandbox and the libraries declared by the package. APT installs FFmpeg for compatible media copies.           |

The macOS development packages built on Linux carry ad-hoc code signatures. A locally built Mac archive cannot establish that Finder, Gatekeeper, the folder dialog, Keychain or the application window worked on macOS. The [verification record](verification.md) identifies which checks ran on each host.

The Electron desktop window can display a bundled startup page as the sidecar starts. This page has no project bridge or network content. A ready Studio can replace it immediately. The Windows host draws its startup surface before WebView2 is available and reports the transition to Project Studio at sidecar readiness.

Project source stays in its chosen location. Application data lives in `~/Library/Application Support/TraceCode` on macOS and `$XDG_DATA_HOME/TraceCode` or `~/.local/share/TraceCode` on Linux. The embedded profile lives below that directory. A second launch focuses the open workspace. Closing it checks for unsaved source edits and shuts down the sidecar. The sidecar also handles loss of the parent pipe. Studio releases project-owned previews, assistant sessions and sandbox leases through its usual cleanup path.

## Assistants, sandbox and media

The folder button uses the desktop system dialog. Canceling leaves the current project and draft in place. A folder moved or removed before capture receives the same unavailable-folder message in the desktop and browser. The packaged Node directory is available to assistant launchers that use a Node shebang. GUI launches also search standard user, Homebrew and Docker Desktop tool locations. Install and sign in to an official client through **Assistants**. Model, account and provider availability depend on that client.

Static previews and embedded databases work locally. Container-backed projects need a working local Linux container engine and an antivirus scanner. On macOS start Docker Desktop, Colima or OrbStack with its Docker-compatible CLI. On Linux start Docker Engine or a compatible local user socket and grant your regular account appropriate access. Install ClamAV and update the signatures with freshclam. Failure to scan blocks execution. The launcher targets explicit local sockets. [Project execution and security checks](project-studio.md)

The source viewer first uses the embedded browser decoder. For supported containers requiring conversion, Linux uses FFmpeg and macOS uses installed FFmpeg or system image and video tools. Input type, image dimensions, output size, cancellation and timeout are checked. A failed codec reports a local preview error. Original files and captured versions remain available.

## macOS terminal edition

The Apple silicon and Intel terminal ZIPs include the matching Node runtime, native terminal binding and workbench. Extract the matching ZIP, open Terminal in the extracted **TraceCode Terminal** folder and run `./tracecode plan --project "/path/to/project"`. Run `./tracecode studio` for the browser workbench. Native desktop features use the separately built Electron application.

Maintainers can build this edition on a local machine with Git, Python 3.10 or later, a reviewed checkout, a previously qualified macOS desktop development ZIP and its independently recorded SHA-256. Run `python3 desktop/package-terminal.py --base PATH --base-sha256 DIGEST --arch arm64 --out output/package` (use `x64` for Intel). The builder checks the production dependency lock, validates the packaged Mach-O code pages and CPU architecture, preserves executable and symlink metadata, and reads back the output. Native launch and system trust require a macOS machine.

## Build and verify locally

Use Node 24.12.0 and npm from the source checkout. The packaging tools have their own lockfile. The packager verifies the SHA-256 of the upstream Node and Electron archives before use. Bundles include the matching PTY add-on. Native build hosts verify it by starting a real terminal subprocess. The Linux ARM64 cross-build checks the target Node and compiled add-on under QEMU.

```sh
npm ci
npm run build:desktop
npm run desktop
npm run dist:desktop
```

A macOS build uses the Xcode command-line tools and Python 3. A Debian build uses a compiler, Python, GNU tar with xz, gzip and dpkg-deb. When building a Debian ARM64 package on x64, install the aarch64 GNU C++ cross compiler and qemu-user. A POSIX filesystem that preserves symbolic links is required. An x64 Linux host can build both Mac development archives with Info-ZIP, Python 3 and rcodesign installed. Pass `-- --target=darwin-arm64` or `-- --target=darwin-x64` to the distribution command. The Mac package checker validates Mach-O architecture, code-page digests, resource seals, framework links, dynamic-library paths, minimum deployment versions and executable modes. Native Apple tool checks remain a separate gate.

For a distribution release on a Mac, provision the release owner's Developer ID Application identity and a Keychain notary profile. Set `TRACECODE_SIGN_IDENTITY` and `TRACECODE_NOTARY_PROFILE`, then explicitly run `npm run dist:desktop -- --release`. That option signs and submits the app and DMG to Apple, staples the tickets and checks the local assessment. Development builds do not submit these artifacts.

To check an installed Mac or Linux desktop, open a sample project, choose an item in the preview, record a short workflow and ask a connected assistant a question. The native folder dialog uses the system picker without an automation permission. Container-backed projects need a working local engine and scanner, and closing the app should release the project sandbox. Record what you ran in the [release verification](verification.md).

For a clean local macOS test machine, Apple provides a Virtualization framework sample for Apple silicon. Its macOS license describes which Apple-branded hosts qualify for development and test VMs. [Apple virtualization sample](https://developer.apple.com/documentation/virtualization/running-macos-in-a-virtual-machine-on-apple-silicon) · [macOS license, section 2B(iii)](https://www.apple.com/legal/sla/docs/macOSTahoe.pdf)
