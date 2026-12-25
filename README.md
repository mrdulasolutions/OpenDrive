![OpenDrive — One drive for your team and your AI agents.](docs/assets/opendrive-social.jpg)

# OpenDrive — a shared drive for AI agents

**OpenDrive is a self-hosted, open-source alternative to [FlashDrive](https://flashdrive.com/).** Run it in your own Cloudflare account. Mount it on your computer and connect cloud agents over MCP. Your whole team works from the same files.

Ask Claude Code on your Mac to sort a week of bug reports into `bugs.md`. Ask Codex in a cloud sandbox to read that file and write `test-plan.md`. Your teammate opens the plan in Finder and adds a test you both missed.

**The files outlast the chat.** Even after the sandbox shuts down, the next agent you connect can pick up where you left off.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mrdulasolutions/OpenDrive)

[Try a handoff](#try-a-handoff) · [Connect an agent](docs/AI-AGENTS.md) · [Download for Mac](https://github.com/mrdulasolutions/OpenDrive/releases/latest/download/OpenDrive-Mac.zip) · [Set up your own drive](docs/SELF-HOSTING.md)

## How to connect

| Where you work | How to use the drive |
| --- | --- |
| **In a web chat** | Open **Connect AI → Web apps**. Choose [ChatGPT, Claude, Grok or another app](docs/AI-AGENTS.md#web-apps). Pick the files it can use and approve the connection in OpenDrive. |
| **On your computer** | Mount OpenDrive on Mac, Windows, or Linux. Open files in your usual apps. A local agent can work in that same folder. |
| **In the cloud** | Use MCP (Model Context Protocol) to let an agent search, read, and edit files from its own workspace, called a sandbox. It needs no desktop app. |
| **In a script** | Use the [command line](docs/DESKTOP-AND-CLI.md), [Python](docs/AI-AGENTS.md#zero-dependency-python-sdk-sync--async), or the web API. One job can save results for the next job to read. |
| **In a browser** | Use the web app to browse files, invite people, connect agents, and review changes. |

## Who is it for?

- **If you work with several agents**, keep your notes, plans, and instructions in one place. Switch models without pasting the last chat into the next one.
- **If you run jobs in the cloud**, let each job write to the same project folder. Your files stay there when the cloud machines shut down.
- **If you work on a team**, save a new price list or project brief once. Your teammates and their agents can all read the update.

## What happens when two agents edit the same file?

One agent fixes the title of a report while another adds a section. If both start from the same saved version, OpenDrive can merge edits to different lines of text. If they change the same line in different ways, it saves a conflict copy so you can compare both edits.

## What else can you do?

| What you can do | How it works |
| --- | --- |
| Organize a drive | Click **New folder** or create folders in Finder. Even empty folders sync with [OpenDrive for Mac 1.1.1 or later](docs/DESKTOP-AND-CLI.md#folders-and-subfolders). |
| Follow work as it happens | See live changes in the web app. Open **Activity** to see who saved what. Connected drives pick up changes as they sync. |
| Read part of a large file | The desktop drive fetches data in chunks as apps read it. An agent can also ask for just a few lines of text. |
| Find an answer | Search by name or by words inside files. Agents can read text from PDFs, Word files, slides, and spreadsheets. |
| Set limits for each agent | Give one agent permission to edit a folder and another permission to read it. Choose a time limit or **No time limit**. Turn off access anytime. |
| Review or undo work | Compare past versions, set rules for edits, or take a snapshot of the drive before a big job. Deleted files stay in the trash for an hour by default. |
| Work on code | With Cloudflare Artifacts, an agent can work in its own Git copy. Check its changes in **Agent PRs** before you merge them. |

[See the agent tools](docs/AI-AGENTS.md) · [Set folder rules](docs/SECURITY-AND-ADMIN.md) · [See how edits merge](docs/ARCHITECTURE.md#concurrency--data-safety)

## Try a handoff

Ask one agent to write an invite. Change the plan yourself. Then ask a second agent to check the first agent’s work. You can also use two fresh chats in the same tool.

### 1. Start a drive

If you already have a drive, skip to step 2. To host your own, you’ll need GitHub and a Cloudflare account with R2 storage turned on.

1. Click **Deploy to Cloudflare** above. Open the link Cloudflare gives you.
2. Name your team, workspace, and first drive. Click **Create my drive**.
3. Save your recovery card in a password manager. Anyone with the card can sign in as you.

<details>
<summary><strong>Set up a passkey or recover access</strong></summary>

Go to **Settings → Passkeys → Add passkey**. Follow the prompt to use Touch ID, a phone, or a FIDO2 security key like a YubiKey.

Lost a device? Choose **Use recovery card (.txt)** on the same site. In **Settings → Passkeys**, remove the lost key and add a new one. If an admin replaces your workspace key, save a fresh card and add your passkeys again.

On a shared computer, leave **Keep me signed in** off. Click **Sign out** when you finish. This signs you out across browser tabs. Finder stays connected.

</details>

### 2. Ask the first agent to write a file

Open **Connect AI**. Pick **Web apps** for a chat in your browser or **Developer tools** for an editor or terminal. Choose **Read & edit** and enter `Launch` under **Limit to one folder**.

For a web app, copy the server URL into its connector settings. Review the request in OpenDrive and click **Allow access**. For a coding tool, click **Mint pass & fill setup** and follow its steps.

> Write a short invite for our trail map launch on May 9 at 10 a.m. at the visitor center. Save it to `Launch/invite.md` on OpenDrive.

Open the [sample invite](docs/examples/launch/invite.md) to see what the file might look like.

### 3. Change the plan

Your team needs one more week. In the web app, click **New file**, enter `Launch/team-notes.md`, and click **Create file**. Choose **Edit**, paste the [meeting notes](docs/examples/launch/team-notes.md), and click **Save**.

### 4. Ask a second agent to check the work

Connect the second agent to the same drive and folder. This time, choose **Read only**. Start a fresh chat and give it just this prompt.

> On OpenDrive, compare the invite with the team notes in `Launch`. What needs to change? Show me the line you would fix.

<details>
<summary><strong>Check the result</strong></summary>

The new date is **May 16**. The time and place stay the same. The second agent can spot the change even though it never saw the first chat.

```diff
- Join us on May 9 at 10 a.m. at the visitor center.
+ Join us on May 16 at 10 a.m. at the visitor center.
```

Fix the date in the web app or on your mounted drive and save the invite. Ask the second agent to read the files again. This time the dates should match.

</details>

## Open the drive on your computer

**Mac** · [Download OpenDrive](https://github.com/mrdulasolutions/OpenDrive/releases/latest/download/OpenDrive-Mac.zip) and open the app once. Click **Open in Finder** in the web app. Look under **Locations** for your drive. Want it back after a restart? In **Mount drive**, turn on **Reconnect at login on this Mac** before you connect. OpenDrive 1.2 or later keeps that drive’s pass in Keychain. Use the menu bar to open the web app, reconnect or eject a drive, or check for updates.

**Windows and Linux** · Open **Mount drive** in the web app and pick your system. See the [desktop guide](docs/DESKTOP-AND-CLI.md) for more setup options.

## Run your own copy

You control the code, the files, and who can use them. OpenDrive is an independent project under the [Apache 2.0 license](LICENSE). Cloudflare may charge for [storage](https://developers.cloudflare.com/r2/pricing/) and [running the app](https://developers.cloudflare.com/workers/platform/pricing/).

If you connected a GitHub fork to Cloudflare, choose **Sync fork → Update branch** on your fork to update your web app. The Mac app updates on its own.

[Run it locally](docs/SELF-HOSTING.md#3-local-development) · [How it works](docs/ARCHITECTURE.md) · [Report a bug](https://github.com/mrdulasolutions/OpenDrive/issues/new)

<details>
<summary><strong>Where to start in the code</strong></summary>

| If you want to… | Start here |
| --- | --- |
| Add a tool for agents | [MCP tools](worker/src/mcp.ts) and [agent setup](web/src/components/ConnectAI.tsx) |
| Change the web app | [Web interface](web/src) |
| Work on file access | [Server routes](worker/src/routes) and [permission checks](worker/src/auth.ts) |
| Build the Mac app | [Mac source](cli/cmd/opendrive-mac) and [build guide](docs/DESKTOP-AND-CLI.md#build-and-release-the-mac-app) |
| Write a Python script | [Python library](sdk/python) and [examples](docs/AI-AGENTS.md) |

</details>

## License

Copyright 2026 MR Dula Enterprise, LLC d/b/a Carolina SI/AI

Licensed under the [Apache License, Version 2.0](LICENSE). See [NOTICE](NOTICE) for attribution.
