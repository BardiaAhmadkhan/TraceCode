"""Verify the packaged architectures, executable permissions, code pages and resource seals locally.

This checks bytes in a distribution artifact. macOS launch, Developer ID trust
and notarization are independently checked by the native release workflow.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import sys
import posixpath
import shutil
import stat
import struct
import tempfile
import unicodedata
import zipfile


def require(condition, message):
    if not condition:
        raise ValueError(message)


def u32(data, at, endian=">"):
    return struct.unpack_from(endian + "I", data, at)[0]


def digest(algo, data):
    return hashlib.new(algo, data).digest()


CPU = {"x64": 0x01000007, "arm64": 0x0100000C}
THIN = b"\xcf\xfa\xed\xfe"
FAT = {b"\xca\xfe\xba\xbe", b"\xca\xfe\xba\xbf"}


def slices(data):
    magic = bytes(data[:4])
    if magic == THIN:
        return [data]
    require(magic in FAT, "Unsupported Mach-O header")
    wide = magic == b"\xca\xfe\xba\xbf"
    result = []
    for i in range(u32(data, 4)):
        at = 8 + i * (32 if wide else 20)
        start, size = struct.unpack_from(">QQ" if wide else ">II", data, at + 8)
        require(start + size <= len(data) and size > 32, "Invalid universal binary slice")
        result.append(data[start:start + size])
    return result


def check_directory(blob, binary, limit, extra):
    version, flags, hashes, ident, n_special, n_pages, bound = struct.unpack_from(">7I", blob, 8)
    length, kind, _, exponent = struct.unpack_from("4B", blob, 36)
    algorithm = {1: "sha1", 2: "sha256", 3: "sha256", 4: "sha384", 5: "sha512"}.get(kind)
    require(algorithm and length == (20 if kind == 3 else hashlib.new(algorithm).digest_size), "Unknown code hash")
    if version >= 0x20300 and not bound:
        bound = struct.unpack_from(">Q", blob, 56)[0]
    require(0 < bound <= limit and exponent <= 30, "Invalid signed extent")
    page = (1 << exponent) if exponent else bound
    require(n_pages == (bound + page - 1) // page, "Unexpected code-page count")
    require(hashes >= n_special * length and hashes + n_pages * length <= len(blob), "Missing signature slots")
    for index in range(n_pages):
        part = binary[index * page:min((index + 1) * page, bound)]
        start = hashes + index * length
        require(digest(algorithm, part)[:length] == blob[start:start + length], "Code page hash differs")
    for key, contents in extra.items():
        if key <= n_special:
            start = hashes - key * length
            require(digest(algorithm, contents)[:length] == blob[start:start + length], "Special signature slot differs: " + str(key))
    identifier = bytes(blob[ident:]).partition(b"\0")[0].decode()
    return digest(algorithm, blob)[:20], n_pages, flags, identifier


def verify_binary(file, arch, special):
    binary = memoryview(file.read_bytes())
    hashes = set()
    pages = 0
    arches = set()
    ids = set()
    target = None
    for part in slices(binary):
        require(bytes(part[:4]) == THIN, "Unexpected Mach-O slice")
        arches.add(u32(part, 4, "<"))
        at = 32
        signature = None
        deps, paths = [], []
        minimum = 0
        end = at + u32(part, 20, "<")
        require(end <= len(part), "Invalid Mach-O load commands")
        for _ in range(u32(part, 16, "<")):
            command, size = struct.unpack_from("<II", part, at)
            require(size >= 8 and at + size <= end, "Invalid load command size")
            if command == 0x1D:
                signature = struct.unpack_from("<II", part, at + 8)
            if command in (0x24, 0x32):
                if command == 0x32:
                    require(u32(part, at + 8, "<") == 1, "Mach-O built for another Apple platform")
                minimum = u32(part, at + (12 if command == 0x32 else 8), "<")
            if command in (0xC, 0x80000018, 0x8000001F, 0x80000023, 0x8000001C):
                name = u32(part, at + 8, "<")
                require(12 <= name < size, "Invalid Mach-O library name")
                value = bytes(part[at + name:at + size]).partition(b"\0")[0].decode()
                (paths if command == 0x8000001C else deps).append(value)
            at += size
        if u32(part, 4, "<") == CPU[arch]:
            require(minimum, "Missing macOS deployment target")
            target = (minimum, deps, paths, u32(part, 12, "<"))
        require(signature, "Missing code signature")
        offset, size = signature
        require(offset + size <= len(part), "Invalid embedded signature")
        sig = part[offset:offset + size]
        require(u32(sig, 0) == 0xFADE0CC0 and u32(sig, 4) <= len(sig), "Missing signature superblob")
        codes = []
        extra = dict(special)
        for i in range(u32(sig, 8)):
            slot, pos = struct.unpack_from(">II", sig, 12 + 8 * i)
            length = u32(sig, pos + 4)
            require(length >= 8 and pos + length <= len(sig), "Invalid signature component")
            blob = sig[pos:pos + length]
            if u32(blob, 0) == 0xFADE0C02:
                codes.append(blob)
            elif slot in (2, 5, 7):
                extra[slot] = blob
        require(codes, "Missing CodeDirectory")
        for code in codes:
            code_hash, count, _, identifier = check_directory(code, part, offset, extra)
            hashes.add(code_hash)
            pages += count
            ids.add(identifier)
    require(CPU[arch] in arches, "Required CPU slice missing")
    return hashes, pages, ids, target


def bundle_versions(version):
    match = re.fullmatch(r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc\.([1-9]\d{0,3}))?", version, re.ASCII)
    require(match, "Unsupported TraceCode release version")
    major, minor, patch, candidate = match.groups()
    # Apple uses numeric build versions. The final release follows all 9999 RC
    # numbers for its patch and precedes the first RC for the next patch.
    build = int(patch) * 10001 + (int(candidate) if candidate else 10000)
    return {"appVersion": ".".join((major, minor, patch)), "buildVersion": f"{major}.{minor}.{build}"}


def verify(app, arch, version):
    app = app.resolve(strict=True)
    root = app / "Contents"
    info = plistlib.loads((root / "Info.plist").read_bytes())
    require(info["CFBundleExecutable"] == "TraceCode" and info["CFBundleIdentifier"] == "org.tracecode.desktop", "Wrong application identity")
    expected = bundle_versions(version)
    require(info["CFBundleShortVersionString"] == expected["appVersion"], "Incorrect bundle version")
    accepted_builds = {expected["buildVersion"]}
    if version == expected["appVersion"]:
        # Older stable distributions used the release version as their build.
        accepted_builds.add(version)
    require(info.get("CFBundleVersion") in accepted_builds, "Incorrect build version")
    work = root / "Resources/workbench"
    require(json.loads((work / "package.json").read_text())["version"] == version, "Engine version differs")
    pty = work / "node_modules/node-pty/prebuilds" / ("darwin-" + arch)
    launchers = [root / "MacOS/TraceCode", root / "Resources/runtime/node", pty / "spawn-helper"]
    for exe in launchers:
        require(exe.stat().st_mode & stat.S_IXUSR, "Executable bit missing: " + str(exe))
    require((root / "Resources/app.asar").is_file(), "Desktop host missing")
    require((pty / "pty.node").is_file(), "Terminal binding missing")
    binaries, bundles, principals, specials = {}, [], {}, {}
    links = 0
    for folder, dirs, files in os.walk(app):
        directory = Path(folder)
        require(directory.stat().st_mode & stat.S_IXOTH, "Installed directory is inaccessible to other accounts: " + str(directory))
        for name in dirs + files:
            link = directory / name
            if link.is_symlink():
                require(not os.path.isabs(os.readlink(link)) and link.resolve(strict=True).is_relative_to(app), "Broken or external symlink: " + str(link))
                links += 1
        if directory.name == "_CodeSignature" and "CodeResources" in files:
            base = directory.parent
            plist = base / "Info.plist"
            if not plist.is_file():
                plist = base / "Resources/Info.plist"
            require(plist.is_file(), "Signed bundle has no Info.plist: " + str(base))
            descriptor = plistlib.loads(plist.read_bytes())
            executable = base / ("MacOS" if base.name == "Contents" else "") / descriptor["CFBundleExecutable"]
            specials[executable.resolve()] = {1: plist.read_bytes(), 3: (directory / "CodeResources").read_bytes()}
            bundle = base.parent if base.name == "Contents" else base
            principals[bundle.resolve()] = executable.resolve()
            if base.parent.name == "Versions" and (base.parent / "Current").resolve() == base.resolve():
                principals[base.parent.parent.resolve()] = executable.resolve()
            bundles.append((base, directory / "CodeResources"))
        for name in files:
            f = directory / name
            if f.is_symlink() or not f.is_file():
                continue
            with f.open("rb") as fd:
                magic = fd.read(4)
            if magic == THIN or magic in FAT:
                binaries[f.resolve()] = None
    pages = 0
    loaders = {}
    for f in binaries:
        try:
            hashes, count, ids, loaders[f] = verify_binary(f, arch, specials.get(f, {}))
        except Exception as error:
            raise ValueError(str(f.relative_to(app)) + ": " + str(error)) from error
        binaries[f] = hashes
        pages += count
        if f == launchers[0]:
            require(info["CFBundleIdentifier"] in ids, "Signed bundle identifier differs")
    def expand(value, loader, executable):
        if value.startswith("@loader_path/"):
            return loader.parent / value[len("@loader_path/"):]
        if value.startswith("@executable_path/"):
            return executable.parent / value[len("@executable_path/"):]
        return Path(value)

    version_parts = [int(p) for p in info["LSMinimumSystemVersion"].split(".")]
    version_parts += [0] * (3 - len(version_parts))
    declared = (version_parts[0] << 16) | (version_parts[1] << 8) | version_parts[2]
    require(declared >= max(v[0] for v in loaders.values()), "Bundle advertises an OS older than a packaged executable supports")
    resolved_edges = set()
    visited = set()

    def walk(loader, executable, inherited):
        identity = (loader, executable)
        if identity in visited:
            return
        visited.add(identity)
        _, dependencies, rpaths, _ = loaders[loader]
        search = [expand(p, loader, executable) for p in rpaths] + inherited
        for dep in dependencies:
            if dep.startswith(("/System/Library/", "/usr/lib/")):
                continue
            choices = [p / dep[len("@rpath/"):] for p in search] if dep.startswith("@rpath/") else [expand(dep, loader, executable)]
            dest = next((p.resolve() for p in choices if p.is_file() and p.resolve() in loaders), None)
            require(dest, "Unresolved packaged library for " + str(loader.relative_to(app)) + ": " + dep)
            resolved_edges.add((loader, dest))
            walk(dest, executable, search)

    for f, metadata in loaders.items():
        if metadata[3] == 2:
            walk(f, f, [])
    reached = {f for f, _ in visited}
    for f in loaders.keys() - reached:
        walk(f, launchers[0], [root / "Frameworks"])
    sealed = 0
    for directory, manifest in bundles:
        for name, entry in plistlib.loads(manifest.read_bytes())["files2"].items():
            f = directory / name
            require(not Path(name).is_absolute() and ".." not in Path(name).parts, "Invalid seal path")
            require(f.exists(), "Sealed resource missing: " + name)
            if isinstance(entry, bytes):
                require(digest("sha1", f.read_bytes()) == entry, "Resource hash differs: " + name)
            elif "symlink" in entry:
                require(f.is_symlink() and os.readlink(f) == entry["symlink"], "Sealed symlink differs: " + name)
            elif "cdhash" in entry:
                target = f.resolve()
                executable = principals.get(target) if target.is_dir() else target
                require(entry["cdhash"] in binaries.get(executable, set()), "Nested code hash differs: " + name)
            else:
                require("hash2" in entry or "hash" in entry, "Unknown resource seal: " + name)
                contents = f.read_bytes()
                for key, algo in (("hash2", "sha256"), ("hash", "sha1")):
                    if key in entry:
                        require(digest(algo, contents) == entry[key], "Resource hash differs: " + name)
            sealed += 1
    require(all(f.resolve() in binaries for f in launchers + [pty / "pty.node"]), "One or more required executables were not verified")
    require(len(bundles) >= 5 and sealed > 100 and links > 0, "Incomplete Electron application")
    return dict(arch=arch, version=version, binaries=len(binaries), signedPages=pages, sealedEntries=sealed, signedBundles=len(bundles), symlinks=links, packagedLibraryEdges=len(resolved_edges), minimumMacOS=info["LSMinimumSystemVersion"])


def verify_archive(archive, arch, version, tamper_test=False):
    # Validate archive structure before materializing links. macOS normally
    # treats case and canonically equivalent Unicode filenames as aliases.
    with tempfile.TemporaryDirectory(prefix="tracecode-mac-archive-") as directory, zipfile.ZipFile(archive) as package:
        base = Path(directory)
        entries, aliases, links = {}, set(), {}
        total = 0
        for member in package.infolist():
            name = member.filename.rstrip("/")
            parts = name.split("/")
            require(parts[0] == "TraceCode.app" and all(p and p not in (".", "..") and "\\" not in p for p in parts), "Unexpected archive path")
            canonical = unicodedata.normalize("NFD", name).casefold()
            require(canonical not in aliases, "Duplicate macOS archive path: " + name)
            aliases.add(canonical)
            mode = member.external_attr >> 16
            require(not mode & 0o7000 and (stat.S_ISDIR(mode) or stat.S_ISLNK(mode) or stat.S_ISREG(mode)), "Unsupported archive entry: " + name)
            total += member.file_size
            require(total <= 2 * 1024 ** 3 and len(entries) < 120000, "Archive exceeds package verification bounds")
            entries[name] = (member, mode)
            if stat.S_ISLNK(mode):
                require(member.file_size <= 4096, "Unexpected symlink length")
                target = package.read(member).decode()
                effective = posixpath.normpath(posixpath.join(posixpath.dirname(name), target))
                require(not posixpath.isabs(target) and effective.startswith("TraceCode.app/") and "\\" not in target, "External archive symlink: " + name)
                links[name] = target
        for name, (member, mode) in entries.items():
            file = base / name
            parent = posixpath.dirname(name)
            while parent:
                require(parent in entries and stat.S_ISDIR(entries[parent][1]), "Archive parent is not a directory")
                parent = posixpath.dirname(parent)
            if member.is_dir():
                file.mkdir(parents=True, exist_ok=True)
            elif name not in links:
                file.parent.mkdir(parents=True, exist_ok=True)
                with package.open(member) as src, file.open("xb") as dest:
                    shutil.copyfileobj(src, dest, 1024 * 1024)
            if name not in links:
                file.chmod(mode & 0o777)
        for name, target in links.items():
            (base / name).symlink_to(target)
        app = base / "TraceCode.app"
        record = verify(app, arch, version)
        if tamper_test:
            checked = app / "Contents/Resources/workbench/lib/server.js"
            with checked.open("ab") as dest:
                dest.write(b"\n// archive integrity test\n")
            try:
                verify(app, arch, version)
            except ValueError as error:
                require("Resource hash differs" in str(error), "Wrong tamper diagnostic")
            else:
                raise ValueError("Changed package content was accepted")
            record["changedResourceRejected"] = True
        return record


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--bundle-versions":
        print(json.dumps(bundle_versions(sys.argv[2])))
        sys.exit(0)
    parser = argparse.ArgumentParser()
    parser.add_argument("app", type=Path)
    parser.add_argument("arch", choices=CPU)
    parser.add_argument("version")
    parser.add_argument("--tamper-test", action="store_true")
    args = parser.parse_args()
    if args.app.is_file():
        result = verify_archive(args.app, args.arch, args.version, args.tamper_test)
    else:
        require(not args.tamper_test, "Tamper testing requires a disposable archive extraction")
        result = verify(args.app, args.arch, args.version)
    print(json.dumps(result))
