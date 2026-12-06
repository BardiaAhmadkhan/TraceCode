"""Build an Installer.app product from a previously signed, verified TraceCode.app."""
import argparse
import errno
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET

HERE = Path(__file__).resolve().parent
IDENTIFIER = "org.tracecode.desktop.install"
def run(*args):
    subprocess.run([str(arg) for arg in args], check=True)

def build(app, arch, dest, release):
    native = sys.platform == "darwin"
    app = app.resolve()
    bundle = plistlib.loads((app / "Contents/Info.plist").read_bytes())
    version = json.loads((app / "Contents/Resources/workbench/package.json").read_text())["version"]
    receipt_version = bundle["CFBundleVersion"]
    if app.name != "TraceCode.app" or not (app / "Contents/Resources/workbench/lib/installation/installed.json").is_file():
        raise ValueError("A full desktop bundle with its setup service is required.")
    run(sys.executable, HERE.parent / "verify-macos.py", app, arch, version)
    for helper in (app / "Contents/Frameworks").glob("TraceCode Helper*.app"):
        info = plistlib.loads((helper / "Contents/Info.plist").read_bytes())
        if info.get("CFBundleShortVersionString") != bundle["CFBundleShortVersionString"] or info.get("CFBundleVersion") != receipt_version:
            raise ValueError("A bundled desktop helper has a different release version: " + helper.name)
    installer = os.environ.get("TRACECODE_INSTALLER_IDENTITY", "")
    profile = os.environ.get("TRACECODE_NOTARY_PROFILE", "")
    if release:
        if not native or not installer.startswith("Developer ID Installer: ") or not profile:
            raise ValueError("Public distribution needs macOS, a Developer ID Installer and a notary profile.")
        run("/usr/bin/codesign", "--verify", "--deep", "--strict", app)
        run("/usr/sbin/spctl", "--assess", "--type", "execute", app)
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".tracecode-product-", dir=dest.parent) as work:
        stage = Path(work)
        component = stage / "Desktop.pkg"
        xml = ET.Element("installer-gui-script", {"minSpecVersion":"2"})
        ET.SubElement(xml, "title").text = "TraceCode"
        ET.SubElement(xml,"options", {"customize":"never","require-scripts":"false","hostArchitectures":{"x64":"x86_64","arm64":"arm64"}[arch]})
        ET.SubElement(xml,"domains", {"enable_localSystem":"true","enable_currentUserHome":"false","enable_anywhere":"false"})
        ET.SubElement(ET.SubElement(xml,"volume-check"),"allowed-os-versions").append(ET.Element("os-version",{"min":"13.5"}))
        for name in ("welcome","conclusion"):
            ET.SubElement(xml,name, {"file":name+".html","mime-type":"text/html"})
        ET.SubElement(ET.SubElement(xml,"choices-outline"),"line",{"choice":"desktop"})
        ET.SubElement(ET.SubElement(xml,"choice",{"id":"desktop","visible":"false"}),"pkg-ref",{"id":IDENTIFIER})
        ET.SubElement(xml,"pkg-ref",{"id":IDENTIFIER,"version":receipt_version,"onConclusion":"none"}).text="Desktop.pkg"
        desc=stage/"Distribution.xml"
        ET.ElementTree(xml).write(desc,encoding="utf-8",xml_declaration=True)
        product=stage/"TraceCode.pkg"
        if native:
            # Relocation disabled so an archived or previously mounted copy cannot become the destination.
            tree=stage/"root";tree.mkdir()
            run("/usr/bin/ditto",app,tree/app.name)
            components=stage/"components.plist"
            run("/usr/bin/pkgbuild","--analyze","--root",tree,components)
            rules=plistlib.loads(components.read_bytes())
            for rule in rules: rule["BundleIsRelocatable"]=False
            components.write_bytes(plistlib.dumps(rules))
            run("/usr/bin/pkgbuild","--root",tree,"--component-plist",components,"--install-location","/Applications","--identifier",IDENTIFIER,"--version",receipt_version,component)
            sign=["--sign",installer,"--timestamp"] if release else []
            run("/usr/bin/productbuild","--distribution",desc,"--package-path",stage,"--resources",HERE/"mac-resources",*sign,product)
            if release:
                run("/usr/bin/xcrun","notarytool","submit",product,"--keychain-profile",profile,"--wait")
                run("/usr/bin/xcrun","stapler","staple",product)
                run("/usr/bin/xcrun","stapler","validate",product)
                run("/usr/sbin/pkgutil","--check-signature",product)
                run("/usr/sbin/spctl","--assess","--type","install",product)
        else:
            tool=shutil.which("macospkg")
            if not tool: raise ValueError("Install macospkg to cross-build a development product.")
            # Only this specific bundle belongs in the installation root.
            tree=stage/"root";tree.mkdir()
            def link_or_copy(source, target):
                try: return os.link(source, target)
                except OSError as error:
                    if error.errno != errno.EXDEV: raise
                    return shutil.copy2(source, target)
            shutil.copytree(app,tree/app.name,symlinks=True,copy_function=link_or_copy)
            run(tool,"build",tree,component,"--identifier",IDENTIFIER,"--version",receipt_version,"--install-location","/Applications")
            run(tool,"product",product,"--distribution",desc,"--package-path",stage,"--resources",HERE/"mac-resources")
        os.replace(product,dest)

if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("app",type=Path);parser.add_argument("arch",choices=["arm64","x64"])
    parser.add_argument("dest",type=Path);parser.add_argument("--release",action="store_true")
    opts=parser.parse_args()
    build(opts.app,opts.arch,opts.dest.resolve(),opts.release)
