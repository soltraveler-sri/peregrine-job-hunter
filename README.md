# Peregrine

Peregrine is a personal, AI-native job-market instrument built to decide what deserves attention, not merely collect postings. Every weekday it watches the market through multiple board and feed adapters, applies deterministic freshness and policy filters, scores qualified roles against a database-backed candidate profile and explicit scoring directives, and routes each result to an instant Slack alert, a digest, or silence. When a role is worth pursuing, a Letter Workspace drafts a cover letter with the candidate in chat—grounded in their uploaded materials and custom instructions—and exposes the product through a conforming Steerable Apps integration with policy gates, a durable action ledger, and executable undo.

## What it does

The product is deliberately opinionated about interruption, cost, and evidence. Its main design work lives in the thresholds and boundaries: which uncertainty merits a model call, what score earns a phone notification, when an old posting is no longer urgent, and which actions can honestly be reversed.

### Watch, normalize, and filter

Board and feed adapters translate provider-specific payloads into one canonical posting shape. Deterministic title, location, employment-type, deduplication, and freshness rules run before probabilistic work. A malformed posting is isolated; a failing source does not stop the rest of a poll; a first poll cannot flood the system with an old back catalog.

### Score against explicit judgment

Qualified postings are enriched against a DB-backed profile, an editable scoring-directives document, and structured policies. The output contract includes a calibrated 1–10 score, a short rationale, extraction facts, and flags. Daily classifier and enrichment caps are enforced in the database, so serverless restarts cannot reset the budget.

### Route attention, not inventory

Routing combines score bands with location policy, freshness, seniority context, and cost-cap outcomes. High-fit, fresh roles can alert immediately; worthwhile roles collect in a digest; low-signal roles remain searchable without asking for attention. Slack delivery is idempotent at the database boundary, and failed sends remain retriable.

### Draft cover letters with the candidate, from real materials

The Letter Workspace is a chat surface for authoring a cover letter for one connected job. The candidate keeps a small context library—resume, cover-letter examples, portfolio, style guide—and custom instructions that apply to every conversation. The model drafts *with* the user against those materials, revising in chat; nothing is sent until the user approves and attaches the draft to the job, where it travels with the target everywhere.

### Steer the product in natural language

The authenticated dashboard implements the Minimal conformance level of the Steerable Apps draft protocol. Natural-language requests resolve through a typed capability registry and explicit policy decisions. Mutations are recorded before execution, reversible actions carry executable inverses or snapshots, and irreversible or quota-consuming actions say so before they run. See [the conformance report](./docs/STEERABLE_CONFORMANCE.md) and [integration plan](./STEERABLE_INTEGRATION.md).

### Measure model quality

Offline tests pin deterministic behavior. Separate eval harnesses measure the judgment surfaces that unit tests cannot: enrichment quality across model/effort arms and deterministic steering behavior across routing, policy, reversibility, cross-surface, and context fixtures.

## Product tour

<!-- Screenshot capture requirements:
- docs/screenshots/intercepts.png — Show the authenticated Intercepts surface with all attention-temperature columns visible, several scored role cards, freshness/route signals, and no personal or live-company data.
- docs/screenshots/opportunity-detail.png — Show one fictional opportunity detail with score, concise rationale, extraction facts, route/freshness state, and any attached workspace cover-letter draft.
- docs/screenshots/steering-undo.png — Show the steering panel after a reversible multi-step request, including typed action activity, the policy decision, and a visible successful Undo all result.
- docs/screenshots/ops.png — Show the Ops surface with adapter/pipeline health, recent run telemetry, freshness evidence, and model-cap usage using sanitized fixture data.
-->

![Intercepts dashboard placeholder](docs/screenshots/intercepts.png)

![Opportunity detail placeholder](docs/screenshots/opportunity-detail.png)

![Steering and undo placeholder](docs/screenshots/steering-undo.png)

![Operations dashboard placeholder](docs/screenshots/ops.png)

## Architecture

```mermaid
flowchart LR
  C[Weekday schedule] --> A[Board + feed adapters]
  A --> N[Canonical normalize + dedupe]
  N --> F[Freshness + deterministic filter]
  F --> E[Model enrichment]
  P[(Profile + directives + policies)] --> E
  E --> R[Cost + freshness + routing gates]
  R -->|instant| I[Slack alert]
  R -->|digest| D[Slack digest]
  R -->|none| S[Searchable silence]

  U[Natural-language request] --> G[Typed capability registry + policy]
  G --> X[Read or execute]
  X --> L[(Durable ledger + undo)]
  X -. steers .-> F
  X -. steers .-> P
```

The provider-aware code ends at the adapter boundary. Downstream filtering, enrichment, routing, notification, and steering operate on canonical types and DB-backed configuration.

## Scope

Peregrine is a single-user product, not a multi-tenant recruiting platform. Its password/OAuth gate, policies, action ledger, and letter context library are designed for one trusted user. The location model and shipped feed defaults are scoped to the US job market; internationalization would require deliberate schema and policy work, not a label change.

It is built for one user, engineered like a product: explicit budgets, observable failure states, idempotent delivery, bounded work, honest reversibility, and measured model behavior.

## Quickstart

Prerequisites: Node.js 20.9 or newer, npm, and a Neon Postgres database. The starter watchlist import resolves public job-board URLs, so that seed step needs outbound network access.

```bash
npm ci
cp .env.example .env.local
```

Set these values in `.env.local` before continuing:

- `DATABASE_URL` — required for migrations, seeds, the dashboard, and runtime data. Neon URLs use the serverless HTTP driver; any other Postgres (including a local `postgresql://localhost:5432/peregrine`) automatically uses node-postgres.
- `DASHBOARD_PASSWORD` — required for password login.
- `ANTHROPIC_API_KEY` — required for the default models. Every model slot is env-configurable (`LLM_{AGENT,ENRICHMENT,CLASSIFIER}_{MODEL,EFFORT}`), and the enrichment and classifier slots accept OpenAI models too (e.g. `LLM_ENRICHMENT_MODEL=gpt-5.6-terra` with `OPENAI_API_KEY`). The steering agent slot currently requires an Anthropic model — misconfiguring it fails with a clear message rather than degrading silently.

Initialize a fresh database in this order:

```bash
npm run db:migrate
npm run db:seed-settings
npm run seed:feeds
npm run seed:watchlist -- fixtures/starter-watchlist.csv
npm run profile:push
npm run scoring-directives:push
```

The settings, feed, and watchlist seeds are insert-safe. `profile:push` and `scoring-directives:push` intentionally refuse to overwrite an existing DB-edited value unless you pass `--force`.

Start the app and open [http://localhost:3000/login](http://localhost:3000/login):

```bash
npm run dev
```

Log in with `DASHBOARD_PASSWORD`.

### Optional integrations and graceful degradation

- `SLACK_WEBHOOK_URL`: without it, the pipeline still filters, scores, routes, and stores jobs. Instant sends return `not_configured`; digests are skipped without marking candidates sent, so the dashboard remains the review surface.
- `SLACK_BOT_TOKEN` + `SLACK_SIGNING_SECRET`: the optional Slack app for the interactive cover-letter flow (see below). Absent, alerts keep using the incoming webhook and the Settings toggle stays disabled — nothing about the alert path changes.
- `THEIRSTACK_API_KEY`: without it, the seeded TheirStack sources remain visible but disabled. The adapter is soft-skipped with no request, cost, or failure increment; board adapters and other enabled feeds continue.
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_ALLOWED_EMAILS`: Google login appears only when all three are set. Password login remains available when they are absent.
- `CRON_SECRET`: local dashboard use does not need it, but `/api/poll`, `/api/digest`, and `/api/heartbeat` require `Authorization: Bearer $CRON_SECRET`. Set it in Vercel for scheduled operation.

Vercel reads the three schedules in [`vercel.json`](./vercel.json). Add `DATABASE_URL`, `DASHBOARD_PASSWORD`, `ANTHROPIC_API_KEY`, and `CRON_SECRET` to the project; add Slack, TheirStack, or Google OAuth values only for the integrations you intend to use. Vercel Cron supplies the bearer header automatically when `CRON_SECRET` is configured.

### Slack app setup (interactive cover letters)

The instant-alert webhook cannot do buttons, threads, or file uploads, so the interactive cover-letter flow (draft → revise → approve, entirely inside a Slack thread) needs a real Slack app. It is entirely optional and **off by default** — without it, alerts keep using the incoming webhook unchanged.

1. **Create an app** at [api.slack.com/apps](https://api.slack.com/apps) → *From scratch*, in your workspace.
2. **Bot token scopes** (OAuth & Permissions): `chat:write` (post alerts, threaded replies), `files:write` (upload the letter document), and `channels:history` (read thread replies in a public alert channel; use `groups:history` for a private channel). Install the app and copy the **Bot User OAuth Token** (`xoxb-…`) into `SLACK_BOT_TOKEN`.
3. **Signing secret**: from *Basic Information → App Credentials*, copy the **Signing Secret** into `SLACK_SIGNING_SECRET`. Both endpoints verify every request's HMAC signature against it (raw body, `v0` scheme, 300s replay window).
4. **Interactivity & Shortcuts**: enable it and set the Request URL to `https://<your-app>/api/slack/interactions`.
5. **Event Subscriptions**: enable it, set the Request URL to `https://<your-app>/api/slack/events` (it answers Slack's `url_verification` challenge), and subscribe to the bot event `message.channels` (or `message.groups` for a private channel).
6. **Invite the bot** to your alert channel and copy that channel's id (e.g. `C0123ABCD`).
7. In Peregrine **Settings → Slack cover letter**, paste the channel id and turn the toggle **on**. From then on, instant alerts post via the bot to that channel (with a thread anchor) and carry a **Cover letter** button; digests and the heartbeat also prefer the bot path, falling back to the webhook when it isn't configured. The `APP_BASE_URL` env var (optional) sets the absolute link the bot posts back for the approved letter.

Turning the toggle off, or removing the bot token, restores the exact webhook alert behavior.

### Running entirely on localhost (no Vercel)

Nothing in the pipeline requires Vercel — it provides hosting and cron ticks, and both are replaceable locally:

1. Point `DATABASE_URL` at any Postgres (a local instance or Docker container works; the node-postgres driver is selected automatically for non-Neon hosts).
2. Complete the quickstart above (`db:migrate`, seeds, `npm run dev`).
3. In a second terminal, run the local scheduler: `npm run dev:cron`. It replays the production cron cadence (poll every 10 minutes, digest twice hourly, daily heartbeat) against your dev server using `CRON_SECRET` from `.env.local`. The in-app polling window (Settings → polling schedule) still governs when polls actually do work — the runner only supplies the ticks, exactly as Vercel Cron does in production.

Everything else (Slack, TheirStack, Google login) degrades gracefully as described above, so the minimum viable local run is: Postgres + `DASHBOARD_PASSWORD` + one model provider key.

## Evaluation

`npm run evals:enrichment -- --dry-run` performs a no-cost preflight and prints the exact provider-call plan. A real run evaluates the production enrichment function over committed captured and explicitly labeled synthetic cases. Model and reasoning-effort arms can be compared A/B against the same case set and rubric judge; scoring covers expected bands, required/forbidden flags, exact extraction facts, rationale quality, and outward-copy safety. Repeated small subsets expose band flips, while provenance hashes make prompt, profile, directive, policy, and model drift attributable between result files. See [the enrichment methodology](./evals/enrichment/README.md).

`npm run evals:steerable` runs the deterministic protocol fixture suite through the reference runner. It covers intent routing, policy decisions, reversibility, cross-surface continuation, and facts context without live model calls or database writes. Model-layer routing remains outside that deterministic claim, which is documented in [the coverage record](./evals/steerable/COVERAGE.md).

These evals stay outside ordinary CI: enrichment needs provider access, while the steering suite needs a separate Steerable Protocol reference checkout. CI instead runs type checking, lint, the full offline Vitest suite, and a production build.

## License

[MIT](./LICENSE) © Peregrine contributors.
