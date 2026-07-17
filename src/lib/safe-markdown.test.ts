import { describe, expect, it } from "vitest";
import { parseInlineMarkdown, parseSafeMarkdown, safeMarkdownHref } from "./safe-markdown";

describe("safe Markdown", () => {
  it("parses headings, emphasis, links, and lists", () => {
    const blocks = parseSafeMarkdown(
      "## About\n\n**Build carefully** with [the team](https://example.com).\n\n- First\n- Second",
    );

    expect(blocks.map((block) => block.type)).toEqual(["heading", "paragraph", "list"]);
    expect(blocks[0]).toMatchObject({ type: "heading", depth: 2 });
    expect(blocks[1]).toMatchObject({
      type: "paragraph",
      children: [
        { type: "strong" },
        { type: "text", value: " with " },
        { type: "link", href: "https://example.com" },
        { type: "text", value: "." },
      ],
    });
    expect(blocks[2]).toMatchObject({ type: "list", ordered: false });
  });

  it("rejects executable and protocol-relative link targets", () => {
    expect(safeMarkdownHref("javascript:alert(1)")).toBeNull();
    expect(safeMarkdownHref("data:text/html,payload")).toBeNull();
    expect(safeMarkdownHref("//evil.example")).toBeNull();
    expect(safeMarkdownHref("/jobs/123")).toBe("/jobs/123");
  });

  it("keeps raw HTML as inert text", () => {
    expect(parseInlineMarkdown('<img src=x onerror="alert(1)">')).toEqual([
      { type: "text", value: '<img src=x onerror="alert(1)">' },
    ]);
  });

  it("collapses doubled-bold asterisk runs without leaking asterisks", () => {
    expect(parseInlineMarkdown("****What You'll Do****")).toEqual([
      { type: "strong", children: [{ type: "text", value: "What You'll Do" }] },
    ]);
    expect(parseInlineMarkdown("plain **bold** tail")).toEqual([
      { type: "text", value: "plain " },
      { type: "strong", children: [{ type: "text", value: "bold" }] },
      { type: "text", value: " tail" },
    ]);
  });
});
