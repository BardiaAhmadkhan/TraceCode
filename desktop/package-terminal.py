"""Build an offline macOS terminal distribution from a pinned desktop bundle and a TraceCode checkout."""
import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import posixpath
import runpy
import stat
import subprocess
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parent.parent
VERIFY = runpy.run_path(str(ROOT / "desktop/verify-macos.py"))
SURFACE = ("bin", "lib", "sdk", "web", "examples", "docs", "package.json", "package-lock.json", "README.md", "LICENSE")
RESOURCES = "TraceCode.app/Contents/Resources/"
EDITION = "TraceCode Terminal/"
LAUNCH = b'#!/bin/sh\nset -eu\nbase=$(CDPATH= cd -P "$(/usr/bin/dirname "$0")" && pwd)\nexec "$base/runtime/node" "$base/workbench/bin/tracecode.js" "$@"\n'


def require(condition, message):
    if not condition:
        raise ValueError(message)


def checksum(stream):
    digest = hashlib.sha256()
    while block := stream.read(512 * 1024):
        digest.update(block)
    return digest.hexdigest()


def build(base, base_hash, arch, out):
    with base.open("rb") as stream:
        require(checksum(stream) == base_hash.lower(), "Desktop archive SHA-256 differs from the trusted receipt.")
    version = json.loads((ROOT / "package.json").read_bytes())["version"]
    name = f"TraceCode-{version}-macos-{arch}-terminal.zip"
    out.mkdir(parents=True, exist_ok=True)
    final = out / name
    require(not final.exists(), "The output already exists.")
    expected, links, signed = {}, {}, {}
    source_names = subprocess.check_output(
        ["git", "--no-optional-locks", "ls-files", "-z", "--", *SURFACE], cwd=ROOT
    ).decode("utf-8").split("\0")
    require("bin/tracecode.js" in source_names and "lib/server.js" in source_names, "A full TraceCode checkout is required.")

    with tempfile.TemporaryDirectory(prefix=".tracecode-terminal-", dir=out) as scratch:
        folder = Path(scratch)
        artifact = folder / name
        with zipfile.ZipFile(base) as previous, zipfile.ZipFile(artifact, "x") as target:
            lock = json.loads(previous.read(RESOURCES + "workbench/package-lock.json"))
            old = lock["version"]
            lock["version"] = lock["packages"][""]["version"] = version
            require(lock == json.loads((ROOT / "package-lock.json").read_bytes()), "The runtime dependency locks differ.")

            def add(relative, mode, data):
                p = PurePosixPath(relative)
                require(not p.is_absolute() and ".." not in p.parts and "\\" not in relative and relative not in expected, "Invalid or repeated archive member.")
                member = zipfile.ZipInfo(EDITION + relative)
                member.create_system = 3
                member.external_attr = mode << 16
                target.writestr(member, data, compress_type=zipfile.ZIP_DEFLATED, compresslevel=4)
                expected[relative] = (mode, hashlib.sha256(data).hexdigest())

            for member in previous.infolist():
                if member.is_dir() or not member.filename.startswith(RESOURCES):
                    continue
                relative = member.filename[len(RESOURCES):]
                if not relative.startswith(("runtime/", "workbench/node_modules/")):
                    continue
                mode = member.external_attr >> 16
                data = previous.read(member)
                if relative == "workbench/node_modules/.package-lock.json":
                    installed = json.loads(data)
                    require(installed["version"] == old, "Installed dependency metadata differs.")
                    installed["version"] = version
                    data = (json.dumps(installed, ensure_ascii=False, indent=2) + "\n").encode()
                if stat.S_ISLNK(mode):
                    links[relative] = data.decode()
                elif data[:4] in {VERIFY["THIN"], *VERIFY["FAT"]}:
                    temporary = folder / "native"
                    temporary.write_bytes(data)
                    _, pages, _, _ = VERIFY["verify_binary"](temporary, arch, {})
                    signed[relative] = pages
                    temporary.unlink()
                add(relative, mode, data)

            for relative in sorted(filter(None, source_names)):
                local = ROOT / relative
                require(local.is_file() and not local.is_symlink() and local.resolve().is_relative_to(ROOT), "Unexpected checkout entry.")
                mode = 0o755 if relative.startswith("bin/") else 0o644
                add("workbench/" + relative, stat.S_IFREG | mode, local.read_bytes())
            add("tracecode", stat.S_IFREG | 0o755, LAUNCH)
            readme = (
                f"TraceCode {version} for macOS {arch}\n\n"
                "Open Terminal in this folder. Run ./tracecode --version to check the installation. "
                'Use ./tracecode plan --project "/path/to/project" to inspect a project. '
                "Run ./tracecode studio to open Project Studio in your browser. Control-C stops the server. "
                "This edition bundles Node and its dependencies. The native Electron desktop is distributed separately.\n"
            )
            add("README.txt", stat.S_IFREG | 0o644, readme.encode())
        require("runtime/node" in signed and any(n.endswith("/pty.node") for n in signed) and any(n.endswith("/spawn-helper") for n in signed), "Required native executables are missing.")
        require(expected["runtime/node"][0] & 0o111, "Node lacks executable permission.")
        for relative, link in links.items():
            resolved = posixpath.normpath(posixpath.join(posixpath.dirname(relative), link))
            require(not posixpath.isabs(link) and not resolved.startswith("../") and (resolved in expected or any(n.startswith(resolved + "/") for n in expected)), "Link leaves the package or points to a missing entry.")
        with zipfile.ZipFile(artifact) as checked:
            require(len(checked.infolist()) == len(expected), "Archive inventory differs.")
            for member in checked.infolist():
                mode, digest = expected[member.filename.removeprefix(EDITION)]
                with checked.open(member) as stream:
                    require(member.external_attr >> 16 == mode and checksum(stream) == digest, "Archive readback failed.")
        with artifact.open("rb") as src:
            final_hash = checksum(src)
        # The staging directory lives on the output volume. Publish the completed
        # archive atomically and preserve a concurrently published release.
        os.link(artifact, final)
    return {"archive": name, "sha256": final_hash, "verifiedFiles": len(expected), "verifiedNativeCodePages": sum(signed.values()), "binaries": len(signed), "checkedSymlinks": len(links), "baselineSha256": base_hash.lower(), "nativeExecution": False}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", type=Path, required=True, help="Qualified macOS desktop development ZIP")
    parser.add_argument("--base-sha256", required=True, help="Expected digest from its trusted release receipt")
    parser.add_argument("--arch", choices=("x64", "arm64"), required=True)
    parser.add_argument("--out", type=Path, required=True)
    options = parser.parse_args()
    print(json.dumps(build(options.base, options.base_sha256, options.arch, options.out), indent=2))
