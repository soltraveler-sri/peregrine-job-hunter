import { describe, expect, it } from "vitest";

describe("stripControlChars", () => {
  it("removes terminal escape sequences but keeps newlines and tabs", async () => {
    const { stripControlChars, htmlToText } = await import("./jobs");
    expect(stripControlChars("a\u001b]0;pwned\u0007b\tc\nd\u009be")).toBe("a]0;pwnedb\tc\nde");
    expect(htmlToText("<p>Title\u001b[2J</p>")).not.toContain("\u001b");
  });
});
