import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(path, "utf8");

const actionFiles = [
  "src/app/(dashboard)/actions.ts",
  "src/app/(dashboard)/intercepts/tracker-actions.ts",
];

const interactionFiles = [
  "src/app/(dashboard)/intercepts/InterceptsBoard.tsx",
  "src/app/(dashboard)/jobs/[id]/page.tsx",
  "src/app/(dashboard)/jobs/[id]/letter/page.tsx",
  "src/app/(dashboard)/watchlist/page.tsx",
  "src/app/(dashboard)/settings/page.tsx",
  "src/app/(dashboard)/ops/page.tsx",
];

const actionCallerFiles = [
  ...interactionFiles,
  "src/app/(dashboard)/watchlist/CompaniesRegister.tsx",
];

describe("dashboard functional wiring", () => {
  it("keeps every exported dashboard Server Action attached to a UI caller", () => {
    const actions = actionFiles.flatMap((path) =>
      [...read(path).matchAll(/^export async function (\w+)/gm)].map((match) => match[1]),
    );
    const ui = actionCallerFiles.map(read).join("\n");

    expect(actions.length).toBeGreaterThan(0);
    for (const action of actions) {
      expect(ui, `${action} has no dashboard UI caller`).toMatch(new RegExp(`\\b${action}\\b`));
    }
  });

  it("publishes steering context on every dashboard page, including letter drafting", () => {
    for (const path of interactionFiles.slice(1)) {
      expect(read(path), `${path} has no SteeringFacts publisher`).toContain("<SteeringFacts");
    }
    expect(read(interactionFiles[0])).toContain("<SteeringFacts");
    expect(read("src/app/(dashboard)/layout.tsx")).toContain("<SteeringPanel />");
  });

  it("wires the seniority policy editor through its action and validated mutation", () => {
    const settingsPage = read("src/app/(dashboard)/settings/page.tsx");
    const actions = read(actionFiles[0]);
    const mutations = read("src/core/mutations/settings.ts");

    expect(settingsPage).toContain("action={saveSeniorityPolicy}");
    for (const field of [
      "escalateAccessibleRoles",
      "accessiblePmMaxYears",
      "smallCompanyCarveOut",
      "smallCompanyMaxEmployees",
    ]) {
      expect(settingsPage).toContain(`name=\"${field}\"`);
      expect(actions).toContain(`formData.get(\"${field}\")`);
    }
    expect(actions).toContain("await setSeniorityPolicyMutation(parsed.data)");
    expect(mutations).toContain("seniorityPolicySchema");
  });

  it("updates the attached draft slot and reports a missing draft", () => {
    const actions = read(actionFiles[0]);
    expect(actions).toContain(".returning({ id: letterDrafts.id })");
    expect(actions).toContain("error=draft+not+found");
  });
});
