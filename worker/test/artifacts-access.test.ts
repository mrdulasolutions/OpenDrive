import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { artifactRoutes } from "../src/routes/artifacts";
import type { AuthContext } from "../src/types";

// Minimal D1 fake: artifact_links rows + one open proposal.
function fakeDb(links: Array<{ repo_name: string; workspace_id: string; drive_id: string | null }>) {
  const stmt = (rawSql: string, args: unknown[] = [], sql = rawSql.replace(/\s+/g, " ")): any => ({
    bind: (...a: unknown[]) => stmt(rawSql, a),
    first: async () => {
      if (sql.includes("FROM artifact_links WHERE repo_name = ? AND workspace_id = ?")) {
        const l = links.find((x) => x.repo_name === args[0] && x.workspace_id === args[1]);
        return l ? { owned: 1, ...l } : null;
      }
      if (sql.includes("FROM drives WHERE workspace_id = ? AND (id = ?")) {
        return { id: args[1], workspace_id: args[0], name: String(args[1]) };
      }
      if (sql.includes("FROM artifact_proposals WHERE id = ?")) {
        return { id: "p1", workspace_id: "ws_a", drive_id: "drv_a", fork_repo: "a-fork", status: "open" };
      }
      return null;
    },
    all: async () => ({
      results: sql.includes("FROM artifact_links WHERE workspace_id = ?")
        ? links.filter((x) => x.workspace_id === args[0])
        : [],
    }),
    run: async () => ({ meta: { changes: 1 } }),
  });
  return { prepare: (sql: string) => stmt(sql) } as unknown as D1Database;
}

const repoCalls: string[] = [];
const fakeArtifacts = {
  list: async () => ({
    repos: [{ name: "a-repo" }, { name: "b-secret" }],
    total: 2,
  }),
  get: async (name: string) => {
    repoCalls.push(name);
    return {
      info: async () => ({ name, remote: "https://git.example/" + name }),
      log: async () => [],
      listTokens: async () => ({ tokens: [] }),
      createToken: async () => ({ id: "t", plaintext: "secret" }),
    };
  },
};

function appFor(auth: AuthContext) {
  const app = new Hono<{ Bindings: Env; Variables: { auth: AuthContext; requestId: string } }>();
  app.use("*", async (c, next) => {
    c.set("auth", auth);
    await next();
  });
  app.route("/v1/artifacts", artifactRoutes);
  const env = {
    DB: fakeDb([
      { repo_name: "a-repo", workspace_id: "ws_a", drive_id: "drv_a" },
      { repo_name: "b-secret", workspace_id: "ws_b", drive_id: "drv_b" },
    ]),
    ARTIFACTS: fakeArtifacts,
  } as unknown as Env;
  return (path: string, init?: RequestInit) => app.request(path, init, env);
}

const keyA: AuthContext = { tokenType: "api_key", tokenId: "k", actor: "key:a", workspaceId: "ws_a", role: "admin" };
const sandboxA: AuthContext = {
  tokenType: "sandbox_token", tokenId: "s", actor: "sandbox:agent", workspaceId: "ws_a",
  role: "read_write", scopedDriveId: "drv_a", scopedFolderPrefix: "agent",
};

describe("artifact repos are isolated per workspace", () => {
  it("lists only the caller's repos", async () => {
    const res = await appFor(keyA)("/v1/artifacts/repos");
    const body = (await res.json()) as { repos: Array<{ name: string }> };
    expect(body.repos.map((r) => r.name)).toEqual(["a-repo"]);
  });

  it("refuses to open, read, or mint tokens for another workspace's repo", async () => {
    repoCalls.length = 0;
    const req = appFor(keyA);
    for (const [path, init] of [
      ["/v1/artifacts/repos/b-secret", undefined],
      ["/v1/artifacts/repos/b-secret/tree", undefined],
      ["/v1/artifacts/repos/b-secret/file?path=README.md", undefined],
      ["/v1/artifacts/repos/b-secret/tokens", { method: "POST", body: "{}" }],
      ["/v1/artifacts/repos/b-secret", { method: "DELETE" }],
    ] as const) {
      const res = await req(path, init);
      expect(res.status, path).toBe(404);
    }
    expect(repoCalls).toEqual([]);
  });

  it("still serves the caller's own repo", async () => {
    const res = await appFor(keyA)("/v1/artifacts/repos/a-repo");
    expect(res.status).toBe(200);
  });
});

describe("sandbox tokens cannot escape their scope through proposals", () => {
  it("cannot merge a proposal", async () => {
    const res = await appFor(sandboxA)("/v1/artifacts/proposals/p1/merge", { method: "POST", body: "{}" });
    expect(res.status).toBe(403);
  });

  it("cannot fork with a proposal targeting another drive", async () => {
    const res = await appFor(sandboxA)("/v1/artifacts/repos/a-repo/fork", {
      method: "POST",
      body: JSON.stringify({ drive_id: "drv_other" }),
    });
    expect(res.status).toBe(403);
  });
});
