import { z } from "zod";
import { strictZodSchema } from "./schema";
import type { FactsMeta, SurfaceMeta } from "./types";
export const settingsFacts: FactsMeta = {
  id: "settings.facts",
  title: "Settings context",
  description: "Bounded active configuration context.",
  surface: "settings",
  update: "material_change",
  facts: [
    {
      key: "caps.weekly",
      description: "Weekly classifier and enrichment caps.",
      schema: strictZodSchema(
        z
          .object({
            classifier: z.number().int().nonnegative(),
            enrichment: z.number().int().nonnegative(),
          })
          .strict(),
      ),
    },
    {
      key: "freshness.windows",
      description: "Freshness windows in hours.",
      schema: strictZodSchema(
        z
          .object({
            max_ingest_hours: z.number().int().positive(),
            instant_max_hours: z.number().int().positive(),
          })
          .strict(),
      ),
    },
    {
      key: "seniority.policy",
      description: "Accessible-role and small-company seniority policy.",
      schema: strictZodSchema(
        z
          .object({
            escalate_accessible_roles: z.boolean(),
            accessible_pm_max_years: z.number().int().min(1).max(50),
            small_company_carve_out: z.boolean(),
            small_company_max_employees: z.number().int().min(1).max(1_000_000),
          })
          .strict(),
      ),
    },
    {
      key: "settings.timezone",
      description: "Configured IANA timezone.",
      schema: strictZodSchema(z.string().min(1).max(100)),
    },
    {
      key: "poll_schedule.window",
      description: "Configured poll window.",
      schema: strictZodSchema(
        z
          .object({
            business_hours_only: z.boolean(),
            start_hour: z.number().int().min(0).max(23),
            end_hour: z.number().int().min(1).max(24),
            timezone: z.string().max(100),
            weekends: z.boolean(),
          })
          .strict(),
      ),
    },
    {
      key: "profile.present",
      description: "Whether an operator profile exists.",
      schema: strictZodSchema(z.boolean()),
    },
    {
      key: "scoring_directives.present",
      description: "Whether authoritative scoring directives are configured.",
      schema: strictZodSchema(z.boolean()),
    },
    {
      key: "models.configured",
      description: "Configured model roles, not credentials.",
      schema: strictZodSchema(z.array(z.string().max(120)).max(8)),
    },
  ],
};
export const settingsSurface: SurfaceMeta = {
  id: "settings",
  title: "Settings",
  description: "Policy and profile configuration.",
  location: { path: "/settings", label: "Settings" },
  capabilities: [
    "settings.facts",
    "settings.get_settings",
    "settings.set_freshness",
    "settings.set_caps",
    "settings.set_timezone",
    "settings.set_poll_schedule",
    "settings.set_filter_policy",
    "settings.update_profile",
    "nav.open_surface",
  ],
};
