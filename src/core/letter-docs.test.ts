import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  UnsupportedDocumentError,
  classifyUpload,
  estimateTokens,
  parseUpload,
} from "./letter-docs";

const FIXTURES = join(__dirname, "__fixtures__", "letter-docs");
const read = (name: string) => readFileSync(join(FIXTURES, name));

describe("classifyUpload", () => {
  it("dispatches on extension first, then mime type", () => {
    expect(classifyUpload("resume.pdf", "")).toBe("pdf");
    expect(classifyUpload("x", "application/pdf")).toBe("pdf");
    expect(classifyUpload("cover.docx", "")).toBe("docx");
    expect(classifyUpload("voice.md", "")).toBe("md");
    expect(classifyUpload("notes.txt", "")).toBe("txt");
    expect(classifyUpload("photo.png", "image/png")).toBeNull();
  });
});

describe("estimateTokens", () => {
  it("is chars/4 rounded up", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcde")).toBe(2);
  });
});

describe("parseUpload", () => {
  it("extracts text from a real PDF (unpdf)", async () => {
    const parsed = await parseUpload({
      name: "resume.pdf",
      mimeType: "application/pdf",
      bytes: read("resume.pdf"),
    });
    expect(parsed.text).toContain("Alex Chen resume fixture");
    expect(parsed.text).toContain("GraphQL API");
    expect(parsed.tokenEstimate).toBe(estimateTokens(parsed.text));
    expect(parsed.tokenEstimate).toBeGreaterThan(0);
  });

  it("extracts text from a real DOCX (mammoth)", async () => {
    const parsed = await parseUpload({
      name: "example.docx",
      mimeType:
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      bytes: read("example.docx"),
    });
    expect(parsed.text).toContain("Jordan Rivera");
    expect(parsed.text).toContain("failed payouts 38%");
  });

  it("decodes md and txt as utf-8", async () => {
    const md = await parseUpload({
      name: "style.md",
      mimeType: "text/markdown",
      bytes: read("style.md"),
    });
    expect(md.text).toContain("Voice guide");
    expect(md.text).toContain("One metric per paragraph");

    const txt = await parseUpload({
      name: "notes.txt",
      mimeType: "text/plain",
      bytes: read("notes.txt"),
    });
    expect(txt.text).toContain("forward-looking close");
  });

  it("rejects an unsupported type", async () => {
    await expect(
      parseUpload({ name: "photo.png", mimeType: "image/png", bytes: Buffer.from([1, 2, 3]) }),
    ).rejects.toBeInstanceOf(UnsupportedDocumentError);
  });
});
