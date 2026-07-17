"use client";
import { SteeringFacts as Publisher } from "@/steerable/client";
export function SteeringFacts({ snapshot }: { snapshot: Record<string, unknown> }) { return <Publisher surfaceId="job-detail" factsId="job_detail.facts" snapshot={snapshot} />; }
