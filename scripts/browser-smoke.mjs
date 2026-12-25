// Run only against a fresh, local Wrangler database. See docs/SELF-HOSTING.md.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { webConnector } from "./web-connector.mjs";

const base = new URL(process.env.OPENDRIVE_URL || "http://localhost:8787");
assert.ok(["localhost", "127.0.0.1"].includes(base.hostname));
base.hostname = "localhost"; // Local WebAuthn relying party
const status = await fetch(new URL("/v1/status", base));
assert.equal((await status.json()).bootstrapped, false, "Start a fresh local test instance");
const browser = await chromium.launch({ executablePath: process.env.QA_CHROMIUM });
const errors = [];
const visited = [];
const button = (p, name) => p.getByRole("button", { name, exact: true }).first();

async function device(transport, mobile = false) {
  const context = await browser.newContext(mobile ?
    { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : {});
  context.setDefaultTimeout(10000);
  const page = await context.newPage();
  page.on("pageerror", (err) => errors.push(err.name));
  page.on("websocket", (ws) => visited.push(ws.url()));
  page.on("request", (req) => visited.push(req.url()));
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", { options: {
    protocol: "ctap2", transport, hasResidentKey: true, hasUserVerification: true,
    isUserVerified: true, automaticPresenceSimulation: true,
  }});
  await page.goto(base.origin);
  return page;
}

async function settings(page) {
  if (await button(page, "Open navigation menu").isVisible()) await button(page, "Open navigation menu").click();
  await button(page, "Settings").click();
  await button(page, "Passkeys").click();
  await page.getByRole("heading", { name: "Your passkeys" }).waitFor();
}
async function addPasskey(page, name) {
  await page.getByPlaceholder("My Mac or spare YubiKey").fill(name);
  await button(page, "Add passkey").click();
  await page.getByText("Passkey added.", {exact: false}).waitFor();
}
async function logout(page) {
  if (await button(page, "Open navigation menu").isVisible()) await button(page, "Open navigation menu").click();
  await button(page, "Sign out").click();
  await button(page, "Sign in with a passkey").waitFor();
}
async function checkDownload(page, expected) {
  const [download] = await Promise.all([page.waitForEvent("download"),button(page, "Download file").click()]);
  assert.equal(await readFile(await download.path(), "utf8"), expected);
  assert.equal(download.suggestedFilename(), "roadmap.md");
}

try {
  const page = await device("usb");
  await button(page, "Create my drive").click();
  await page.getByTitle("Connected live").waitFor({state:"attached"});
  const createFolder = async (tab,name) => {
    await button(tab,"New folder").click();
    await tab.getByLabel("Folder name",{exact:true}).fill(name);
    await button(tab,"Create folder").click();
    await tab.getByRole("dialog").waitFor({state:"hidden"});
  };
  const folderRow = (tab,name) => tab.locator(".file-row").filter({has:tab.getByText(name,{exact:true})});
  const peer = await page.context().newPage();
  await peer.goto(base.origin);
  await peer.getByTitle("Connected live").waitFor({state:"attached"});
  await createFolder(page,"Projects");
  await folderRow(peer,"Projects").waitFor();
  await folderRow(page,"Projects").click();
  await createFolder(page,"Reports/2026");
  await folderRow(page,"Reports").click();
  await folderRow(page,"2026").click();
  await page.getByText("This folder is empty").waitFor();
  await button(page,"Rename folder").click();
  await page.getByLabel("Folder name",{exact:true}).fill("Archive");
  await button(page,"Rename").click();
  await button(page,"Archive").waitFor();
  await peer.reload();
  for (const name of ["Projects","Reports","Archive"]) await folderRow(peer,name).click();
  await button(peer,"Delete empty folder").click();
  await button(peer,"Delete folder").click();
  await button(page,"Archive").waitFor({state:"hidden"});
  await peer.getByTitle("Mount on Mac, Windows, or Linux").click();
  await button(peer,"macOS").click();
  const remember = peer.getByRole("checkbox",{name:"Reconnect at login on this Mac"});
  assert.equal(await remember.isChecked(), false);
  await remember.check();
  await peer.getByText(/Access lasts until you forget/).waitFor();
  await button(peer,"View only").click();
  assert.equal(await remember.isChecked(), false);
  console.log("PASS Finder login is optional and resets on access changes");
  await peer.close();
  await page.locator(".breadcrumbs .crumb").first().click();
  await page.locator('input[placeholder="Filter file names…"]').fill("Reports");
  await folderRow(page,"Projects/Reports").click();
  await button(page,"Reports").waitFor();
  await page.locator(".breadcrumbs .crumb").first().click();
  console.log("PASS live folders, nested paths, rename, reload, delete and search");
  await button(page, "New file").click();
  await page.getByPlaceholder("notes/ideas.md").fill("roadmap.md");
  await button(page, "Create file").click();
  await button(page, "Edit").click();
  const content = "# Roadmap\n\n## Launch goals\n\nShip a safe drive.\n";
  await page.locator("textarea.doc-textarea:not([readonly])").fill(content);
  await button(page, "Save").click();
  await page.getByText("Saved · v2", {exact: true}).waitFor();
  await button(page, "Outline").click();
  await page.getByRole("button", {name: /Launch goals/}).waitFor();
  await button(page, "Fuzzy").click();
  await page.getByPlaceholder(/Fuzzy find/).fill("rdmp");
  await page.getByText(/Fuzzy finder .*1 match/).waitFor();
  await page.locator("button.file-row").filter({hasText:"roadmap.md"}).first().click();
  await checkDownload(page, content);
  await button(page, "New file").click();
  await page.getByPlaceholder("notes/ideas.md").fill("roadmap.md");
  await button(page, "Create file").click();
  await page.getByText(/That file already exists/).waitFor();
  await button(page, "Cancel").click();
  await checkDownload(page, content);
  console.log("PASS create, edit, outline, fuzzy search, download, duplicate-name protection");

  await settings(page);
  const [card] = await Promise.all([page.waitForEvent("download"),button(page, "Save recovery card (.txt)").click()]);
  await addPasskey(page, "Test USB");
  await logout(page);
  await page.getByRole("checkbox", { name: /Keep me signed/ }).check();
  await button(page, "Sign in with a passkey").click();
  await page.getByTitle("Connected live").waitFor({state:"attached"});
  await page.locator("button.file-row").filter({hasText:"roadmap.md"}).first().click();
  await checkDownload(page, content);
  await webConnector(page, base, button);
  const second = await page.context().newPage();
  await second.goto(base.origin);
  await button(second, "Settings").waitFor();
  await logout(page);
  await button(second, "Sign in with a passkey").waitFor();
  await second.reload();
  await button(second, "Sign in with a passkey").waitFor();
  console.log("PASS USB sign-in, session download, sign-out in two tabs");

  const phone = await device("internal", true);
  await phone.locator("input[type=file]").setInputFiles(await card.path());
  await button(phone, "Open navigation menu").waitFor();
  await createFolder(phone,"Phone files");
  await folderRow(phone,"Phone files").click();
  await createFolder(phone,"Notes");
  await folderRow(phone,"Notes").waitFor();
  await settings(phone);
  await addPasskey(phone, "Phone");
  await logout(phone);
  await button(phone,"Sign in with a passkey").click();
  await button(phone, "Open navigation menu").waitFor();
  await button(phone, "Open navigation menu").click();
  await button(phone, "Connect AI").click();
  await button(phone, "Grok").click();
  await button(phone, "No time limit").click();
  const cardWidth = await phone.locator(".connect-ai-page").evaluate(el => el.scrollWidth - el.clientWidth);
  assert.ok(cardWidth <= 1, "Web app setup must fit a phone screen");
  await button(phone, "Manage access →").click();
  await button(phone, "No time limit").click();
  await phone.getByPlaceholder("e.g. research-bot").fill("Mobile review");
  await button(phone, "Create pass with no time limit").click();
  await button(phone, "Copy secret").waitFor();
  const mobilePass = phone.locator(".list-row").filter({hasText:"Mobile review"});
  await mobilePass.getByText(/No time limit/).waitFor();
  await mobilePass.getByRole("button",{name:"Turn off"}).click();
  await mobilePass.getByText("Turned off").waitFor();
  assert.equal(await button(phone, "Copy secret").count(), 0);
  await button(phone, "Create timed pass").waitFor();
  console.log("PASS mobile recovery, platform passkey, web apps and pass settings");

  await page.locator("input[type=file]").setInputFiles(await card.path());
  await settings(page);
  for (const label of ["Test USB", "Phone"]) {
    page.once("dialog", dialog => dialog.accept());
    await button(page, "Remove " + label).click();
    await button(page, "Remove " + label).waitFor({state: "detached"});
  }
  await button(page, "New file").click();
  await page.getByPlaceholder("notes/ideas.md").fill("after-removal.md");
  await button(page, "Create file").click();
  await button(phone, "Sign in with a passkey").waitFor();
  await logout(page);
  await button(page, "Sign in with a passkey").click();
  await page.getByRole("alert").waitFor();
  assert.equal(visited.some(url => /od_(key|sbx|session)_/.test(url)), false);
  assert.deepEqual(errors, []);
  console.log("PASS remote removal, deleted credential refused, clean browser URLs");
} finally {
  await browser.close();
}
