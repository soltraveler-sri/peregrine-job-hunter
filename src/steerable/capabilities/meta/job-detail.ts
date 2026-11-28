import { z } from "zod";
import { strictZodSchema } from "./schema";
import type { FactsMeta, SurfaceMeta } from "./types";

export const jobDetailFacts: FactsMeta = {
  id: "job_detail.facts", title: "Job detail context", description: "Current bounded opportunity-detail context.", surface: "job-detail", update: "material_change",
  facts: [
    { key: "job.id", description: "Current job ID.", schema: strictZodSchema(z.uuid()) },
    { key: "job.title", description: "Current job title.", schema: strictZodSchema(z.string().max(200)) },
    { key: "job.company", description: "Current company name.", schema: strictZodSchema(z.string().max(160).nullable()) },
    { key: "job.score", description: "Latest score.", schema: strictZodSchema(z.number().int().min(0).max(10).nullable()) },
    { key: "job.status", description: "Pipeline status.", schema: strictZodSchema(z.string().max(30)) },
    { key: "job.track_status", description: "Funnel stage when tracked.", schema: strictZodSchema(z.string().max(30).nullable()) },
    { key: "job.route", description: "Notification route.", schema: strictZodSchema(z.string().max(30).nullable()) },
    { key: "job.apply_url_present", description: "Whether an apply URL exists.", schema: strictZodSchema(z.boolean()) },
    { key: "job.gate_readouts", description: "The judge's gate and double-read readout lines.", schema: strictZodSchema(z.array(z.string().max(600)).max(6)) },
  ],
};
export const jobDetailSurface: SurfaceMeta = { id: "job-detail", title: "Job detail", description: "Opportunity detail and triage.", location: { path: "/jobs/[id]", label: "Target" }, capabilities: ["job_detail.facts", "jobs.get_job", "jobs.set_track_status", "jobs.set_status", "nav.open_surface"] };
