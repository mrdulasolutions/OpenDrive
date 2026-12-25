#!/usr/bin/env node
/**
 * End-to-End Live Smoke Test for OpenDrive (http://127.0.0.1:8787)
 * Exercises: Auth, Files, Fuzzy Edit, 3-Way Merge, ?view=markdown, Outline,
 * Semantic Search, fff Orient/Find/Multi-Grep/Read-Batch/Changeset, Snapshots
 * & Rollback, Leases, Presence, @Comments, Blackboard, Secrets Guard, Shares &
 * Public Dropbox Upload, Cloudflare Artifacts Git Commit/Sync/Fork/Sandbox-Check,
 * Remote MCP (33 tools + Resources), and Audit Log CSV Export.
 */

const BASE = process.env.OPENDRIVE_URL || "http://127.0.0.1:8787";
let TOKEN = process.env.OPENDRIVE_API_KEY || "";

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`);
  }
}

async function req(method, path, body, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (TOKEN && !headers.Authorization && !path.startsWith("/s/")) {
    headers.Authorization = `Bearer ${TOKEN}`;
  }
  let payload;
  if (body !== undefined && typeof body !== "string" && !(body instanceof Uint8Array)) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  } else {
    payload = body;
  }
  const res = await fetch(`${BASE}${path}`, { method, headers, body: payload });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // plain text / CSV
  }
  return { status: res.status, json, text, headers: res.headers };
}

async function run() {
  const passed = [];
  const step = async (name, fn) => {
    const t0 = Date.now();
    await fn();
    passed.push(`${name} (${Date.now() - t0}ms)`);
    console.log(`  ✓ ${name} (${Date.now() - t0}ms)`);
  };

  console.log(`\nRunning OpenDrive E2E Smoke Test against ${BASE}\n`);

  // 0. Health + Bootstrap or use provided key
  await step("Health & Workspace Auth", async () => {
    const h = await req("GET", "/health");
    assert(h.status === 200 && h.json?.ok === true, "health endpoint failed");

    if (!TOKEN) {
      const st = await req("GET", "/v1/status");
      if (st.json?.bootstrapped === false) {
        const b = await req("POST", "/v1/bootstrap", {
          org_name: "Smoke Org",
          workspace_name: "Smoke Workspace",
          drive_name: "Shared",
        });
        assert(b.status === 201 && b.json?.api_key?.secret, "bootstrap failed");
        TOKEN = b.json.api_key.secret;
      } else {
        throw new Error("Instance already bootstrapped; pass OPENDRIVE_API_KEY env var.");
      }
    }
    const ws = await req("GET", "/v1/workspace");
    assert(ws.status === 200 && ws.json?.workspace?.id, `workspace failed: ${ws.status} ${ws.text}`);
  });

  // Create a dedicated throwaway test drive so we leave user's main drive spotless
  let driveId = "";
  let driveSlug = "";
  await step("Create Isolated Smoke Drive", async () => {
    const d = await req("POST", "/v1/drives", {
      name: `Smoke-${Date.now().toString(36)}`,
      description: "Automated E2E smoke test drive",
    });
    assert(d.status === 201 && d.json?.drive?.id, `create drive failed: ${d.status} ${d.text}`);
    driveId = d.json.drive.id;
    driveSlug = d.json.drive.slug;
  });

  let specDocId = "";
  await step("Create Text & CSV Files + ?view=markdown + Outline", async () => {
    const f1 = await req("POST", `/v1/drives/${driveId}/files`, {
      path: "policies/refund-policy.md",
      content: "# Refund Policy\n\n## Eligibility\nCustomers get a 30-day full refund.\n\n## Latency SLA\nTarget p99 latency is under 40ms.\n",
      summary: "initial policy",
    });
    assert(f1.status === 201 && f1.json?.file?.document_id, `write md failed: ${f1.text}`);
    specDocId = f1.json.file.document_id;

    const f2 = await req("POST", `/v1/drives/${driveId}/files`, {
      path: "data/metrics.csv",
      content: "service,p99_ms,status\nworker,18,ok\ndurable_object,6,ok\n",
      summary: "metrics csv",
    });
    assert(f2.status === 201, `write csv failed: ${f2.text}`);

    const mdView = await req("GET", `/v1/drives/${driveId}/files/${f2.json.file.document_id}/content?view=markdown`);
    assert(mdView.status === 200 && mdView.json?.markdown?.includes("| service | p99_ms | status |"), `csv markdown view failed: ${mdView.text}`);

    const outline = await req("GET", `/v1/drives/${driveId}/files/${specDocId}/outline`);
    assert(outline.status === 200 && outline.json?.outline?.symbols?.length >= 2, `outline failed: ${outline.text}`);
  });

  await step("Fuzzy-Resilient Edit + Visual Diff", async () => {
    // Slightly shifted whitespace edit heals cleanly via fuzzyReplaceText
    const e1 = await req("POST", `/v1/drives/${driveId}/files/${specDocId}/edit`, {
      old_text: "  Customers get a 30-day full refund.",
      new_text: "Customers receive a 30-day no-questions-asked refund.",
      expected_revision: 1,
      summary: "fuzzy edit",
    });
    assert(e1.status === 200 && e1.json?.file?.revision === 2, `fuzzy edit failed: ${e1.status} ${e1.text}`);

    const diff = await req("GET", `/v1/drives/${driveId}/files/${specDocId}/diff?from=1&to=2`);
    assert(diff.status === 200 && diff.json?.from_text !== diff.json?.to_text, `diff failed: ${diff.text}`);
  });

  await step("fff Speed Core: Orient + Fuzzy Find + Multi-Grep + Read-Batch + Atomic Changeset", async () => {
    const orient = await req("POST", `/v1/drives/${driveId}/orient`, {
      query: "rfndPol",
      symbols: ["Latency", "refund"],
    });
    assert(orient.status === 200 && Array.isArray(orient.json?.hot_files), `orient failed: ${orient.text}`);

    const find = await req("POST", `/v1/drives/${driveId}/find-files`, { query: "rfndPol" });
    assert(find.status === 200 && find.json?.files?.some((h) => h.path === "policies/refund-policy.md"), `fuzzy find failed: ${find.text}`);

    const mg = await req("POST", `/v1/drives/${driveId}/multi-grep`, {
      queries: ["30-day", "p99_ms"],
      max_tokens: 500,
    });
    assert(mg.status === 200 && mg.json?.matches?.length >= 2, `multi-grep failed: ${mg.text}`);

    const rb = await req("POST", `/v1/drives/${driveId}/files/read-batch`, {
      items: [
        { document_id: specDocId, start_line: 1, line_count: 4 },
        { document_id: "data/metrics.csv", start_line: 1, line_count: 5 },
      ],
      max_tokens: 400,
    });
    assert(rb.status === 200 && rb.json?.results?.length === 2, `read-batch failed: ${rb.text}`);

    const cs = await req("POST", `/v1/drives/${driveId}/files/changeset`, {
      summary: "atomic multi-file batch",
      operations: [
        { path: "src/app.ts", action: "write", content: "export function greet(name: string) {\n  return `Hi ${name}`;\n}\n" },
        { path: "README.md", action: "write", content: "# Smoke Drive\n\nEverything works!\n" },
      ],
    });
    assert(cs.status === 200 && cs.json?.applied === 2, `changeset failed: ${cs.text}`);
  });

  await step("Hybrid Semantic Search", async () => {
    const sem = await req("POST", `/v1/drives/${driveId}/files/semantic-search`, {
      query: "where is our refund policy",
    });
    assert(sem.status === 200 && sem.json?.results?.length >= 1, `semantic search failed: ${sem.text}`);
  });

  await step("Drive-Level Snapshot + Mutation + 1-Click Rollback", async () => {
    const snap = await req("POST", `/v1/drives/${driveId}/snapshots`, {
      name: "Before chaos",
      description: "Clean baseline",
    });
    assert(snap.status === 201 && snap.json?.snapshot?.id, `snapshot create failed: ${snap.text}`);

    // Mutate & create an extra file
    await req("POST", `/v1/drives/${driveId}/files`, {
      path: "oops-bad-agent.txt",
      content: "wrecked",
    });

    const restore = await req("POST", `/v1/drives/${driveId}/snapshots/${snap.json.snapshot.id}/restore`);
    assert(restore.status === 200 && restore.json?.restored === true && restore.json?.files_trashed >= 1, `snapshot restore failed: ${restore.text}`);
  });

  await step("Multiplayer: Advisory Leases, Presence, @Comments, Swarm Blackboard", async () => {
    const l1 = await req("POST", `/v1/drives/${driveId}/leases`, {
      path: "policies/refund-policy.md",
      intent: "Updating SLA",
      ttl_seconds: 120,
    });
    assert(l1.status === 200 && l1.json?.lease?.path === "policies/refund-policy.md", `lease acquire failed: ${l1.text}`);

    const pres = await req("POST", `/v1/drives/${driveId}/presence`, {
      path: "policies/refund-policy.md",
      line: 4,
      status: "editing",
      intent: "Checking numbers",
    });
    assert(pres.status === 200, `presence failed: ${pres.text}`);

    const c1 = await req("POST", `/v1/drives/${driveId}/comments`, {
      path: "policies/refund-policy.md",
      start_line: 3,
      end_line: 5,
      body: "@claude please verify 30-day window",
    });
    assert(c1.status === 201 && c1.json?.thread?.id, `comment create failed: ${c1.text}`);

    const bb = await req("PUT", `/v1/drives/${driveId}/blackboard/architecture`, {
      category: "decision",
      value: { note: "All policies live under policies/" },
    });
    assert(bb.status === 200, `blackboard set failed: ${bb.text}`);

    await req("DELETE", `/v1/drives/${driveId}/leases?path=${encodeURIComponent("policies/refund-policy.md")}`);
  });

  await step("Secrets Guardrail (Block Mode)", async () => {
    const pol = await req("PUT", `/v1/drives/${driveId}/policy`, {
      max_revisions: 20,
      retention_days: 14,
      storage_quota_bytes: 50 * 1024 * 1024,
      secrets_scan_mode: "block",
    });
    assert(pol.status === 200, `policy update failed: ${pol.text}`);

    const blocked = await req("POST", `/v1/drives/${driveId}/files`, {
      path: "leaked.env",
      content: "OPENDRIVE_API_KEY=od_key_" + "a".repeat(48) + "\n",
    });
    assert(blocked.status === 422 && blocked.json?.error === "secrets_detected", `expected 422 secrets_detected, got ${blocked.status} ${blocked.text}`);
  });

  await step("Expiring Share Link + Public File Request Dropbox Upload", async () => {
    const share = await req("POST", `/v1/drives/${driveId}/shares`, {
      kind: "dropbox",
      folder_prefix: "inbox",
      label: "Client dropbox",
      expires_in_hours: 24,
    });
    assert(share.status === 201 && share.json?.share_url, `create dropbox share failed: ${share.text}`);
    const shareToken = new URL(share.json.share_url).searchParams.get("share");
    assert(shareToken, "missing share token");

    const info = await req("GET", `/s/${shareToken}/info`);
    assert(info.status === 200 && info.json?.kind === "dropbox", `public share info failed: ${info.text}`);

    const up = await req("POST", `/s/${shareToken}/upload?filename=deliverable.txt`, "Hello from external client!", {
      "Content-Type": "text/plain",
    });
    assert(up.status === 201 && up.json?.file?.path === "inbox/deliverable.txt", `public dropbox upload failed: ${up.text}`);
  });

  await step("Cloudflare Artifacts: Create Repo -> Real Git Commit/Sync -> Browse Tree -> Fork -> Sandbox Check", async () => {
    const repoName = `smoke-git-${Date.now().toString(36)}`;
    const created = await req("POST", "/v1/artifacts/repos", {
      name: repoName,
      description: "Live E2E Artifacts Git repo",
      drive_id: driveId,
    });
    assert(created.status === 201, `artifacts create failed: ${created.status} ${created.text}`);

    const synced = await req("POST", `/v1/artifacts/repos/${repoName}/sync-drive`, {
      drive_id: driveId,
      message: "Initial E2E drive sync commit",
    });
    assert(synced.status === 200 && synced.json?.committed === true && synced.json?.sha?.length === 40, `sync-drive git push failed: ${synced.status} ${synced.text}`);

    const detail = await req("GET", `/v1/artifacts/repos/${repoName}`);
    assert(detail.status === 200 && detail.json?.commits?.length >= 1 && detail.json?.tree?.length >= 1, `repo commits/tree empty after git push: ${detail.text}`);

    const fork = await req("POST", `/v1/artifacts/repos/${repoName}/fork`, {
      title: "E2E Agent PR",
      drive_id: driveId,
    });
    assert(fork.status === 201 && fork.json?.proposal?.id, `artifacts fork failed: ${fork.status} ${fork.text}`);

    const check = await req("POST", `/v1/artifacts/proposals/${fork.json.proposal.id}/sandbox-check`);
    assert(check.status === 200 && check.json?.proposal?.sandbox_status === "passed", `sandbox check failed: ${check.status} ${check.text}`);

    // Cleanup test repos
    await req("DELETE", `/v1/artifacts/repos/${fork.json.fork.name}`);
    await req("DELETE", `/v1/artifacts/repos/${repoName}`);
  });

  await step("Remote MCP (33 Tools + Live Resources + orient call) & Audit CSV Export", async () => {
    const tools = await req("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert(tools.status === 200 && tools.json?.result?.tools?.length >= 30, `mcp tools/list failed: ${tools.text}`);

    const resList = await req("POST", "/mcp", { jsonrpc: "2.0", id: 2, method: "resources/list" });
    assert(resList.status === 200 && resList.json?.result?.resources?.length >= 2, `mcp resources/list failed: ${resList.text}`);

    const resRead = await req("POST", "/mcp", {
      jsonrpc: "2.0",
      id: 3,
      method: "resources/read",
      params: { uri: "opendrive://drive/map" },
    });
    assert(resRead.status === 200 && resRead.json?.result?.contents?.[0]?.text, `mcp resources/read failed: ${resRead.text}`);

    const csv = await req("GET", `/v1/audit-logs/export?format=csv&drive_id=${driveId}`);
    assert(csv.status === 200 && csv.text.includes("actor"), `audit CSV export failed: ${csv.status}`);
  });

  await step("Two MCP writers, stale edits, conflict copies and folder-only review", async () => {
    async function connect(name, access) {
      const pass = await req("POST", "/v1/sandbox-tokens", {
        name, access, drive_id: driveId, folder_prefix: "Handoff", ttl_seconds: 300,
      });
      assert(pass.status === 201, "Could not create test pass");
      return async (tool, args, expectError = false) => {
        const res = await fetch(BASE + "/mcp", {
          method: "POST",
          headers: { Authorization: "Bearer " + pass.json.sandbox_token.token, "Content-Type": "application/json" },
          body: JSON.stringify({jsonrpc: "2.0", id: 1, method: "tools/call",
            params: {name: tool, arguments: {drive_id: driveId, ...args}}}),
        });
        const {result} = await res.json();
        assert(result?.isError === expectError, "Unexpected result for " + tool);
        return JSON.parse(result.content[0].text);
      };
    }
    const first = await connect("Draft", "read_write");
    const next = await connect("Edit", "read_write");
    const review = await connect("Review", "read");
    const path = "Handoff/plan.md";
    const base = "Title\n\nNotes\n\nFriday\n";
    const {file} = await first("write_file", {path, content: base});
    const id = {document_id: file.document_id};
    const draft = await next("read_file", id);
    assert(draft.revision === 1 && draft.text.includes("Friday"), "Writer handoff failed");
    const edit = {path, expected_revision: draft.revision};
    await first("write_file", {...edit, content: base.replace("Title", "Launch")});
    const merged = await next("write_file", {...edit, content: base.replace("Friday", "Monday")});
    assert(merged.merged === true, "Non-overlapping edits should merge");
    const current = await review("read_file", id);
    assert(current.text.includes("Launch") && current.text.includes("Monday"), "Merge lost an edit");
    const conflict = await first("write_file", {...edit, content: base.replace("Friday", "Tuesday")}, true);
    assert(conflict.conflict_path?.startsWith("Handoff/"), "Missing conflict copy");
    const copy = await review("read_file", {document_id: conflict.conflict_document_id});
    assert(copy.text.includes("Tuesday"), "Conflict copy did not preserve the proposed change");
    await review("write_file", {path, content: base}, true);
    const {files} = await review("list_files", {});
    assert(files.length >= 2 && files.every((f) => f.path.startsWith("Handoff/")), "Folder scope mismatch");
  });

  if (!process.env.OPENDRIVE_API_KEY && ["localhost", "127.0.0.1"].includes(new URL(BASE).hostname)) {
    await step("Local invitation, role update, single redemption and removal", async () => {
      const invite = await req("POST", "/v1/members/invite", {
        email: "reviewer@example.org", role: "read_write", send_email: false,
      });
      assert(invite.status === 201, "Invite failed");
      const memberPath = "/v1/members/" + invite.json.member.id;
      assert((await req("PATCH", memberPath, {role:"read"})).status === 200, "Role change failed");
      const token = new URL(invite.json.invite_url).searchParams.get("invite");
      const accepted = await req("POST", "/v1/invites/accept", {token});
      assert(accepted.json?.api_key?.role === "read", "Invite did not use current role");
      assert((await req("POST", "/v1/invites/accept", {token})).status === 410, "Invite was reused");
      assert((await req("DELETE", memberPath)).status === 200, "Member removal failed");
      const check = await fetch(BASE + "/v1/workspace", {
        headers: {Authorization: "Bearer " + accepted.json.api_key.secret},
      });
      assert(check.status === 401, "Removed member should be signed out");
    });
  }

  // Cleanup throwaway smoke drive
  await req("DELETE", `/v1/drives/${driveId}`);

  console.log(`\nALL ${passed.length} E2E SMOKE CHECKS PASSED!\n`);
}

run().catch((err) => {
  console.error("\nE2E SMOKE TEST FAILED:", err);
  process.exit(1);
});
