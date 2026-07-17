import { describe, expect, it } from "vitest";
import { createEcosystemAdapter } from "@steerable/core";
import { createServerRegistry } from "@/steerable/registry.server";
import { buildLoopToolSet, wireName } from "@/steerable/runtime/loop.server";

describe("registry provider wire-name convergence", () => {
  it("maps every offered registry tool to a valid reversible wire name", () => {
    const registry = createServerRegistry();
    const adapter = createEcosystemAdapter(registry, "creative-tool");
    const { tools, registryIdByWireName } = buildLoopToolSet(registry, adapter.toolSchemas);
    const offeredRegistryIds = [
      ...Object.keys(adapter.toolSchemas),
      ...registry
        .getAllReadTools()
        .filter((tool) => tool.params.jsonSchema !== undefined)
        .map((tool) => tool.id),
    ];

    expect(tools).toHaveLength(offeredRegistryIds.length);
    for (const registryId of offeredRegistryIds) {
      const providerName = wireName(registryId);
      expect(providerName).toMatch(/^[a-zA-Z0-9_-]{1,128}$/);
      expect(registryIdByWireName.get(providerName)).toBe(registryId);
    }
  });

  it("throws when distinct registry ids collide on one provider wire name", () => {
    const registry = createServerRegistry({}, {}, {}, [], []);
    const schema = {
      description: "collision test",
      inputSchema: { type: "object", additionalProperties: false },
    };
    expect(() =>
      buildLoopToolSet(registry, {
        "alpha.beta__gamma": schema,
        "alpha__beta.gamma": schema,
      }),
    ).toThrow(/provider tool name collision/i);
  });
});
