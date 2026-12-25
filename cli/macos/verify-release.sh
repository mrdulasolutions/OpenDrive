#!/bin/bash
# Check both signatures, the download URL and the build users will install.
set -euo pipefail
cd "$(dirname "$0")/.."
tools="$1/bin"
release="$2"
account=$(plutil -extract CFBundleIdentifier raw macos/Info.plist)
[[ "$("$tools/generate_keys" --account "$account" -p)" == "$(plutil -extract SUPublicEDKey raw macos/Info.plist)" ]] ||
  { echo "Unexpected update signing key." >&2; exit 1; }
"$tools/sign_update" --account "$account" --verify "$release/appcast.xml"
signature=$(python3 - "$release" <<'PY'
import pathlib, plistlib, sys, xml.etree.ElementTree as ET, zipfile
directory = pathlib.Path(sys.argv[1])
feed = ET.parse(directory / "appcast.xml")
archive = directory / "OpenDrive-Mac.zip"
expected = plistlib.loads(pathlib.Path("macos/Info.plist").read_bytes())
ns = "{http://www.andymatuschak.org/xml-namespaces/sparkle}"
channel = feed.find("channel")
[item] = channel.findall("item")
[enclosure] = item.findall("enclosure")
with zipfile.ZipFile(archive) as z:
    info = plistlib.loads(z.read("OpenDrive.app/Contents/Info.plist"))
    for name in ("LICENSE", "NOTICE"):
        if z.read("OpenDrive.app/Contents/Resources/" + name) != pathlib.Path("..", name).read_bytes():
            sys.exit("Unexpected " + name + " in distribution")
version = info["CFBundleShortVersionString"]
if (info != expected or
    channel.findtext(ns + "bundleIdentifier") != info["CFBundleIdentifier"] or
    item.findtext(ns + "version") != info["CFBundleVersion"] or
    item.findtext(ns + "shortVersionString") != version or
    item.findtext(ns + "minimumSystemVersion") != info["LSMinimumSystemVersion"] or
    enclosure.get("url") != f"https://github.com/mrdulasolutions/OpenDrive/releases/download/mac-v{version}/OpenDrive-Mac.zip" or
    int(enclosure.get("length")) != archive.stat().st_size):
    sys.exit("Update metadata does not match the built app")
print(enclosure.attrib[ns + "edSignature"])
PY
)
"$tools/sign_update" --account "$account" --verify "$release/OpenDrive-Mac.zip" "$signature"
shasum -a 256 "$release/OpenDrive-Mac.zip" "$release/appcast.xml"
