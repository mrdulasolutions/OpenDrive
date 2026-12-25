# Desktop Mounting, Tray Companion & Go CLI

## Open in Finder

On macOS 13 or later, [download OpenDrive for Mac](https://github.com/mrdulasolutions/OpenDrive/releases/download/mac-v1.0.0/OpenDrive-Mac.zip), unzip it, move the app to Applications, and open it once. The same download works on Intel and Apple silicon.

Sign in to the HTTPS web console with a workspace key. Click **Open in Finder** in the file list. For read-only access choose **Mount drive → View only** first. Your browser may ask to open OpenDrive. On a self-hosted server, check the server address when the app asks for permission.

The drive opens under **Locations**. Eject it there to disconnect. If your Mac hides network volumes, use **Go → Computer** in Finder. Opening an already mounted drive reuses it. Eject before switching access modes.

Each single-use link expires after two minutes. The app exchanges it for a drive-scoped pass that lasts up to 12 hours and follows the workspace's sandbox file protections. The workspace key stays in the console. On eject the app asks the server to revoke the pass. Click **Open in Finder** again to reconnect. The CLI remains optional.

### Build the Mac app

With Xcode and Go installed, run `bash cli/macos/build.sh`. For distribution set `SIGN_IDENTITY` to the Developer ID Application identity and `NOTARY_PROFILE` to the Keychain profile for Apple's notary service. Optionally set `OPENDRIVE_ORIGIN` to an HTTPS origin trusted by that distribution. The script builds a universal app, verifies both architectures and creates a distribution ZIP after notarization.

The single-binary Go CLI (`cli/`) provides native local mounting with **zero kernel drivers** (no macFUSE on macOS, no WinFsp on Windows), a menu-bar/system-tray companion with an offline write queue, a local stdio MCP server, and full command-line control.

## Install or update the CLI

With Go 1.22 or later, run this from any directory.

```sh
go install github.com/mrdulasolutions/OpenDrive/cli/cmd/opendrive@latest
```

On macOS or Linux, use `command -v opendrive` to check which copy your shell runs. If it finds an older build or no command, put Go's binary directory first on your `PATH` for this terminal session.

```sh
gobin="$(go env GOBIN)"
export PATH="${gobin:-$(go env GOPATH)/bin}:$PATH"
opendrive --help
```

## Building the Binary

```bash
cd cli
# macOS / Linux
go build -o ./bin/opendrive ./cmd/opendrive

# Windows (amd64)
GOOS=windows GOARCH=amd64 go build -o ./bin/opendrive.exe ./cmd/opendrive
```

## Native Local Mounting (No Kernel Drivers)

- **macOS & Linux**: Runs an in-process loopback **NFSv3** server (`127.0.0.1`) backed by a content-addressed `sha256` lazy chunked disk cache (256 KiB chunks, 10 GiB default LRU), incremental event delta sync, RAM-virtualized macOS Finder metadata (`._*`, `.DS_Store`), and coalesced/serialized chunked write buffering (preventing macOS Finder Error `-36` on multi-chunk binary copies like `.docx` or `.pdf`).
- **Windows 10 & 11 (Home & Pro)**: Runs an in-process loopback **WebDAV** server (`golang.org/x/net/webdav`) mounted directly via Windows' built-in WebClient MiniRedirector (`O:\`).

```bash
# Sign in once (saved to ~/.config/opendrive/config.json)
opendrive auth login --url https://your-opendrive.workers.dev --key "od_key_..."

# macOS / Linux (keep this terminal open while using the drive)
opendrive mount default --at ~/OpenDrive/Shared --open
# To disconnect, press Ctrl+C or run this in a second terminal
opendrive unmount ~/OpenDrive/Shared

# Windows
opendrive.exe mount default --at O: --open
# Optional 1-line PowerShell pin to Quick access:
(New-Object -ComObject Shell.Application).Namespace("O:\").Self.InvokeVerb("pintohome")
opendrive.exe unmount O:
```

> **Tip** · For Windows and Linux, **Mount drive** includes CLI setup instructions.

## Menu-Bar / System-Tray Companion & Offline Write Queue

```bash
# Start companion status popover (http://127.0.0.1:47890) with background sync & offline write queue
opendrive tray --drive default --at ~/OpenDrive/Shared --open

# Auto-mount and launch on login (writes macOS LaunchAgent, Windows Startup .bat, or Linux .desktop)
opendrive tray install-autostart --drive default --at ~/OpenDrive/Shared
```

Writes made while offline are persisted in `~/.config/opendrive/offline-queue.json` and automatically replayed with their original `expected_revision` on reconnect so the server cleanly 3-way merges changes.

## CLI Command Reference

```bash
# Files, glob, grep, semantic search, outline & revisions
opendrive file list
opendrive file write docs/spec.md --content "# Spec\nLine 2"
opendrive file write video.mp4 --from ./local-video.mp4   # Auto-streams >12 MB via R2 multipart
opendrive file read docs/spec.md --view markdown
opendrive file edit docs/spec.md --old "Line 2" --new "Updated" --expected-revision 1
opendrive file revisions docs/spec.md
opendrive glob "docs/**/*.md"
opendrive grep "OpenDrive" --glob "**/*.md"
opendrive search "refund policy"
opendrive orient "pricing"
opendrive find "netAuth"
opendrive outline docs/spec.md

# Snapshots, leases & Cloudflare Artifacts
opendrive snapshot create --name "Before agent run"
opendrive snapshot list
opendrive snapshot restore <snapshot-id>
opendrive lease acquire docs/spec.md --intent "Editing" --ttl 120
opendrive lease list
opendrive lease release docs/spec.md
opendrive artifacts list
opendrive artifacts create my-repo --drive default
opendrive artifacts fork my-repo --title "Agent refactor"

# Temporary passes & security lockdown
opendrive sandbox-token create --drive default --folder drafts --access read_write --ttl 3600
opendrive key rotate <key-id>
opendrive security lockdown --drive default
```
