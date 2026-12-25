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
