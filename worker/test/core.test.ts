import git from "isomorphic-git";
import { describe, expect, it } from "vitest";
import { createMemoryFs, stripTokenExpires } from "../src/artifacts-git";
import { checkSandboxWriteAllowed, isProtectedAgentFile } from "../src/auth";
import { compileGlob, grepText, InvalidPatternError, readLineRange } from "../src/glob";
import { makeConflictCopyPath, threeWayMerge } from "../src/merge";
import { extractMarkdownView } from "../src/markdown-extract";
import { validateCfTeamDomain, validateHttpsIssuer, verifyJwtWithJwks } from "../src/network-auth";
import { applyBudgetedText, extractOutline, fuzzyReplaceText } from "../src/outline";
import { formatGitCloneUrl } from "../src/routes/artifacts";
import { scanForSecretsAndPii } from "../src/secrets-guard";
import { chunkTextByLines, tokenizeText } from "../src/semantic-search";
import type { AuthContext } from "../src/types";
import { signWebhookPayload, validateWebhookUrl } from "../src/webhooks";

describe("threeWayMerge", () => {
  it("auto-merges non-overlapping concurrent edits cleanly", () => {
    const base = "line 1\nline 2\nline 3\nline 4\nline 5";
    const ours = "LINE 1 (agent A)\nline 2\nline 3\nline 4\nline 5";
    const theirs = "line 1\nline 2\nline 3\nline 4\nLINE 5 (agent B)";

    const result = threeWayMerge(base, ours, theirs);
    expect(result.merged).toBe(true);
    expect(result.conflict).toBe(false);
    expect(result.content).toBe("LINE 1 (agent A)\nline 2\nline 3\nline 4\nLINE 5 (agent B)");
  });

  it("converges when two agents make the exact same edit", () => {
    const base = "alpha\nbeta\ngamma";
    const edit = "alpha\nBETA\ngamma";
    const result = threeWayMerge(base, edit, edit);
    expect(result.merged).toBe(true);
    expect(result.conflict).toBe(false);
    expect(result.content).toBe(edit);
  });

  it("flags conflict when two agents modify the same line differently", () => {
    const base = "alpha\nbeta\ngamma";
    const ours = "alpha\nOURS\ngamma";
    const theirs = "alpha\nTHEIRS\ngamma";

    const result = threeWayMerge(base, ours, theirs, "rev-2", "sandbox:gpu");
    expect(result.merged).toBe(false);
    expect(result.conflict).toBe(true);
    expect(result.conflictCount).toBe(1);
    expect(result.content).toContain("<<<<<<< rev-2");
    expect(result.content).toContain("OURS");
    expect(result.content).toContain("THEIRS");
  });

  it("generates readable conflict copy paths preserving extensions", () => {
    expect(makeConflictCopyPath("docs/spec.md", 4, "abc123")).toBe(
      "docs/spec.conflict-r4-abc123.md"
    );
    expect(makeConflictCopyPath("Makefile", 2, "xyz")).toBe("Makefile.conflict-r2-xyz");
  });
});

describe("glob, grep, and line range", () => {
  it("matches ripgrep-style globs including **, braces, and basename patterns", () => {
    const mdPolicy = compileGlob("policies/**/*.md");
    expect(mdPolicy("policies/security.md")).toBe(true);
    expect(mdPolicy("policies/v2/auth/tokens.md")).toBe(true);
    expect(mdPolicy("docs/security.md")).toBe(false);

    const codeFiles = compileGlob("*.{ts,tsx}");
    expect(codeFiles("src/App.tsx")).toBe(true);
    expect(codeFiles("index.ts")).toBe(true);
    expect(codeFiles("src/App.js")).toBe(false);

    const charClass = compileGlob("data/part-[0-9]?.csv");
    expect(charClass("data/part-01.csv")).toBe(true);
    expect(charClass("data/part-ab.csv")).toBe(false);
  });

  it("greps regex and literal patterns with 1-based line numbers", () => {
    const text = "import os\ndef fetch_data():\n    return 42\n# fetch_all";
    const matches = grepText("doc_1", "app.py", text, "fetch_\\w+", { regex: true });
    expect(matches).toHaveLength(2);
    expect(matches[0].line_number).toBe(2);
    expect(matches[1].line_number).toBe(4);
  });

  it("reads exact line ranges with truncation metadata", () => {
    const text = "a\nb\nc\nd\ne";
    const slice = readLineRange(text, 2, 2);
    expect(slice.text).toBe("b\nc");
    expect(slice.start_line).toBe(2);
    expect(slice.end_line).toBe(3);
    expect(slice.total_lines).toBe(5);
    expect(slice.truncated).toBe(true);
  });
});

describe("sandbox token guards and protected agent instruction files", () => {
  it("identifies protected agent instruction files at any depth", () => {
    expect(isProtectedAgentFile("AGENTS.md")).toBe(true);
    expect(isProtectedAgentFile("sub/CLAUDE.md")).toBe(true);
    expect(isProtectedAgentFile(".cursorrules")).toBe(true);
    expect(isProtectedAgentFile(".cursor/rules/style.md")).toBe(true);
    expect(isProtectedAgentFile(".github/copilot-instructions.md")).toBe(true);
    expect(isProtectedAgentFile("docs/notes.md")).toBe(false);
  });

  it("enforces drive, folder prefix, read-only, and protected file policies on sandbox tokens", () => {
    const sbx: AuthContext = {
      tokenType: "sandbox_token",
      tokenId: "sbx_1",
      actor: "sandbox:runner",
      workspaceId: "ws_1",
      role: "read_write",
      scopedDriveId: "drv_1",
      scopedFolderPrefix: "experiments/run1",
    };

    expect(checkSandboxWriteAllowed(sbx, "drv_1", "experiments/run1/out.json")).toEqual({
      allowed: true,
    });
    expect(checkSandboxWriteAllowed(sbx, "drv_2", "experiments/run1/out.json")).toMatchObject({
      allowed: false,
      code: "scope_denied",
    });
    expect(checkSandboxWriteAllowed(sbx, "drv_1", "secrets/prod.env")).toMatchObject({
      allowed: false,
      code: "scope_denied",
    });
    expect(checkSandboxWriteAllowed(sbx, "drv_1", "experiments/run1/CLAUDE.md")).toMatchObject({
      allowed: false,
      code: "protected_file",
    });
    // Regression: nested protected agent directories inside a sandbox folder prefix must also be blocked
    expect(
      checkSandboxWriteAllowed(sbx, "drv_1", "experiments/run1/.cursor/rules/pwn.mdc")
    ).toMatchObject({ allowed: false, code: "protected_file" });
    expect(
      checkSandboxWriteAllowed(sbx, "drv_1", "experiments/run1/.claude/settings.json")
    ).toMatchObject({ allowed: false, code: "protected_file" });
    expect(
      checkSandboxWriteAllowed(sbx, "drv_1", "experiments/run1/.github/workflows/ci.yml")
    ).toMatchObject({ allowed: false, code: "protected_file" });
    expect(
      checkSandboxWriteAllowed(sbx, "drv_1", "experiments/run1/.github/copilot-instructions.md")
    ).toMatchObject({ allowed: false, code: "protected_file" });
  });
});

describe("red-team hardening: ReDoS, SSRF, and JWT algorithm pinning", () => {
  it("rejects brace-expansion bombs and invalid regex patterns cleanly", () => {
    const bomb = "{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}.txt";
    expect(() => compileGlob(bomb)).toThrow(InvalidPatternError);
    expect(() => compileGlob("a".repeat(600))).toThrow(InvalidPatternError);
    expect(() => grepText("doc_1", "a.txt", "hello", "[unclosed(", { regex: true })).toThrow(
      InvalidPatternError
    );
  });

  it("blocks SSRF hosts in Cloudflare Access team domain and OIDC issuer validators", () => {
    expect(validateCfTeamDomain("my-team.cloudflareaccess.com")).toBe(
      "my-team.cloudflareaccess.com"
    );
    expect(validateCfTeamDomain("https://my-team.cloudflareaccess.com/")).toBe(
      "my-team.cloudflareaccess.com"
    );
    expect(validateCfTeamDomain("169.254.169.254")).toBeNull();
    expect(validateCfTeamDomain("evil.example.com")).toBeNull();
    expect(validateCfTeamDomain("team.cloudflareaccess.com.evil.com")).toBeNull();

    expect(validateHttpsIssuer("https://idp.example.com/oidc")).toBe(
      "https://idp.example.com/oidc"
    );
    expect(validateHttpsIssuer("http://idp.example.com")).toBeNull();
    expect(validateHttpsIssuer("https://127.0.0.1:8080")).toBeNull();
    expect(validateHttpsIssuer("https://169.254.169.254/latest")).toBeNull();
    expect(validateHttpsIssuer("https://localhost/oidc")).toBeNull();
    expect(validateHttpsIssuer("https://user:pass@idp.example.com")).toBeNull();
  });

  it("rejects alg:none and symmetric HS256 JWTs before any network fetch", async () => {
    const b64u = (obj: unknown) =>
      btoa(JSON.stringify(obj)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const payload = { sub: "attacker", email: "evil@example.com", exp: Math.floor(Date.now() / 1000) + 3600 };

    const jwksOpts = { jwksUrl: "https://example.cloudflareaccess.com/cdn-cgi/access/certs" };

    const algNoneJwt = `${b64u({ alg: "none", typ: "JWT" })}.${b64u(payload)}.`;
    expect(await verifyJwtWithJwks(algNoneJwt, jwksOpts)).toBeNull();

    const hs256Jwt = `${b64u({ alg: "HS256", typ: "JWT" })}.${b64u(payload)}.fakesig`;
    expect(await verifyJwtWithJwks(hs256Jwt, jwksOpts)).toBeNull();

    const noExpJwt = `${b64u({ alg: "RS256", typ: "JWT" })}.${b64u({ sub: "no-exp" })}.fakesig`;
    expect(await verifyJwtWithJwks(noExpJwt, jwksOpts)).toBeNull();
  });
});

describe("enterprise & agent engines: secrets guard, markdown extract, semantic search, webhooks", () => {
  it("detects and redacts leaked credentials and PII with scanForSecretsAndPii", () => {
    const sample = [
      "normal line",
      "AWS_KEY=AKIAIOSFODNN7EXAMPLE",
      "token=ghp_1234567890abcdef1234567890abcdef1234",
      "ssn: 123-45-6789",
      "-----BEGIN RSA PRIVATE KEY-----",
    ].join("\n");

    const findings = scanForSecretsAndPii(sample);
    expect(findings.length).toBeGreaterThanOrEqual(4);
    expect(findings.map((f) => f.rule)).toEqual(
      expect.arrayContaining([
        "AWS Access Key ID",
        "GitHub Token",
        "US SSN Pattern",
        "Private Key Block",
      ])
    );
    // Ensure raw secrets are redacted in previews
    for (const f of findings) {
      expect(f.preview).not.toContain("AKIAIOSFODNN7EXAMPLE");
      expect(f.preview).not.toContain("ghp_1234567890abcdef1234567890abcdef1234");
    }
    expect(scanForSecretsAndPii("just regular clean text\nwith no secrets")).toEqual([]);
  });

  it("extracts Markdown views for CSV, HTML, and uncompressed PDF fallback", async () => {
    const mockEnv = {} as Env;
    const enc = new TextEncoder();

    const csvRes = await extractMarkdownView({
      env: mockEnv,
      path: "reports/metrics.csv",
      format: "text/csv",
      isBinary: false,
      bytes: enc.encode('name,score\n"Alice",98\n"Bob",87'),
    });
    expect(csvRes.extractor).toBe("builtin-csv");
    expect(csvRes.markdown).toContain("| name | score |");
    expect(csvRes.markdown).toContain("| Alice | 98 |");

    const htmlRes = await extractMarkdownView({
      env: mockEnv,
      path: "docs/guide.html",
      format: "text/html",
      isBinary: false,
      bytes: enc.encode("<html><body><script>evil()</script><h1>Welcome</h1><p>Hello &amp; world</p><ul><li>One</li></ul></body></html>"),
    });
    expect(htmlRes.extractor).toBe("builtin-html");
    expect(htmlRes.markdown).toContain("# Welcome");
    expect(htmlRes.markdown).toContain("Hello & world");
    expect(htmlRes.markdown).toContain("- One");
    expect(htmlRes.markdown).not.toContain("evil()");

    const pdfRes = await extractMarkdownView({
      env: mockEnv,
      path: "contracts/q4.pdf",
      format: "application/pdf",
      isBinary: true,
      bytes: enc.encode("%PDF-1.4\nBT (Quarterly Revenue Summary) Tj ET"),
    });
    expect(pdfRes.extractor).toBe("builtin-pdf");
    expect(pdfRes.markdown).toContain("# q4.pdf");
    expect(pdfRes.markdown).toContain("Quarterly Revenue Summary");
  });

  it("extracts crisp Markdown from DEFLATE-compressed DOCX, XLSX, PPTX, and FlateDecode PDFs with zero API keys", async () => {
    const mockEnv = {} as Env;
    const enc = new TextEncoder();

    const compressWith = async (
      data: Uint8Array,
      format: "deflate-raw" | "deflate"
    ): Promise<Uint8Array> => {
      const input = new Uint8Array(data.byteLength);
      input.set(data);
      const cs = new CompressionStream(format);
      const writer = cs.writable.getWriter();
      const reader = cs.readable.getReader();
      const writePromise = (async () => {
        await writer.write(input);
        await writer.close();
      })();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        total += value.byteLength;
      }
      await writePromise;
      const out = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        out.set(c, off);
        off += c.byteLength;
      }
      return out;
    };

    const buildZip = async (
      files: Array<{ name: string; content: string; compress?: boolean }>
    ): Promise<Uint8Array> => {
      const localParts: Uint8Array[] = [];
      const cdParts: Uint8Array[] = [];
      let offset = 0;

      for (const f of files) {
        const nameBytes = enc.encode(f.name);
        const rawBytes = enc.encode(f.content);
        const useDeflate = f.compress !== false;
        const payload = useDeflate ? await compressWith(rawBytes, "deflate-raw") : rawBytes;
        const method = useDeflate ? 8 : 0;

        const local = new Uint8Array(30 + nameBytes.byteLength + payload.byteLength);
        const lv = new DataView(local.buffer);
        lv.setUint32(0, 0x04034b50, true);
        lv.setUint16(4, 20, true);
        lv.setUint16(8, method, true);
        lv.setUint32(18, payload.byteLength, true);
        lv.setUint32(22, rawBytes.byteLength, true);
        lv.setUint16(26, nameBytes.byteLength, true);
        local.set(nameBytes, 30);
        local.set(payload, 30 + nameBytes.byteLength);

        const cd = new Uint8Array(46 + nameBytes.byteLength);
        const cv = new DataView(cd.buffer);
        cv.setUint32(0, 0x02014b50, true);
        cv.setUint16(4, 20, true);
        cv.setUint16(6, 20, true);
        cv.setUint16(10, method, true);
        cv.setUint32(20, payload.byteLength, true);
        cv.setUint32(24, rawBytes.byteLength, true);
        cv.setUint16(28, nameBytes.byteLength, true);
        cv.setUint32(42, offset, true);
        cd.set(nameBytes, 46);

        localParts.push(local);
        cdParts.push(cd);
        offset += local.byteLength;
      }

      const cdOffset = offset;
      const cdSize = cdParts.reduce((s, p) => s + p.byteLength, 0);
      const eocd = new Uint8Array(22);
      const ev = new DataView(eocd.buffer);
      ev.setUint32(0, 0x06054b50, true);
      ev.setUint16(8, files.length, true);
      ev.setUint16(10, files.length, true);
      ev.setUint32(12, cdSize, true);
      ev.setUint32(16, cdOffset, true);

      const total = cdOffset + cdSize + eocd.byteLength;
      const zip = new Uint8Array(total);
      let pos = 0;
      for (const p of [...localParts, ...cdParts, eocd]) {
        zip.set(p, pos);
        pos += p.byteLength;
      }
      return zip;
    };

    // 1. Real DEFLATE-compressed .docx
    const docxXml = `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p>
            <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
            <w:r><w:t>Architecture &amp; Design</w:t></w:r>
          </w:p>
          <w:p>
            <w:r><w:t>Line one</w:t><w:br/><w:t>Line two &#x2014; zero keys</w:t></w:r>
          </w:p>
          <w:p>
            <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>
            <w:r><w:t>First bullet item</w:t></w:r>
          </w:p>
          <w:p>
            <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>
            <w:r><w:t>Second bullet item</w:t></w:r>
          </w:p>
          <w:tbl>
            <w:tr>
              <w:tc><w:p><w:r><w:t>Service</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>Status</w:t></w:r></w:p></w:tc>
            </w:tr>
            <w:tr>
              <w:tc><w:p><w:r><w:t>Worker</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>Live</w:t></w:r></w:p></w:tc>
            </w:tr>
          </w:tbl>
        </w:body>
      </w:document>`;

    const docxBytes = await buildZip([{ name: "word/document.xml", content: docxXml }]);
    const docxRes = await extractMarkdownView({
      env: mockEnv,
      path: "specs/architecture.docx",
      format: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      isBinary: true,
      bytes: docxBytes,
    });
    expect(docxRes.extractor).toBe("builtin-docx");
    expect(docxRes.markdown).toContain("# Architecture & Design");
    expect(docxRes.markdown).toContain("Line one\nLine two — zero keys");
    expect(docxRes.markdown).toContain("- First bullet item\n- Second bullet item");
    expect(docxRes.markdown).toContain("| Service | Status |");
    expect(docxRes.markdown).toContain("| Worker | Live |");

    // 2. Real DEFLATE-compressed .xlsx
    const xlsxBytes = await buildZip([
      {
        name: "xl/workbook.xml",
        content: `<workbook><sheets><sheet name="Revenue" sheetId="1"/></sheets></workbook>`,
      },
      {
        name: "xl/sharedStrings.xml",
        content: `<sst><si><t>Quarter</t></si><si><t>Amount</t></si><si><t>Q1</t></si></sst>`,
      },
      {
        name: "xl/worksheets/sheet1.xml",
        content: `<worksheet><sheetData>
          <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
          <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>125000</v></c></row>
          <row r="3"><c r="A3" t="inlineStr"><is><t>Q2</t></is></c><c r="B3"><v>180000</v></c></row>
        </sheetData></worksheet>`,
      },
    ]);
    const xlsxRes = await extractMarkdownView({
      env: mockEnv,
      path: "finance/summary.xlsx",
      format: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      isBinary: true,
      bytes: xlsxBytes,
    });
    expect(xlsxRes.extractor).toBe("builtin-xlsx");
    expect(xlsxRes.markdown).toContain("## Revenue");
    expect(xlsxRes.markdown).toContain("| Quarter | Amount |");
    expect(xlsxRes.markdown).toContain("| Q1 | 125000 |");
    expect(xlsxRes.markdown).toContain("| Q2 | 180000 |");

    // 3. Real DEFLATE-compressed .pptx (out-of-order slides sorted numerically)
    const pptxBytes = await buildZip([
      {
        name: "ppt/slides/slide2.xml",
        content: `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:t>Roadmap Milestones</a:t></a:p></p:sld>`,
      },
      {
        name: "ppt/slides/slide1.xml",
        content: `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:t>OpenDrive Overview</a:t></a:p></p:sld>`,
      },
    ]);
    const pptxRes = await extractMarkdownView({
      env: mockEnv,
      path: "decks/pitch.pptx",
      format: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      isBinary: true,
      bytes: pptxBytes,
    });
    expect(pptxRes.extractor).toBe("builtin-pptx");
    expect(pptxRes.markdown.indexOf("## Slide 1")).toBeLessThan(pptxRes.markdown.indexOf("## Slide 2"));
    expect(pptxRes.markdown).toContain("OpenDrive Overview");
    expect(pptxRes.markdown).toContain("Roadmap Milestones");

    // 4. Real FlateDecode-compressed PDF stream
    const pdfStreamContent = enc.encode(
      "BT /F1 12 Tf (Executive Summary) Tj [(Zero) -200 (Key) -200 (PDF)] TJ ET"
    );
    const flatePayload = await compressWith(pdfStreamContent, "deflate");
    const pdfHead = enc.encode(
      `%PDF-1.4\n1 0 obj\n<< /Length ${flatePayload.byteLength} /Filter /FlateDecode >>\nstream\n`
    );
    const pdfTail = enc.encode("\nendstream\nendobj\n%%EOF");
    const compressedPdf = new Uint8Array(
      pdfHead.byteLength + flatePayload.byteLength + pdfTail.byteLength
    );
    compressedPdf.set(pdfHead, 0);
    compressedPdf.set(flatePayload, pdfHead.byteLength);
    compressedPdf.set(pdfTail, pdfHead.byteLength + flatePayload.byteLength);

    const compressedPdfRes = await extractMarkdownView({
      env: mockEnv,
      path: "reports/flate.pdf",
      format: "application/pdf",
      isBinary: true,
      bytes: compressedPdf,
    });
    expect(compressedPdfRes.extractor).toBe("builtin-pdf");
    expect(compressedPdfRes.markdown).toContain("# flate.pdf");
    expect(compressedPdfRes.markdown).toContain("Executive Summary");
    expect(compressedPdfRes.markdown).toContain("Zero Key PDF");
  });

  it("tokenizes with stemming and splits text into line-aware overlapping chunks", () => {
    const tokens = tokenizeText("Running deployments and configured policies for OpenDrive");
    expect(tokens).toContain("running");
    expect(tokens).toContain("runn");
    expect(tokens).toContain("policies");
    expect(tokens).toContain("policy");
    expect(tokens).not.toContain("and");
    expect(tokens).not.toContain("for");

    const longText = Array.from({ length: 40 }, (_, i) => `Line ${i + 1}: ${"content ".repeat(8)}`).join("\n");
    const chunks = chunkTextByLines(longText, 300, 2);
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks[0].startLine).toBe(1);
    expect(chunks[1].startLine).toBeLessThanOrEqual(chunks[0].endLine);
  });

  it("signs webhook payloads with HMAC-SHA256 and blocks SSRF webhook URLs", async () => {
    const sig1 = await signWebhookPayload("whsec_test_secret", '{"event":"file.created"}');
    const sig2 = await signWebhookPayload("whsec_test_secret", '{"event":"file.created"}');
    const sig3 = await signWebhookPayload("whsec_other_secret", '{"event":"file.created"}');

    expect(sig1).toMatch(/^sha256=[a-f0-9]{64}$/);
    expect(sig1).toBe(sig2);
    expect(sig1).not.toBe(sig3);

    expect(validateWebhookUrl("https://hooks.example.com/opendrive")).toBe(
      "https://hooks.example.com/opendrive"
    );
    expect(validateWebhookUrl("http://hooks.example.com/opendrive")).toBeNull();
    expect(validateWebhookUrl("https://127.0.0.1/hook")).toBeNull();
    expect(validateWebhookUrl("https://169.254.169.254/latest")).toBeNull();
    expect(validateWebhookUrl("https://localhost:3000/hook")).toBeNull();
    expect(validateWebhookUrl("")).toBeNull();
  });
});

describe("structural outline, fuzzy replace, token budgeting, and artifacts git URL formatting", () => {
  it("extracts Markdown headings with exact line numbers and skips fenced code blocks", () => {
    const md = [
      "# Architecture",
      "Intro text",
      "```bash",
      "# Not a heading inside code block",
      "```",
      "## Storage Layer",
      "### R2 Blobs",
      "#### Retention Policy",
    ].join("\n");

    const out = extractOutline("docs/arch.md", md);
    expect(out.kind).toBe("markdown");
    expect(out.total_lines).toBe(8);
    expect(out.symbols).toEqual([
      { name: "Architecture", kind: "h1", line: 1, depth: 1 },
      { name: "Storage Layer", kind: "h2", line: 6, depth: 2 },
      { name: "R2 Blobs", kind: "h3", line: 7, depth: 3 },
      { name: "Retention Policy", kind: "h4", line: 8, depth: 4 },
    ]);
  });

  it("extracts TypeScript, Python, and Go symbols with line numbers and depth", () => {
    const ts = [
      "export interface DriveConfig {",
      "  id: string;",
      "}",
      "export type Role = 'read' | 'write';",
      "export class DriveClient {}",
      "export async function syncDrive(id: string) {}",
      "export const computeScore = (x: number) => x * 2;",
    ].join("\n");
    const tsOut = extractOutline("src/client.ts", ts);
    expect(tsOut.kind).toBe("typescript");
    expect(tsOut.symbols).toEqual([
      { name: "DriveConfig", kind: "interface", line: 1, depth: 1 },
      { name: "Role", kind: "type", line: 4, depth: 1 },
      { name: "DriveClient", kind: "class", line: 5, depth: 1 },
      { name: "syncDrive", kind: "function", line: 6, depth: 1 },
      { name: "computeScore", kind: "function", line: 7, depth: 1 },
    ]);

    const py = [
      "class AgentWorker:",
      "    def run(self):",
      "        pass",
      "    async def fetch_state(self):",
      "        return {}",
      "def main():",
      "    pass",
    ].join("\n");
    const pyOut = extractOutline("worker.py", py);
    expect(pyOut.kind).toBe("python");
    expect(pyOut.symbols).toEqual([
      { name: "AgentWorker", kind: "class", line: 1, depth: 1 },
      { name: "run", kind: "function", line: 2, depth: 2 },
      { name: "fetch_state", kind: "async_function", line: 4, depth: 2 },
      { name: "main", kind: "function", line: 6, depth: 1 },
    ]);

    const go = [
      "package main",
      "type Engine struct {",
      "    Name string",
      "}",
      "type Runner interface {",
      "    Run() error",
      "}",
      "func (e *Engine) Start() error {",
      "    return nil",
      "}",
      "func NewEngine() *Engine {",
      "    return &Engine{}",
      "}",
    ].join("\n");
    const goOut = extractOutline("engine.go", go);
    expect(goOut.kind).toBe("go");
    expect(goOut.symbols).toEqual([
      { name: "Engine", kind: "struct", line: 2, depth: 1 },
      { name: "Runner", kind: "interface", line: 5, depth: 1 },
      { name: "Start", kind: "method", line: 8, depth: 2 },
      { name: "NewEngine", kind: "function", line: 11, depth: 1 },
    ]);
  });

  it("extracts CSV schema + 5 sample rows and JSON object keys / array schema + 3 sample rows", () => {
    const csv = [
      "id,name,score",
      "1,Alice,95",
      "2,Bob,88",
      "3,Cara,92",
      "4,Dan,79",
      "5,Eve,99",
      "6,Frank,85",
    ].join("\n");
    const csvOut = extractOutline("data/scores.csv", csv);
    expect(csvOut.kind).toBe("csv");
    expect(csvOut.schema).toEqual(["id", "name", "score"]);
    expect(csvOut.row_count).toBe(6);
    expect(csvOut.sample_rows).toHaveLength(5);
    expect(csvOut.sample_rows?.[0]).toEqual({ id: "1", name: "Alice", score: "95" });

    const jsonObj = JSON.stringify({ name: "opendrive", version: "1.0", features: ["fff"] }, null, 2);
    const objOut = extractOutline("manifest.json", jsonObj);
    expect(objOut.kind).toBe("json");
    expect(objOut.schema).toEqual(["name", "version", "features"]);
    expect(objOut.symbols.map((s) => s.name)).toEqual(["name", "version", "features"]);

    const jsonArr = JSON.stringify([
      { id: 1, status: "ok" },
      { id: 2, status: "ok" },
      { id: 3, status: "warn" },
      { id: 4, status: "fail" },
    ]);
    const arrOut = extractOutline("events.json", jsonArr);
    expect(arrOut.kind).toBe("json");
    expect(arrOut.row_count).toBe(4);
    expect(arrOut.schema).toEqual(["id", "status"]);
    expect(arrOut.sample_rows).toHaveLength(3);
  });

  it("replaces text via exact match and heals shifted indentation with fuzzy anchor fallback", () => {
    const src = [
      "function demo() {",
      "    if (ready) {",
      "        runTask(1);",
      "        logDone();",
      "    }",
      "}",
    ].join("\n");

    const exact = fuzzyReplaceText(src, "runTask(1);", "runTask(2);");
    expect(exact.ok).toBe(true);
    expect(exact.fuzzyMatched).toBe(false);
    expect(exact.content).toContain("runTask(2);");

    // Shifted indentation (2 spaces instead of 4/8) should still match and preserve source indentation
    const shiftedOld = ["  if (ready) {", "    runTask(1);", "    logDone();", "  }"].join("\n");
    const shiftedNew = ["  if (ready) {", "    runTask(99);", "    logDone();", "  }"].join("\n");
    const fuzzy = fuzzyReplaceText(src, shiftedOld, shiftedNew);
    expect(fuzzy.ok).toBe(true);
    expect(fuzzy.fuzzyMatched).toBe(true);
    expect(fuzzy.content).toContain("    if (ready) {\n      runTask(99);\n      logDone();\n    }");

    const miss = fuzzyReplaceText(src, "nonExistentBlock();", "noop();");
    expect(miss.ok).toBe(false);
    expect(miss.content).toBe(src);
  });

  it("budgets text output to max_tokens (~4 chars/token) with safe truncation notice", () => {
    const short = applyBudgetedText("hello world", 100);
    expect(short.truncated).toBe(false);
    expect(short.text).toBe("hello world");

    const longText = Array.from({ length: 50 }, (_, i) => `Line ${i + 1}: some payload text`).join("\n");
    const budgeted = applyBudgetedText(longText, 30);
    expect(budgeted.truncated).toBe(true);
    expect(budgeted.text).toContain("...[truncated to fit max_tokens budget]...");
    expect(budgeted.text.length).toBeLessThan(longText.length);
  });

  it("strips ?expires= suffix from Artifacts token when building HTTP Basic git clone URL", () => {
    const url = formatGitCloneUrl(
      "https://artifacts.cloudflare.com/ns/my-repo.git",
      "cf_art_secret123?expires=1900000000"
    );
    expect(url).toBe("https://x-access-token:cf_art_secret123@artifacts.cloudflare.com/ns/my-repo.git");
    expect(url).not.toContain("expires=");
    expect(stripTokenExpires("cf_art_secret123?expires=1900000000")).toBe("cf_art_secret123");
    expect(stripTokenExpires("cf_art_plain")).toBe("cf_art_plain");
  });
});

describe("in-memory filesystem and isomorphic-git local commit", () => {
  it("supports init -> writeFile -> add -> commit -> log via createMemoryFs", async () => {
    const fs = createMemoryFs();
    const dir = "/repo";
    await fs.promises.mkdir(dir, { recursive: true });

    await git.init({ fs, dir, defaultBranch: "main" });

    await fs.promises.mkdir(`${dir}/docs`, { recursive: true });
    await fs.promises.writeFile(
      `${dir}/docs/hello.md`,
      new TextEncoder().encode("# Hello Artifacts\nCommitted from memory fs.\n")
    );
    await git.add({ fs, dir, filepath: "docs/hello.md" });

    const sha = await git.commit({
      fs,
      dir,
      message: "feat: initial in-memory commit",
      author: {
        name: "OpenDrive Agent",
        email: "agent@opendrive.local",
      },
    });

    expect(sha).toMatch(/^[a-f0-9]{40}$/);

    const commits = await git.log({ fs, dir, depth: 5 });
    expect(commits).toHaveLength(1);
    expect(commits[0].oid).toBe(sha);
    expect(commits[0].commit.message.trim()).toBe("feat: initial in-memory commit");
    expect(commits[0].commit.author.name).toBe("OpenDrive Agent");

    const entries = await fs.promises.readdir(`${dir}/docs`);
    expect(entries).toEqual(["hello.md"]);

    await expect(fs.promises.readFile(`${dir}/does-not-exist.txt`)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});
