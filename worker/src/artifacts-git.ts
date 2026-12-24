import git, { type GitHttpResponse, type HttpClient, type PromiseFsClient } from "isomorphic-git";

export interface MemoryStat {
  type: "file" | "dir" | "symlink";
  mode: number;
  size: number;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  mtime: Date;
  ctime: Date;
  uid: number;
  gid: number;
  dev: number;
  blksize: number;
  blocks: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface MemoryFs extends PromiseFsClient {
  promises: {
    readFile(
      filepath: string,
      options?: string | { encoding?: string | null }
    ): Promise<Uint8Array | string>;
    writeFile(
      filepath: string,
      data: string | Uint8Array | ArrayBufferView,
      options?: string | { encoding?: string | null; mode?: number }
    ): Promise<void>;
    unlink(filepath: string): Promise<void>;
    readdir(filepath: string): Promise<string[]>;
    mkdir(filepath: string, options?: number | { recursive?: boolean; mode?: number }): Promise<void>;
    rmdir(filepath: string, options?: { recursive?: boolean }): Promise<void>;
    stat(filepath: string): Promise<MemoryStat>;
    lstat(filepath: string): Promise<MemoryStat>;
    readlink(filepath: string): Promise<string>;
    symlink(target: string, filepath: string): Promise<void>;
    chmod(filepath: string, mode: number): Promise<void>;
  };
}

export interface CommitArtifactsFile {
  path: string;
  content: Uint8Array;
}

export interface CommitArtifactsParams {
  env: Env;
  repoName: string;
  files: CommitArtifactsFile[];
  message: string;
  authorName: string;
  authorEmail?: string;
  branch?: string;
}

export interface CommitArtifactsResult {
  sha: string;
  branch: string;
  files_committed: number;
  remote: string;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function fsError(code: string, message: string): Error & { code: string } {
  const err = new Error(`${code}: ${message}`) as Error & { code: string };
  err.code = code;
  return err;
}

function normalizeMemPath(raw: string): string {
  const parts = raw.replace(/\\/g, "/").split("/");
  const resolved: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      resolved.pop();
    } else {
      resolved.push(part);
    }
  }
  return "/" + resolved.join("/");
}

function parentMemPath(p: string): string {
  if (p === "/") return "/";
  const idx = p.lastIndexOf("/");
  return idx <= 0 ? "/" : p.slice(0, idx);
}

function makeStat(type: "file" | "dir" | "symlink", size: number, mode: number, ino: number, ts: number): MemoryStat {
  const date = new Date(ts);
  return {
    type,
    mode,
    size,
    ino,
    mtimeMs: ts,
    ctimeMs: ts,
    mtime: date,
    ctime: date,
    uid: 0,
    gid: 0,
    dev: 0,
    blksize: 4096,
    blocks: Math.ceil(size / 512),
    isFile: () => type === "file",
    isDirectory: () => type === "dir",
    isSymbolicLink: () => type === "symlink",
  };
}

/**
 * Creates a minimal in-memory `fs.promises` adapter compatible with `isomorphic-git`
 * in Cloudflare Workers (backed by a `Map<string, Uint8Array>` + directory `Set<string>`).
 */
export function createMemoryFs(): MemoryFs {
  const files = new Map<string, Uint8Array>();
  const symlinks = new Map<string, string>();
  const dirs = new Set<string>(["/"]);
  const modes = new Map<string, number>();
  const mtimes = new Map<string, number>([["/", Date.now()]]);
  const inodes = new Map<string, number>([["/", 1]]);
  let nextIno = 2;

  const getIno = (p: string): number => {
    let ino = inodes.get(p);
    if (ino === undefined) {
      ino = nextIno++;
      inodes.set(p, ino);
    }
    return ino;
  };

  const resolveSymlink = (p: string, depth = 0): string => {
    if (depth > 20) throw fsError("ELOOP", `too many symbolic links: ${p}`);
    const target = symlinks.get(p);
    if (target === undefined) return p;
    const next = target.startsWith("/") ? normalizeMemPath(target) : normalizeMemPath(`${parentMemPath(p)}/${target}`);
    return resolveSymlink(next, depth + 1);
  };

  const promises: MemoryFs["promises"] = {
    async readFile(filepath, options) {
      const p = resolveSymlink(normalizeMemPath(filepath));
      if (dirs.has(p)) {
        throw fsError("EISDIR", `illegal operation on a directory, read '${p}'`);
      }
      const data = files.get(p);
      if (!data) {
        throw fsError("ENOENT", `no such file or directory, open '${p}'`);
      }
      const encoding = typeof options === "string" ? options : options?.encoding;
      if (encoding === "utf8" || encoding === "utf-8") {
        return textDecoder.decode(data);
      }
      return data.slice();
    },

    async writeFile(filepath, data, options) {
      const p = normalizeMemPath(filepath);
      if (dirs.has(p)) {
        throw fsError("EISDIR", `illegal operation on a directory, open '${p}'`);
      }
      const parent = parentMemPath(p);
      if (!dirs.has(parent)) {
        throw fsError("ENOENT", `no such file or directory, open '${p}'`);
      }

      let bytes: Uint8Array;
      if (typeof data === "string") {
        bytes = textEncoder.encode(data);
      } else if (data instanceof Uint8Array) {
        bytes = data.slice();
      } else {
        bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
      }

      symlinks.delete(p);
      files.set(p, bytes);
      mtimes.set(p, Date.now());
      getIno(p);
      if (typeof options === "object" && options?.mode !== undefined) {
        modes.set(p, (options.mode & 0o777) | 0o100000);
      } else if (!modes.has(p)) {
        modes.set(p, 0o100644);
      }
    },

    async unlink(filepath) {
      const p = normalizeMemPath(filepath);
      if (symlinks.delete(p)) {
        mtimes.delete(p);
        modes.delete(p);
        return;
      }
      if (files.delete(p)) {
        mtimes.delete(p);
        modes.delete(p);
        return;
      }
      if (dirs.has(p)) {
        throw fsError("EISDIR", `illegal operation on a directory, unlink '${p}'`);
      }
      throw fsError("ENOENT", `no such file or directory, unlink '${p}'`);
    },

    async readdir(filepath) {
      const p = resolveSymlink(normalizeMemPath(filepath));
      if (files.has(p)) {
        throw fsError("ENOTDIR", `not a directory, scandir '${p}'`);
      }
      if (!dirs.has(p)) {
        throw fsError("ENOENT", `no such file or directory, scandir '${p}'`);
      }

      const prefix = p === "/" ? "/" : `${p}/`;
      const children = new Set<string>();

      const collect = (entryPath: string) => {
        if (entryPath === p || !entryPath.startsWith(prefix)) return;
        const rel = entryPath.slice(prefix.length);
        if (!rel || rel.includes("/")) return;
        children.add(rel);
      };

      for (const d of dirs) collect(d);
      for (const f of files.keys()) collect(f);
      for (const s of symlinks.keys()) collect(s);

      return Array.from(children).sort();
    },

    async mkdir(filepath, options) {
      const p = normalizeMemPath(filepath);
      const recursive = typeof options === "object" && Boolean(options?.recursive);
      if (p === "/") {
        if (!recursive) return;
        return;
      }

      if (files.has(p) || symlinks.has(p)) {
        throw fsError("EEXIST", `file already exists, mkdir '${p}'`);
      }
      if (dirs.has(p)) {
        if (recursive) return;
        throw fsError("EEXIST", `directory already exists, mkdir '${p}'`);
      }

      if (recursive) {
        const segments = p.split("/").filter(Boolean);
        let cur = "";
        for (const seg of segments) {
          cur += `/${seg}`;
          if (files.has(cur) || symlinks.has(cur)) {
            throw fsError("EEXIST", `file already exists, mkdir '${cur}'`);
          }
          if (!dirs.has(cur)) {
            dirs.add(cur);
            mtimes.set(cur, Date.now());
            getIno(cur);
          }
        }
        return;
      }

      const parent = parentMemPath(p);
      if (!dirs.has(parent)) {
        throw fsError("ENOENT", `no such file or directory, mkdir '${p}'`);
      }
      dirs.add(p);
      mtimes.set(p, Date.now());
      getIno(p);
    },

    async rmdir(filepath, options) {
      const p = normalizeMemPath(filepath);
      if (p === "/") {
        throw fsError("EBUSY", "cannot remove root directory");
      }
      if (!dirs.has(p)) {
        throw fsError("ENOENT", `no such file or directory, rmdir '${p}'`);
      }
      const prefix = `${p}/`;
      const recursive = Boolean(options?.recursive);

      const hasChildren =
        Array.from(dirs).some((d) => d.startsWith(prefix)) ||
        Array.from(files.keys()).some((f) => f.startsWith(prefix)) ||
        Array.from(symlinks.keys()).some((s) => s.startsWith(prefix));

      if (hasChildren && !recursive) {
        throw fsError("ENOTEMPTY", `directory not empty, rmdir '${p}'`);
      }

      if (recursive) {
        for (const d of Array.from(dirs)) {
          if (d.startsWith(prefix)) dirs.delete(d);
        }
        for (const f of Array.from(files.keys())) {
          if (f.startsWith(prefix)) files.delete(f);
        }
        for (const s of Array.from(symlinks.keys())) {
          if (s.startsWith(prefix)) symlinks.delete(s);
        }
      }

      dirs.delete(p);
      mtimes.delete(p);
    },

    async lstat(filepath) {
      const p = normalizeMemPath(filepath);
      const ts = mtimes.get(p) ?? Date.now();
      const target = symlinks.get(p);
      if (target !== undefined) {
        return makeStat("symlink", target.length, 0o120000, getIno(p), ts);
      }
      if (dirs.has(p)) {
        return makeStat("dir", 0, 0o040755, getIno(p), ts);
      }
      const data = files.get(p);
      if (data !== undefined) {
        return makeStat("file", data.byteLength, modes.get(p) ?? 0o100644, getIno(p), ts);
      }
      throw fsError("ENOENT", `no such file or directory, lstat '${p}'`);
    },

    async stat(filepath) {
      const p = resolveSymlink(normalizeMemPath(filepath));
      const ts = mtimes.get(p) ?? Date.now();
      if (dirs.has(p)) {
        return makeStat("dir", 0, 0o040755, getIno(p), ts);
      }
      const data = files.get(p);
      if (data !== undefined) {
        return makeStat("file", data.byteLength, modes.get(p) ?? 0o100644, getIno(p), ts);
      }
      throw fsError("ENOENT", `no such file or directory, stat '${p}'`);
    },

    async readlink(filepath) {
      const p = normalizeMemPath(filepath);
      const target = symlinks.get(p);
      if (target === undefined) {
        throw fsError("ENOENT", `no such symlink, readlink '${p}'`);
      }
      return target;
    },

    async symlink(target, filepath) {
      const p = normalizeMemPath(filepath);
      const parent = parentMemPath(p);
      if (!dirs.has(parent)) {
        throw fsError("ENOENT", `no such file or directory, symlink '${p}'`);
      }
      files.delete(p);
      symlinks.set(p, target);
      mtimes.set(p, Date.now());
      getIno(p);
    },

    async chmod(filepath, mode) {
      const p = resolveSymlink(normalizeMemPath(filepath));
      if (files.has(p)) {
        modes.set(p, (mode & 0o777) | 0o100000);
        return;
      }
      if (dirs.has(p)) return;
      throw fsError("ENOENT", `no such file or directory, chmod '${p}'`);
    },
  };

  return { promises };
}

/**
 * Worker-native HTTP client adapter for `isomorphic-git` using global `fetch`.
 */
export function createWorkerHttpClient(): HttpClient {
  return {
    async request({ url, method = "GET", headers = {}, body }): Promise<GitHttpResponse> {
      let bodyBytes: Uint8Array<ArrayBuffer> | undefined;
      if (body) {
        const chunks: Uint8Array[] = [];
        let totalLen = 0;
        for await (const chunk of body) {
          const buf = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
          chunks.push(buf);
          totalLen += buf.byteLength;
        }
        bodyBytes = new Uint8Array(new ArrayBuffer(totalLen));
        let offset = 0;
        for (const chunk of chunks) {
          bodyBytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
      }

      const res = await fetch(url, {
        method,
        headers,
        body: bodyBytes && method !== "GET" && method !== "HEAD" ? bodyBytes : undefined,
      });

      const resHeaders: Record<string, string> = {};
      res.headers.forEach((value, key) => {
        resHeaders[key.toLowerCase()] = value;
      });

      const resBytes = new Uint8Array(await res.arrayBuffer());
      async function* bodyIterator(): AsyncIterableIterator<Uint8Array> {
        if (resBytes.byteLength > 0) {
          yield resBytes;
        }
      }

      return {
        url: res.url || url,
        method,
        statusCode: res.status,
        statusMessage: res.statusText,
        headers: resHeaders,
        body: bodyIterator(),
      };
    },
  };
}

/**
 * Strips any `?expires=<unix_seconds>` suffix from an Artifacts plaintext token
 * so it can be sent as the HTTP Basic Auth password over Git Smart HTTP.
 */
export function stripTokenExpires(plaintext: string): string {
  const idx = plaintext.indexOf("?");
  return idx === -1 ? plaintext : plaintext.slice(0, idx);
}

function sanitizeGitRelativePath(raw: string): string {
  const cleaned = raw
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\/{2,}/g, "/");
  const segments = cleaned.split("/");
  if (
    !cleaned ||
    cleaned === "." ||
    segments.some((s) => !s || s === "." || s === ".." || s === ".git")
  ) {
    throw new Error(`Invalid repository file path: '${raw}'`);
  }
  return cleaned;
}

async function openRepoWithRetry(artifacts: Artifacts, repoName: string, maxAttempts = 3): Promise<ArtifactsRepo> {
  let attempt = 0;
  while (true) {
    try {
      return await artifacts.get(repoName);
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      attempt++;
      if (
        attempt < maxAttempts &&
        (code === "IMPORT_IN_PROGRESS" || code === "FORK_IN_PROGRESS" || code === "CREATE_IN_PROGRESS")
      ) {
        await new Promise((r) => setTimeout(r, 250 * attempt));
        continue;
      }
      throw err;
    }
  }
}

/**
 * Commits and pushes one or more files directly to a Cloudflare Artifacts Git repository
 * from inside the Worker using `isomorphic-git` over an in-memory filesystem.
 *
 * - Shallow-clones existing repos (`depth: 1`) so prior history and files are preserved.
 * - Initializes empty repos (`git.init` + `git.addRemote`) for first commits.
 * - Mints a short-lived 120s `write` token and always revokes it in `finally`.
 */
export async function commitFilesToArtifactsRepo(
  params: CommitArtifactsParams
): Promise<CommitArtifactsResult> {
  const { env, repoName, files, message, authorName, authorEmail, branch } = params;
  if (!env.ARTIFACTS) {
    throw new Error("Cloudflare Artifacts binding is not configured.");
  }
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error("At least one file is required to commit.");
  }

  const normalizedFiles = files.map((f) => ({
    path: sanitizeGitRelativePath(f.path),
    content: f.content,
  }));

  const repo = await openRepoWithRetry(env.ARTIFACTS, repoName);
  try {
    const info = await repo.info();
    const targetBranch = branch?.trim() || info.defaultBranch || "main";
    const commits = branch
      ? await repo.log({ ref: targetBranch, limit: 1 })
      : await repo.log({ limit: 1 });

    const tok = await repo.createToken("write", 120);
    try {
      const password = stripTokenExpires(tok.plaintext);
      const onAuth = () => ({ username: "x-access-token", password });
      const fs = createMemoryFs();
      const http = createWorkerHttpClient();
      const dir = "/repo";

      await fs.promises.mkdir(dir, { recursive: true });

      if (commits.length > 0) {
        await git.clone({
          fs,
          http,
          dir,
          url: info.remote,
          ref: targetBranch,
          singleBranch: true,
          depth: 1,
          onAuth,
        });
      } else {
        await git.init({ fs, dir, defaultBranch: targetBranch });
        await git.addRemote({ fs, dir, remote: "origin", url: info.remote });
      }

      for (const file of normalizedFiles) {
        const fullPath = `${dir}/${file.path}`;
        const parentDir = parentMemPath(fullPath);
        await fs.promises.mkdir(parentDir, { recursive: true });
        await fs.promises.writeFile(fullPath, file.content);
        await git.add({ fs, dir, filepath: file.path });
      }

      const sha = await git.commit({
        fs,
        dir,
        message: message.trim() || "Commit from OpenDrive",
        author: {
          name: authorName.trim() || "OpenDrive Agent",
          email: authorEmail?.trim() || "agent@opendrive.local",
        },
      });

      const pushRes = await git.push({
        fs,
        http,
        dir,
        remote: "origin",
        ref: targetBranch,
        onAuth,
      });

      if (!pushRes.ok) {
        throw new Error(`Git push rejected by remote: ${pushRes.error || "unknown error"}`);
      }

      return {
        sha,
        branch: targetBranch,
        files_committed: normalizedFiles.length,
        remote: info.remote,
      };
    } finally {
      await repo.revokeToken(tok.id).catch(() => {});
    }
  } finally {
    repo[Symbol.dispose]?.();
  }
}
