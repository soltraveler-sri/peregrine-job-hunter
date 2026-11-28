import type { ReactNode } from "react";
import { getPollHealth } from "@/core/pipeline";
import {
  getFilterPolicy,
  getFreshnessPolicy,
  getLlmCaps,
  getLlmModels,
  getOperatorProfile,
  getPollSchedule,
  getScoringDirectives,
  getSeniorityPolicy,
  getSlackAlertChannel,
  getSteeringAutonomy,
  getGatePolicy,
  getGatePolicyOverrides,
  getTimezone,
  getTracks,
} from "@/core/settings";
import { enabledTracks } from "@/core/tracks";
import { envPresence } from "@/env";
import { getPayloadDivergence } from "@/core/config-upgrades";
import { resolveLlmConfig } from "@/llm/model-config";
import { DashboardShell } from "@/components/shell/DashboardShell";
import { Button, Panel, Telemetry, cx } from "@/components/ui";
import { timeAgo } from "@/lib/format";
import {
  saveCaps,
  saveFreshness,
  savePolicy,
  savePollSchedule,
  saveProfile,
  saveScoringDirectives,
  saveSeniorityPolicy,
  saveSlackAlertChannel,
  saveSteeringAutonomy,
  saveGatePolicy,
  saveTimezone,
  saveTracks,
} from "../actions";
import { SteeringFacts } from "./SteeringFacts";
import { SettingsTabs, type SettingsTabKey } from "./SettingsTabs";

export const metadata = { title: "Peregrine — Settings" };
export const dynamic = "force-dynamic";

/**
 * Settings (docs/history/DESIGN.md §10.3): filter-policy JSON editor with Zod validation
 * and a human-readable summary, routing thresholds, caps, timezone, the tracks
 * and gate-policy editors, and the candidate-profile editor — the primary interface for refining the enrichment
 * context (DB-backed; the repo file is only the original seed). V6.75 §D
 * groups the twelve controls into four tabbed sections (Profile / Filtering /
 * Schedule / System) so any knob is one screen away, not a scroll-hunt.
 */

interface SettingsParams {
  saved?: string;
  policyError?: string;
  capsError?: string;
  freshnessError?: string;
  tzError?: string;
  scheduleError?: string;
  seniorityError?: string;
  steeringError?: string;
  profileWarning?: string;
  tracksError?: string;
  gatePolicyError?: string;
}

/** Route a submit error (or profile warning) back to the tab that raised it. */
function tabForParams(params: SettingsParams): SettingsTabKey {
  if (params.policyError || params.freshnessError || params.seniorityError) return "filtering";
  if (params.capsError || params.tzError || params.scheduleError) return "schedule";
  if (params.steeringError) return "system";
  return "profile"; // profile, directives, tracks and gate policy
}

const GRID = "grid items-start gap-6 lg:grid-cols-2";

export default async function SettingsPage({
  searchParams,
}: {
  searchParams: Promise<SettingsParams>;
}) {
  const params = await searchParams;
  const poll = await getPollHealth();
  const [
    policy,
    caps,
    freshness,
    seniorityPolicy,
    models,
    timezone,
    profile,
    scoringDirectives,
    schedule,
    steeringAutonomy,
    slackAlertChannel,
    tracks,
    gatePolicyOverrides,
    gatePolicy,
  ] = await Promise.all([
    getFilterPolicy(),
    getLlmCaps(),
    getFreshnessPolicy(),
    getSeniorityPolicy(),
    getLlmModels(),
    getTimezone(),
    getOperatorProfile(),
    getScoringDirectives(),
    getPollSchedule(),
    getSteeringAutonomy(),
    getSlackAlertChannel(),
    getTracks(),
    getGatePolicyOverrides(),
    getGatePolicy(),
  ]);
  const activeTracks = enabledTracks(tracks);

  // A push found the DB copy edited here and kept it.
  const divergence = await getPayloadDivergence();
  const divergedLabels = [
    divergence.operatorProfile ? "candidate profile" : null,
    divergence.scoringDirectives ? "scoring directives" : null,
  ].filter(Boolean);

  const slackAppAvailable = envPresence().slackBot;
  const llmConfig = resolveLlmConfig();

  // ---- Profile ------------------------------------------------------------
  const profileSection = (
    <div className={GRID}>
      {divergedLabels.length > 0 && (
        <p
          role="status"
          className="rounded-[4px] px-3 py-2 font-mono text-xs text-bone lg:col-span-2 [border:1px_solid_rgba(231,226,216,0.3)]"
        >
          A newer repo revision of the {divergedLabels.join(" and ")} was not applied, because the copy
          here was edited in the dashboard. Merge the two by hand, then push with --force; the push
          clears this notice.
        </p>
      )}
      <Panel
        label="Candidate profile"
        hud
        aside={
          <span className="tlm">
            {profile?.updatedAt
              ? `updated ${timeAgo(new Date(profile.updatedAt))} ago`
              : "not set"}
          </span>
        }
      >
        <p className="mb-4 text-xs leading-relaxed text-ink-dim">
          This markdown <span className="text-ink">is</span> the enrichment context — the
          scorer judges every posting against it. Enrichment hard-stops if it is emptied or
          TODO-stubbed.
        </p>
        <form action={saveProfile} className="flex flex-col gap-3">
          <textarea
            name="markdown"
            rows={30}
            spellCheck={false}
            defaultValue={profile?.markdown ?? ""}
            placeholder="# Candidate profile — background, positioning, portfolio, criteria…"
            className="w-full resize-y rounded-[4px] border border-hairline-2 bg-black/40 p-4 font-mono text-[0.75rem] leading-relaxed text-body outline-none placeholder:text-faint focus:border-[rgba(231,226,216,0.32)]"
          />
          {params.profileWarning && (
            <p className="rounded-[4px] px-3 py-2 font-mono text-xs text-bone [border:1px_solid_rgba(231,226,216,0.3)]">
              saved — enrichment will not run until fixed: {params.profileWarning}
            </p>
          )}
          <Button type="submit" variant="ghost" className="self-start">
            Save profile
          </Button>
        </form>
      </Panel>

      <Panel
        label="Scoring directives"
        hud
        aside={<span className="tlm">{scoringDirectives.trim() ? "active" : "not set"}</span>}
      >
        <p className="mb-4 text-xs leading-relaxed text-ink-dim">
          Optional score-calibration markdown. When present it overrides conflicting profile
          guidance; the output schema stays fixed.
        </p>
        <form action={saveScoringDirectives} className="flex flex-col gap-3">
          <textarea
            name="markdown"
            rows={26}
            spellCheck={false}
            defaultValue={scoringDirectives}
            placeholder="# Scoring directives — role priorities, calibrated constraints, tie-breakers…"
            className="w-full resize-y rounded-[4px] border border-hairline-2 bg-black/40 p-4 font-mono text-[0.75rem] leading-relaxed text-body outline-none placeholder:text-faint focus:border-[rgba(231,226,216,0.32)]"
          />
          <Button type="submit" variant="ghost" className="self-start">
            Save directives
          </Button>
        </form>
      </Panel>

      <JsonEditorPanel
        label="Tracks"
        fileName="tracks.json"
        aside={`${activeTracks.length} enabled`}
        action={saveTracks}
        field="tracks"
        rows={24}
        value={JSON.stringify(tracks, null, 2)}
        error={params.tracksError}
        submitLabel="Validate & save tracks"
      >
        Job types the scorer sorts postings into, each with its own description, priority,
        routing, dealbreakers and policy overrides. The scorer picks one per posting, or
        &quot;none&quot; when nothing fits (stored, silent). Same format as{" "}
        <span className="font-mono text-ink-faint">operator/local/tracks.json</span>. Enabled:{" "}
        <span className="font-mono text-body">
          {activeTracks.map((track) => `${track.id} (p${track.priority})`).join(", ")}
        </span>
      </JsonEditorPanel>

      <JsonEditorPanel
        label="Gate policy overrides"
        fileName="gate-policy.json"
        aside={Object.keys(gatePolicyOverrides).length > 0 ? "overrides active" : "defaults"}
        action={saveGatePolicy}
        field="overrides"
        rows={16}
        value={JSON.stringify(gatePolicyOverrides, null, 2)}
        error={params.gatePolicyError}
        submitLabel="Validate & save policy"
      >
        What each gate finding costs: ceilings, adjustments, the pay floor and global
        dealbreakers. List only what changes; in a ceiling map, null removes a default. Save{" "}
        <span className="font-mono text-ink-faint">{"{}"}</span> to restore the defaults.
        <details className="mt-2">
          <summary className="tlm cursor-pointer">effective policy</summary>
          <pre className="mt-2 max-h-72 overflow-auto font-mono text-[0.7rem] text-mid">
            {JSON.stringify(gatePolicy, null, 2)}
          </pre>
        </details>
      </JsonEditorPanel>
    </div>
  );

  // ---- Filtering ----------------------------------------------------------
  const filteringSection = (
    <div className={GRID}>
      <Panel
        label="Filter policy"
        aside={<span className="tlm">validated against zod schema</span>}
      >
        <form action={savePolicy}>
          <div className="overflow-hidden rounded-[4px] border border-hairline-2 bg-black/40">
            <div className="flex items-center gap-2 border-b border-hairline px-3 py-2">
              <span
                className="size-2 rounded-full"
                style={{
                  background: params.policyError ? "var(--color-bone)" : "#5c6361",
                  boxShadow: params.policyError ? "var(--pg-dot-glow-fail)" : "none",
                }}
              />
              <span className="tlm">policy.json</span>
            </div>
            <textarea
              name="policy"
              rows={22}
              spellCheck={false}
              defaultValue={JSON.stringify(policy, null, 2)}
              className="w-full resize-y bg-transparent p-4 font-mono text-[0.75rem] leading-relaxed text-body outline-none placeholder:text-faint focus:border-[rgba(231,226,216,0.32)]"
            />
          </div>
          {params.policyError && (
            <p className="mt-2 rounded-[4px] px-3 py-2 font-mono text-xs text-bone [border:1px_solid_rgba(231,226,216,0.3)]">
              {params.policyError}
            </p>
          )}
          <div className="mt-4 flex items-center gap-3">
            <Button type="submit" variant="ghost">
              Validate &amp; save
            </Button>
            <span className="tlm">hard-excluded titles are never enriched or alerted</span>
          </div>
        </form>
      </Panel>

      <div className="flex flex-col gap-6">
        <Panel label="Active policy" hud>
          <div className="flex flex-col gap-3 text-xs leading-relaxed text-mid">
            <p>
              <span className="font-mono text-body">include</span>{" "}
              {policy.title.include.join(", ")}
            </p>
            <p>
              <span className="font-mono text-dim">hard-exclude</span>{" "}
              {policy.title.hardExclude.join(", ")}
            </p>
            <p>
              <span className="font-mono text-text-2">soft-exclude</span>{" "}
              {policy.title.softExclude.join(", ")}{" "}
              <span className="text-faint">(flagged, still scored)</span>
            </p>
            <hr className="horizon" />
            <p>
              remote-US → <Eligibility value={policy.location.remoteUs} />
              {" · "}other US → <Eligibility value={policy.location.otherUs} />
              {" · "}non-US → <Eligibility value={policy.location.nonUs} />
            </p>
            <p className="flex flex-wrap gap-1.5">
              {Object.entries(policy.location.hybridOrOnsiteStates).map(([state, el]) => (
                <span key={state} className="font-mono">
                  {state}:<Eligibility value={el} />
                </span>
              ))}
            </p>
          </div>
        </Panel>

        <Panel label="Routing thresholds">
          <div className="grid grid-cols-1 gap-4">
            <Telemetry label="Instant min" value={`score ≥ ${policy.routing.instantMin}`} />
            <Telemetry label="Digest min" value={`score ≥ ${policy.routing.digestMin}`} />
            <Telemetry
              label="Exceptional-only min"
              value={`score ≥ ${policy.routing.exceptionalOnlyMin}`}
            />
            <p className="text-xs text-ink-dim">
              soft locations raise the instant bar by one; edit inside{" "}
              <span className="font-mono text-ink-faint">routing</span> in the policy JSON.
            </p>
          </div>
        </Panel>

        <Panel label="Freshness">
          <form action={saveFreshness} className="flex flex-col gap-3">
            <label className="flex items-center justify-between gap-3">
              <span className="tlm">Hard exclude older than (h)</span>
              <input
                name="maxIngestAgeHours"
                type="number"
                min={1}
                defaultValue={freshness.maxIngestAgeHours}
                className="w-20 rounded-[4px] border border-hairline-2 bg-black/40 px-3 py-2.5 text-right font-mono text-sm text-body outline-none placeholder:text-faint focus:border-[rgba(231,226,216,0.32)]"
              />
            </label>
            <label className="flex items-center justify-between gap-3">
              <span className="tlm">Instant only if newer than (h)</span>
              <input
                name="instantMaxAgeHours"
                type="number"
                min={1}
                defaultValue={freshness.instantMaxAgeHours}
                className="w-20 rounded-[4px] border border-hairline-2 bg-black/40 px-3 py-2.5 text-right font-mono text-sm text-body outline-none placeholder:text-faint focus:border-[rgba(231,226,216,0.32)]"
              />
            </label>
            {params.freshnessError && (
              <p className="rounded-[4px] px-3 py-2 font-mono text-xs text-bone [border:1px_solid_rgba(231,226,216,0.3)]">
                {params.freshnessError}
              </p>
            )}
            <Button type="submit" variant="ghost" className="self-start">
              Save freshness
            </Button>
            <p className="text-xs text-ink-dim">
              Past the hard ceiling → <span className="font-mono text-ink-faint">stale</span> (no
              scoring or alert). Past the instant window but within the ceiling → digest only.
            </p>
          </form>
        </Panel>

        <Panel label="Seniority policy">
          <form action={saveSeniorityPolicy} className="flex flex-col gap-3">
            <label className="flex items-center justify-between gap-3">
              <span className="tlm">Small-company carve-out</span>
              <select
                name="smallCompanyCarveOut"
                defaultValue={seniorityPolicy.smallCompanyCarveOut ? "true" : "false"}
                className="rounded-[4px] border border-hairline-2 bg-black/40 px-3 py-2.5 font-mono text-sm text-body outline-none focus:border-[rgba(231,226,216,0.32)]"
              >
                <option value="true">on</option>
                <option value="false">off</option>
              </select>
            </label>
            <label className="flex items-center justify-between gap-3">
              <span className="tlm">Small company max employees</span>
              <input
                name="smallCompanyMaxEmployees"
                type="number"
                min={1}
                max={1_000_000}
                defaultValue={seniorityPolicy.smallCompanyMaxEmployees}
                className="w-24 rounded-[4px] border border-hairline-2 bg-black/40 px-3 py-2.5 text-right font-mono text-sm text-body outline-none focus:border-[rgba(231,226,216,0.32)]"
              />
            </label>
            {params.seniorityError && (
              <p className="rounded-[4px] px-3 py-2 font-mono text-xs text-bone [border:1px_solid_rgba(231,226,216,0.3)]">
                {params.seniorityError}
              </p>
            )}
            <Button type="submit" variant="ghost" className="self-start">
              Save seniority policy
            </Button>
          </form>
        </Panel>
      </div>
    </div>
  );

  // ---- Schedule -----------------------------------------------------------
  const scheduleSection = (
    <div className={GRID}>
      <div className="flex flex-col gap-6">
        <Panel label="Weekly caps">
          <form action={saveCaps} className="flex flex-col gap-3">
            <label className="flex items-center justify-between gap-3">
              <span className="tlm">Classifier / week</span>
              <input
                name="classifierWeekly"
                type="number"
                min={1}
                defaultValue={caps.classifierWeekly}
                className="w-20 rounded-[4px] border border-hairline-2 bg-black/40 px-3 py-2.5 text-right font-mono text-sm text-body outline-none placeholder:text-faint focus:border-[rgba(231,226,216,0.32)]"
              />
            </label>
            <label className="flex items-center justify-between gap-3">
              <span className="tlm">Enrichment / week</span>
              <input
                name="enrichmentWeekly"
                type="number"
                min={1}
                defaultValue={caps.enrichmentWeekly}
                className="w-20 rounded-[4px] border border-hairline-2 bg-black/40 px-3 py-2.5 text-right font-mono text-sm text-body outline-none placeholder:text-faint focus:border-[rgba(231,226,216,0.32)]"
              />
            </label>
            {params.capsError && (
              <p className="rounded-[4px] px-3 py-2 font-mono text-xs text-bone [border:1px_solid_rgba(231,226,216,0.3)]">
                {params.capsError}
              </p>
            )}
            <Button type="submit" variant="ghost" className="self-start">
              Save caps
            </Button>
            <p className="text-xs text-ink-dim">
              weekly pool (UTC, Mon-start); over cap → digest with{" "}
              <span className="font-mono text-ink-faint">cap_exceeded</span>, never an API call.
            </p>
          </form>
        </Panel>

        <Panel label="Timezone">
          <form action={saveTimezone} className="flex items-center gap-2">
            <input
              name="timezone"
              defaultValue={timezone}
              className="flex-1 rounded-[4px] border border-hairline-2 bg-black/40 px-3 py-2.5 font-mono text-sm text-body outline-none placeholder:text-faint focus:border-[rgba(231,226,216,0.32)]"
            />
            <Button type="submit" variant="ghost">
              Save
            </Button>
          </form>
          {params.tzError && (
            <p className="mt-2 rounded-[4px] px-3 py-2 font-mono text-xs text-bone [border:1px_solid_rgba(231,226,216,0.3)]">
              {params.tzError}
            </p>
          )}
        </Panel>
      </div>

      <Panel label="Polling schedule">
        <form action={savePollSchedule} className="flex flex-col gap-3">
          <label className="flex items-center justify-between gap-3">
            <span className="tlm">Business hours only</span>
            <select
              name="businessHoursOnly"
              defaultValue={schedule.businessHoursOnly ? "true" : "false"}
              className="rounded-[4px] border border-hairline-2 bg-black/40 px-3 py-2.5 font-mono text-sm text-body outline-none focus:border-[rgba(231,226,216,0.32)]"
            >
              <option value="true">yes</option>
              <option value="false">24h</option>
            </select>
          </label>
          <label className="flex items-center justify-between gap-3">
            <span className="tlm">Weekends</span>
            <select
              name="weekends"
              defaultValue={schedule.weekends ? "true" : "false"}
              className="rounded-[4px] border border-hairline-2 bg-black/40 px-3 py-2.5 font-mono text-sm text-body outline-none focus:border-[rgba(231,226,216,0.32)]"
            >
              <option value="false">off</option>
              <option value="true">on</option>
            </select>
          </label>
          <div className="flex items-center justify-between gap-3">
            <span className="tlm">Hours (start / end)</span>
            <span className="flex items-center gap-1.5">
              <input
                name="startHour"
                type="number"
                min={0}
                max={23}
                defaultValue={schedule.startHour}
                className="w-14 rounded-[4px] border border-hairline-2 bg-black/40 px-3 py-2.5 text-right font-mono text-sm text-body outline-none placeholder:text-faint focus:border-[rgba(231,226,216,0.32)]"
              />
              <span className="text-faint">–</span>
              <input
                name="endHour"
                type="number"
                min={1}
                max={24}
                defaultValue={schedule.endHour}
                className="w-14 rounded-[4px] border border-hairline-2 bg-black/40 px-3 py-2.5 text-right font-mono text-sm text-body outline-none placeholder:text-faint focus:border-[rgba(231,226,216,0.32)]"
              />
            </span>
          </div>
          <input
            name="timezone"
            defaultValue={schedule.timezone}
            className="rounded-[4px] border border-hairline-2 bg-black/40 px-3 py-2.5 font-mono text-sm text-body outline-none placeholder:text-faint focus:border-[rgba(231,226,216,0.32)]"
          />
          {params.scheduleError && (
            <p className="rounded-[4px] px-3 py-2 font-mono text-xs text-bone [border:1px_solid_rgba(231,226,216,0.3)]">
              {params.scheduleError}
            </p>
          )}
          <Button type="submit" variant="ghost" className="self-start">
            Save schedule
          </Button>
          <p className="text-xs text-ink-dim">
            default 09:00–21:00 America/New_York, weekdays. Off-hours postings are picked up
            when the window reopens.
          </p>
        </form>
      </Panel>
    </div>
  );

  // ---- System -------------------------------------------------------------
  const systemSection = (
    <div className={GRID}>
      <div className="flex flex-col gap-6">
        <Panel label="Steering autonomy">
          <form action={saveSteeringAutonomy} className="flex flex-col gap-3">
            <label className="flex items-center justify-between gap-3">
              <span className="tlm">When steering takes action</span>
              <select
                name="userMinimumMode"
                defaultValue={steeringAutonomy.userMinimumMode ?? "default"}
                className="rounded-[4px] border border-hairline-2 bg-black/40 px-3 py-2.5 font-mono text-sm text-body outline-none focus:border-[rgba(231,226,216,0.32)]"
              >
                <option value="default">execute eligible actions immediately</option>
                <option value="Optimistic chain">execute in a visible trail</option>
                <option value="Gated suffix">show me the trail first</option>
                <option value="Plan preview">preview durable changes</option>
              </select>
            </label>
            {params.steeringError && (
              <p className="rounded-[4px] px-3 py-2 font-mono text-xs text-bone [border:1px_solid_rgba(231,226,216,0.3)]">
                {params.steeringError}
              </p>
            )}
            <Button type="submit" variant="ghost" className="self-start">
              Save steering preference
            </Button>
            <p className="text-xs text-ink-dim">
              Can only make steering more cautious than the product default; never removes a
              required confirmation.
            </p>
          </form>
        </Panel>

        <Panel label="Models">
          <div className="grid grid-cols-1 gap-4">
            <Telemetry
              label="Chat agent"
              value={`${llmConfig.agent.model}${llmConfig.agent.effort ? ` · ${llmConfig.agent.effort}` : ""}`}
            />
            <Telemetry
              label="Enrichment"
              value={`${llmConfig.enrichment.model}${llmConfig.enrichment.effort ? ` · ${llmConfig.enrichment.effort}` : ""}`}
            />
            <Telemetry
              label="Classifier"
              value={`${llmConfig.classifier.model}${llmConfig.classifier.effort ? ` · ${llmConfig.classifier.effort}` : ""}`}
            />
          </div>
          <p className="mt-3 font-mono text-[9px] uppercase tracking-[0.2em] text-dim">
            Set via env: LLM_&#123;AGENT,ENRICHMENT,CLASSIFIER&#125;_&#123;MODEL,EFFORT&#125;
          </p>
        </Panel>
      </div>

      <Panel label="Slack alert channel">
        <p className="mb-4 text-xs leading-relaxed text-ink-dim">
          Optional channel for bot-posted alerts. Digest and heartbeat messages use the bot when it
          is configured, otherwise they use the incoming webhook.
        </p>
        <form action={saveSlackAlertChannel} className="flex flex-col gap-3">
          <label className="flex flex-col gap-1.5">
            <span className="tlm">Alert channel id</span>
            <input
              name="slackAlertChannel"
              defaultValue={slackAlertChannel ?? ""}
              placeholder="C0123ABCD"
              disabled={!slackAppAvailable}
              className="rounded-[4px] border border-hairline-2 bg-black/40 px-3 py-2.5 font-mono text-sm text-body outline-none placeholder:text-faint focus:border-[rgba(231,226,216,0.32)] disabled:opacity-40"
            />
          </label>
          <Button type="submit" variant="ghost" className="self-start" disabled={!slackAppAvailable}>
            Save Slack channel
          </Button>
        </form>
      </Panel>
    </div>
  );

  return (
    <DashboardShell active="settings" title="Settings" pollAgeMinutes={poll.lastPollAgeMinutes}>
      <SteeringFacts
        snapshot={{
          "caps.weekly": {
            classifier: caps.classifierWeekly,
            enrichment: caps.enrichmentWeekly,
          },
          "freshness.windows": {
            max_ingest_hours: freshness.maxIngestAgeHours,
            instant_max_hours: freshness.instantMaxAgeHours,
          },
          "seniority.policy": {
            small_company_carve_out: seniorityPolicy.smallCompanyCarveOut,
            small_company_max_employees: seniorityPolicy.smallCompanyMaxEmployees,
          },
          "settings.timezone": timezone,
          "poll_schedule.window": {
            business_hours_only: schedule.businessHoursOnly,
            start_hour: schedule.startHour,
            end_hour: schedule.endHour,
            timezone: schedule.timezone,
            weekends: schedule.weekends,
          },
          "profile.present": Boolean(profile),
          "scoring_directives.present": Boolean(scoringDirectives.trim()),
          "models.configured": Object.keys(models),
        }}
      />
      <div className="flex flex-col gap-6">
        {params.saved && (
          <p className="rounded-[4px] px-3 py-2 font-mono text-xs text-mid [border:1px_solid_rgba(231,226,216,0.14)]">
            {params.saved} saved — the pipeline reads settings every run, no deploy needed
          </p>
        )}

        <SettingsTabs
          initialTab={tabForParams(params)}
          sections={{
            profile: profileSection,
            filtering: filteringSection,
            schedule: scheduleSection,
            system: systemSection,
          }}
        />
      </div>
    </DashboardShell>
  );
}

/** A validated JSON editor, styled like the filter-policy editor. */
function JsonEditorPanel(props: {
  label: string;
  fileName: string;
  aside: string;
  action: (formData: FormData) => Promise<void>;
  field: string;
  rows: number;
  value: string;
  error?: string;
  submitLabel: string;
  children: ReactNode;
}) {
  return (
    <Panel label={props.label} hud aside={<span className="tlm">{props.aside}</span>}>
      <div className="mb-4 text-xs leading-relaxed text-ink-dim">{props.children}</div>
      <form action={props.action} className="flex flex-col gap-3">
        <div className="overflow-hidden rounded-[4px] border border-hairline-2 bg-black/40">
          <div className="flex items-center gap-2 border-b border-hairline px-3 py-2">
            <span
              className="size-2 rounded-full"
              style={{
                background: props.error ? "var(--color-bone)" : "#5c6361",
                boxShadow: props.error ? "var(--pg-dot-glow-fail)" : "none",
              }}
            />
            <span className="tlm">{props.fileName}</span>
          </div>
          <textarea
            name={props.field}
            rows={props.rows}
            spellCheck={false}
            defaultValue={props.value}
            className="w-full resize-y bg-transparent p-4 font-mono text-[0.75rem] leading-relaxed text-body outline-none placeholder:text-faint"
          />
        </div>
        {props.error && (
          <p className="rounded-[4px] px-3 py-2 font-mono text-xs text-bone [border:1px_solid_rgba(231,226,216,0.3)]">
            {props.error}
          </p>
        )}
        <Button type="submit" variant="ghost" className="self-start">
          {props.submitLabel}
        </Button>
      </form>
    </Panel>
  );
}

function Eligibility({ value }: { value: string }) {
  const tone =
    value === "eligible"
      ? "text-mid"
      : value === "soft"
        ? "text-text-2"
        : value === "exceptional_only"
          ? "text-bone"
          : "text-dim";
  return <span className={cx("font-mono", tone)}>{value.replace(/_/g, " ")}</span>;
}
