import { describe, expect, it } from "vitest";
import { dropboxCandidatePath } from "../src/routes/shares";
import { applySafeBlobHeaders, isInlineSafeMime } from "../src/safe-serve";

describe("applySafeBlobHeaders", () => {
  it("never serves attacker-declared active types inline", () => {
    for (const fmt of ["text/html", "text/html; charset=utf-8", "image/svg+xml", "application/xhtml+xml", "text/xml", "application/javascript"]) {
      const h = new Headers();
      applySafeBlobHeaders(h, fmt, "evil.html");
      expect(h.get("Content-Type")).toBe("application/octet-stream");
      expect(h.get("Content-Disposition")).toMatch(/^attachment;/);
      expect(h.get("Content-Security-Policy")).toMatch(/^sandbox;/);
      expect(h.get("X-Content-Type-Options")).toBe("nosniff");
    }
  });

  it("keeps passive media inline but still sandboxed", () => {
    const h = new Headers();
    applySafeBlobHeaders(h, "image/png", "a.png");
    expect(h.get("Content-Type")).toBe("image/png");
    expect(h.get("Content-Disposition")).toMatch(/^inline;/);
    expect(h.get("Content-Security-Policy")).toMatch(/^sandbox;/);
    expect(isInlineSafeMime("video/mp4")).toBe(true);
  });

  it("leaves PDFs without sandbox so the browser viewer works", () => {
    const h = new Headers();
    applySafeBlobHeaders(h, "application/pdf", "doc.pdf");
    expect(h.get("Content-Disposition")).toMatch(/^inline;/);
    expect(h.get("Content-Security-Policy")).toBeNull();
  });

  it("forces download and escapes header-breaking filenames", () => {
    const h = new Headers();
    applySafeBlobHeaders(h, "image/png", 'x"\r\nSet-Cookie: a=b ü.png', true);
    const cd = h.get("Content-Disposition")!;
    expect(cd).toMatch(/^attachment; filename="x___Set-Cookie: a=b _\.png"; filename\*=UTF-8''/);
  });
});

describe("dropboxCandidatePath", () => {
  it("returns the requested path first, then numbered variants before the extension", () => {
    expect(dropboxCandidatePath("inbox/report.pdf", 1)).toBe("inbox/report.pdf");
    expect(dropboxCandidatePath("inbox/report.pdf", 2)).toBe("inbox/report (2).pdf");
    expect(dropboxCandidatePath("Makefile", 3)).toBe("Makefile (3)");
    expect(dropboxCandidatePath("a.b/.env", 2)).toBe("a.b/.env (2)");
    expect(dropboxCandidatePath("x/archive.tar.gz", "ab12")).toBe("x/archive.tar (ab12).gz");
  });
});

describe("markdown extraction stays linear on crafted input", () => {
  it("handles unbalanced PDF literals and unterminated HTML tags quickly", async () => {
    const { extractMarkdownView } = await import("../src/markdown-extract");
    const n = 400_000;
    const t0 = performance.now();
    await extractMarkdownView({
      env: {} as Env, path: "x.pdf", format: "application/pdf", isBinary: true,
      bytes: new TextEncoder().encode("%PDF-1.4\n" + "(".repeat(n)),
    });
    for (const body of ["<script".repeat(n / 7), "<h1>".repeat(n / 4), "<".repeat(n)]) {
      await extractMarkdownView({
        env: {} as Env, path: "x.html", format: "text/html", isBinary: false,
        bytes: new TextEncoder().encode(body),
      });
    }
    // Quadratic versions took ~100s at this size.
    expect(performance.now() - t0).toBeLessThan(3000);
  });

  it("still converts ordinary HTML and PDF text", async () => {
    const { extractMarkdownView } = await import("../src/markdown-extract");
    const html = await extractMarkdownView({
      env: {} as Env, path: "a.html", format: "text/html", isBinary: false,
      bytes: new TextEncoder().encode(
        "<html><style>p{}</style><script>alert(1)</script><H1 class=x>Title</H1><ul><li>One</li><li>Two</li></ul><p>A &amp;lt; b<br/>c</p></html>"
      ),
    });
    expect(html.markdown).toBe("# Title\n- One\n- Two\nA &lt; b\nc");
    const pdf = await extractMarkdownView({
      env: {} as Env, path: "a.pdf", format: "application/pdf", isBinary: true,
      bytes: new TextEncoder().encode("%PDF-1.4\nBT (Hello world) Tj [(Two) -200 (words)] TJ ET"),
    });
    expect(pdf.markdown).toBe("# a.pdf\n\nHello world\nTwo words");
  });
});
