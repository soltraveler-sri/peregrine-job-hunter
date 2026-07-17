"use client";
import { SteeringFacts as Publisher } from "@/steerable/client";
export function SteeringFacts({ snapshot }: { snapshot: Record<string, unknown> }) { return <Publisher surfaceId="intercepts" factsId="intercepts.facts" snapshot={snapshot} />; }
