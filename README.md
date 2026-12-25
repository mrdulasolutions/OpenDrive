![OpenDrive — One drive for your team and your AI agents.](docs/assets/opendrive-social.jpg)

# Give your AI agent a folder for an hour

**OpenDrive is an open-source cloud drive for teams that work with AI agents like Codex and Claude Code.** You host it in your own Cloudflare account and choose which files each agent can read or edit.

When your team moves a launch date, your agent can find the old date in your drafts and suggest a correction. It can read the latest plan right where your team saved it, so you can skip the extra uploads.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mrdulasolutions/OpenDrive)

[Try a sample task](#try-it-with-two-files) · [Connect an agent](docs/AI-AGENTS.md) · [Download for Mac](https://github.com/mrdulasolutions/OpenDrive/releases/latest/download/OpenDrive-Mac.zip) · [Read the setup guide](docs/SELF-HOSTING.md)

## Who is OpenDrive for?

| If you… | Here’s a job for your agent |
| --- | --- |
| Run a small team | Turn this week’s meeting notes into a list of tasks, with a name and a deadline for each one. |
| Write or do research | Compare a draft with your sources and flag each claim that needs more proof. |
| Build software | Find every file that uses an old name and prepare a set of changes for review. |
| Work with several agents | Have one agent write a plan and another check it against the same project brief. |

## Try it with two files

A park team is about to send an invitation for the launch of a new trail map. See if your agent can catch the mistake before the invitation goes out.

### 1. Create your drive

You’ll need a GitHub account and a Cloudflare account with R2 file storage turned on.

1. Click **Deploy to Cloudflare** above and follow the steps to set up your copy.
2. Open the link Cloudflare gives you, then name your team, workspace, and first drive.
3. Click **Create my drive** and save your recovery card in a password manager. Anyone with this card can sign in as you.
4. Open **Settings → Passkeys → Add passkey**. Follow the prompt to use Touch ID, a phone, or a FIDO2 security key like a YubiKey. Next time, choose **Sign in with a passkey**.

**Lost your device?** Choose **Use recovery card (.txt)** on the same site. Go to **Settings → Passkeys** to remove the lost key and add a new one. If an admin replaces your workspace key, save a new card and add your passkeys again.

**Using a shared computer?** Leave **Keep me signed in** off. Click **Sign out** when you finish. This closes your session across browser tabs. Finder stays connected.

### 2. Add the sample files

1. Click **New file**, enter `Launch/team-notes.md`, and choose **Create file**. OpenDrive creates the `Launch` folder for you.
2. Select **Edit**, paste the text from the [team notes](docs/examples/launch/team-notes.md), and click **Save**.
3. Repeat those steps with `Launch/invite.md` and the [sample invitation](docs/examples/launch/invite.md).

### 3. Connect your agent

Open **Connect AI**, pick your tool, and choose **Safe pass**. Select **Read only**, set the time limit to **1h**, and enter `Launch` under **Limit to one folder**.

Click **Mint pass & fill setup** and follow the instructions for your tool. Once it connects, ask your agent to compare the two files.

> Read the files in my Launch folder. Which date did the team pick, and does the invite match? Name each file and suggest one sentence I can use to fix the invite.

<details>
<summary><strong>See the answer and check your agent’s work</strong></summary>

The team moved the launch to **May 16** in `team-notes.md`, but `invite.md` still says **May 9**. The time and place stayed the same.

```diff
- Join us on May 9 at 10 a.m. at the visitor center.
+ Join us on May 16 at 10 a.m. at the visitor center.
```

With a read-only pass, the agent can suggest this edit but cannot change either file.

</details>

## How agents work with your team

OpenDrive uses the **Model Context Protocol (MCP)**, a common way for AI tools to work with other apps. An agent can search for a phrase, read the lines around it, and save a new draft when you allow edits.

| What you want to do | How OpenDrive helps |
| --- | --- |
| Find a fact | Search by file name or by words inside a file. Agents can also read text from PDFs, Word documents, slides, and spreadsheets. |
| Hand off a task | Leave a note on the **Blackboard** for the next agent, or open **Activity** to see who changed a file. |
| Check edits before they go live | Set an approval rule for a folder. Open **Reviews & diffs** to compare the old and new lines before you accept or reject a change. |
| Try a code change | With Cloudflare Artifacts, an agent can work in a separate Git copy. You can review its changes in **Agent PRs** before you merge them into your drive. |

[Explore the agent tools and Python examples](docs/AI-AGENTS.md) · [Learn how to set folder rules](docs/SECURITY-AND-ADMIN.md)

## What you control

- **Choose when access ends.** Give each agent a separate pass for 1, 4, or 12 hours. You can cancel a pass early without changing your workspace key. Even with permission to edit, agents using a pass cannot change instruction files like `AGENTS.md`.
- **Undo a mistake.** Compare past versions of a file or take a snapshot so you can restore the whole drive after a big change. By default, you have one hour to restore a file from **Recently deleted**.
- **Share with a client.** Send a link that expires, or let a client upload files without seeing the rest of your drive.
- **Plan your hosting costs.** Your Cloudflare bill depends on how much you store and how often you use the drive. Check the [storage rates](https://developers.cloudflare.com/r2/pricing/) and [app hosting plans](https://developers.cloudflare.com/workers/platform/pricing/) before you start.

## Open your files on your computer

**Mac** · [Download OpenDrive](https://github.com/mrdulasolutions/OpenDrive/releases/latest/download/OpenDrive-Mac.zip) and open the app once. Click **Open in Finder** in the web app to see your drive under **Locations**. The Mac app checks for updates each day and waits until you eject all drives before it restarts.

**Windows and Linux** · Open **Mount drive** in the web app and pick your system. The [desktop guide](docs/DESKTOP-AND-CLI.md) also covers the command line.

## Run your own copy

Your web app updates separately from the Mac app. If you connected a GitHub fork to Cloudflare, choose **Sync fork → Update branch** on your fork to get the latest changes. Cloudflare then builds and publishes your copy.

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
