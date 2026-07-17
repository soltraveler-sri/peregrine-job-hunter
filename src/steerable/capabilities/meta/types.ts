import type { FactEntry, ReadToolDeclaration, SurfaceDeclaration } from "@steerable/core";

export type ReadToolMeta<Params = unknown> = Omit<ReadToolDeclaration<Params>, "query">;

export interface FactsMeta {
  id: string;
  title: string;
  description: string;
  surface: string;
  facts: FactEntry[];
  update: "on_registration" | "material_change";
}

export type SurfaceMeta = SurfaceDeclaration;
