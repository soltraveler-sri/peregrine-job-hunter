import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  EXAMPLE_PAYLOAD_FILES,
  OPERATOR_FILES,
  PAYLOAD_MARKER_PREFIX,
  PAYLOAD_MARKERS,
  payloadDecision,
  resolveOperatorFile,
  resolvePayloadPath,
  sha256,
  SHIPPED_PAYLOAD_SHA256,
  SHIPPED_PAYLOADS,
} from "./payload-guard";

const KEYS = Object.keys(EXAMPLE_PAYLOAD_FILES) as Array<keyof typeof EXAMPLE_PAYLOAD_FILES>;
const CURRENT = `# Directives\n${PAYLOAD_MARKERS.scoringDirectives}\nthe current revision\n`;

describe("shipped examples", () => {
  it("registers the hash of every example payload, newest first", () => {
    for (const key of KEYS) {
      const hash = sha256(readFileSync(EXAMPLE_PAYLOAD_FILES[key], "utf8"));
      expect(SHIPPED_PAYLOADS[key][0].sha256, EXAMPLE_PAYLOAD_FILES[key]).toBe(hash);
    }
  });

  it("each example carries exactly its own marker, and the newest entry names it", () => {
    for (const key of KEYS) {
      const text = readFileSync(EXAMPLE_PAYLOAD_FILES[key], "utf8");
      expect(text.split(PAYLOAD_MARKERS[key]).length, key).toBe(2);
      expect(text.split(PAYLOAD_MARKER_PREFIX).length, key).toBe(2);
      expect(PAYLOAD_MARKERS[key]).toContain(SHIPPED_PAYLOADS[key][0].marker);
    }
    expect(PAYLOAD_MARKERS.operatorProfile).not.toBe(PAYLOAD_MARKERS.scoringDirectives);
  });

  it("marks every example file as fictional", () => {
    for (const file of OPERATOR_FILES) {
      expect(readFileSync(`operator/examples/${file}`, "utf8"), file).toContain("FICTIONAL EXAMPLE");
    }
  });
});

describe("payloadDecision", () => {
  it("replaces an unedited shipped example", () => {
    const shipped = readFileSync(EXAMPLE_PAYLOAD_FILES.operatorProfile, "utf8");
    expect(SHIPPED_PAYLOAD_SHA256.operatorProfile).toContain(sha256(shipped));
    expect(payloadDecision("operatorProfile", shipped, "# my own profile")).toBe("replace");
  });

  it("reports a copy edited in the dashboard as diverged", () => {
    expect(payloadDecision("operatorProfile", "a profile with a hand edit", CURRENT)).toBe("diverged");
  });

  it("leaves a current copy, an edit on top of the same marker, or an absent copy alone", () => {
    expect(payloadDecision("scoringDirectives", CURRENT, CURRENT)).toBe("current");
    expect(payloadDecision("scoringDirectives", `${CURRENT}\nedited later`, CURRENT)).toBe("current");
    expect(payloadDecision("scoringDirectives", "  ", CURRENT)).toBe("missing");
    expect(payloadDecision("scoringDirectives", null, CURRENT)).toBe("missing");
  });
});

describe("file resolution", () => {
  it("reads operator/local/<file> when present, else the example", () => {
    const root = mkdtempSync(join(tmpdir(), "peregrine-operator-"));
    expect(resolveOperatorFile("tracks.json", root)).toBe("operator/examples/tracks.json");
    mkdirSync(join(root, "operator/local"), { recursive: true });
    writeFileSync(join(root, "operator/local/tracks.json"), "[]");
    expect(resolveOperatorFile("tracks.json", root)).toBe("operator/local/tracks.json");
    expect(resolveOperatorFile("gate-policy.json", root)).toBe("operator/examples/gate-policy.json");
  });

  it("lets --file override both for the payload push scripts", () => {
    expect(resolvePayloadPath("operatorProfile", [], "/nonexistent")).toBe(EXAMPLE_PAYLOAD_FILES.operatorProfile);
    expect(resolvePayloadPath("scoringDirectives", ["--file", "x.md"])).toBe("x.md");
  });
});
