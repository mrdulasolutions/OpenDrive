# Desktop Mounting, Tray Companion & Go CLI

## Open in Finder

On macOS 13 or later, [download OpenDrive for Mac](https://github.com/mrdulasolutions/OpenDrive/releases/latest/download/OpenDrive-Mac.zip), unzip it, move the app to Applications, and open it once. The same download works on Intel and Apple silicon.

Sign in to the HTTPS web console with a passkey, recovery card, or workspace key. Click **Open in Finder** in the file list. For read-only access choose **Mount drive → View only** first. Your browser may ask to open OpenDrive. On a self-hosted server, check the server address when the app asks for permission.

The drive opens under **Locations**. Eject it there to disconnect. If your Mac hides network volumes, use **Go → Computer** in Finder. Opening an already mounted drive reuses it. Eject before switching access modes.

Each link works once and expires after two minutes. By default the app gets a temporary pass for one drive. It lasts up to 12 hours and ends on eject. The workspace key stays in the console. The CLI is optional.

### Reconnect after restarting your Mac

On your own Mac, install OpenDrive 1.2 or later. In the web app, choose **Mount drive**, select a drive and its access level, then turn on **Reconnect at login on this Mac**. Click **Open in Finder**. Repeat for each drive. Eject a temporary mount first if you want to save it. Leave the box off on shared Macs.

The app saves a separate pass for each drive in your login Keychain. It starts at login and restores those drives under **Locations** without opening extra windows. If Wi-Fi is still connecting, it tries again. If macOS needs approval, allow OpenDrive in **System Settings → General → Login Items**.

Use the drive icon in the menu bar to open the web app or a connected drive. **Eject** disconnects until you choose **Reconnect** or the app starts again. **Open at Login** controls whether the app starts when you sign in to your Mac. Turning it off keeps your saved drives available when you start the app yourself.

To stop saving a drive, eject it and choose **Forget** in the menu. You can also revoke the **Finder · Saved Mac** pass in the web app. A saved pass lasts until revoked. Signing out of the web app leaves it active. Losing access to the drive or revoking its issuing key also stops the pass from working.

### Folders and subfolders

In the web app, open a drive and click **New folder**. Type a name, or enter `Projects/Reports` to make two levels at once. Open a folder to create another inside it. You can rename a folder or remove an empty one. Files and uploads go into the folder you have open.

OpenDrive for Mac 1.1.1 and later syncs empty folders in both directions. In Finder, press **Shift–Command–N** inside the mounted drive and name the folder. Give other connected windows a few seconds to update. Self-hosted users should update the server before updating the app.

**Before ejecting an older mount**, check that the folders you want are visible in the web app. Older versions only kept empty folders in memory. Create any missing folders in the web app while you can still see their names in Finder.

The CLI can also create nested folders and list them.

```sh
opendrive folder create "Projects/Reports" --drive default
opendrive folder list --drive default
```

### Automatic Mac updates

Starting with version 1.1, OpenDrive checks GitHub for signed releases daily while running. Choose the drive icon in the menu bar to see your version, select **Check for Updates…**, or turn **Automatic Updates** off. The app waits for connections to finish and all of its drives to be ejected before restarting. If macOS asks for permission to install, follow its prompts.

If you use 1.0.x, eject your drives and quit the old helper in Activity Monitor. Replace OpenDrive in Applications with the latest download and open it once. You can then use **Open in Finder** as usual.

The official Mac app uses the same update feed for every workspace. The update check goes directly to GitHub without a workspace key or drive data. Self-hosting a workspace does not require building a custom Mac app.

### Build and release the Mac app

Run `bash cli/macos/build.sh` with Xcode, Python 3 and Go installed. The build verifies a pinned [Sparkle distribution](https://sparkle-project.org/documentation/), tests the update callbacks and produces a universal app. CI builds without production signing credentials.

For an official release on the signing Mac:

1. Increase both version fields in `cli/macos/Info.plist`. Push the tested code to main and confirm CI passes.
2. Set `SIGN_IDENTITY` to the Developer ID Application identity and `NOTARY_PROFILE` to the Apple notary Keychain profile. Set `OPENDRIVE_ORIGIN` to the trusted HTTPS workspace origin if applicable.
3. Run `bash cli/macos/build.sh`. The build notarizes and staples the app, then signs the ZIP and appcast with the Keychain account matching the bundle identifier. Keep the private key out of Git and CI. A different key cannot sign updates for existing installations.
4. Pass the printed release directory to `bash cli/macos/publish.sh <release-directory>`. This verifies the bundle, feed and ZIP before publishing them together as the latest GitHub release. Mark unrelated releases with `--latest=false` to keep the stable download and feed URLs working.

Anyone distributing a separate fork of the Mac app should choose their own bundle identifier, generate a new key with Sparkle's `generate_keys --account <bundle-id>` tool, set the public key and feed URL in the plist, and update the repository URLs in the release scripts and console.

## Command-line tools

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

# Start the queue companion at login. Use the Mac app above to mount a drive at login.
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
