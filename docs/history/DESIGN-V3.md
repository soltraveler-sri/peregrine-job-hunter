> **Historical design document from the original build; may not match the current code.**
> The letter page and the Operator materials library it describes were removed.

# Peregrine — Design V3 (Falcon × B-21)

> **The working reference for the UI re-skin.** This grounds the
> original design-system handoff (tokens, component guidance, and prototypes)
> in *this* codebase and feature set. Where the
> handoff and the live product disagree, this file is the resolution. Read it
> before touching any surface. The visual language here **supersedes** the
> "low-observable cyan" identity in `IDENTITY.md` / `DESIGN.md §UI` /
> `DESIGN-V2.md §UI`; the architecture/feature specs in those files still stand.

---

## 0. What changed and why

The handoff defines a new aesthetic — **"Falcon × B-21": a natural-stealth
precision instrument.** Its one law is **brightness is signal**: luminance, not
color, encodes importance. Bone-white `#E7E2D8` is sacred and rare; everything
else recedes through neutral greys into near-black. Surfaces *blend* (soft
gradients, hairline light-rules) instead of *boxing* (borders, cards).

Two prototypes are authoritative — they represent the final, refined intent:

1. **The Drift/Strata/Sweep kanban** (filed under `Watchlist Kanban.dc.html`,
   but **actually designed for the primary opportunities surface**). It is the
   user's daily cockpit: every scored role, arranged by *state of
   attention*.
2. **Ops** (`Ops.dc.html`) — the engine readout.

Everything else is extrapolated from `DESIGN_SYSTEM.md §8`. Explicitly
**discarded**: the handoff's `Peregrine Inbox.dc.html` two-pane prototype — it
was a mislabeled, outdated draft confused with the kanban. Do not implement it.

### Surface remap (live route → V3 intent)

| Live route | V3 surface | Source | Role |
|---|---|---|---|
| `/inbox` | **`/intercepts`** | the kanban prototype | **Primary.** Scored roles as a kanban of attention/lifecycle stages. The default daily surface. |
| `/jobs/[id]`, `/jobs/[id]/letter` | Opportunity detail / letter | extrapolated (alert-card + score-numeral) | The locked target, opened from a card. |
| `/watchlist` | **Watchlist** | extrapolated (registers) | Demoted to a *company-management* surface (add / import / resolve / discovered / edit). No kanban. |
| `/operator` | **Operator** | extrapolated | Materials library (resume, letter blocks, playbook) + agent. |
| `/settings` | **Settings** | extrapolated (§8: "dimmest surface") | Policy, thresholds, caps, freshness, schedule, profile. |
| `/ops` | **Ops** | the Ops prototype | Pipeline / economy / telemetry readout. |
| `/` , `/login` | Landing / login | extrapolated | Brand + cold-start. |
| `/design/*` | (removed) | — | The old cyan mock; deleted — DESIGN-V3 + the handoff replace it. |

"Inbox" is renamed **Intercepts** — it carries weight as the primary surface and
is on-brand ("autonomous role intercept"). Nav order:
**INTERCEPTS · WATCHLIST · OPERATOR · SETTINGS · OPS**.

---

## 1. The five laws (non-negotiable)

1. **Brightness is signal.** Bone `#E7E2D8` only where something genuinely
   demands attention (a hot/fresh high-fit role, a failing source, the score, a
   total). A screen where many things are bright is broken.
2. **Surfaces blend; they do not box.** No hard borders or card outlines.
   Sections are parted by **graded washes** and **hairline light-rules** (a line
   of light that fades to nothing at both ends). One **console panel** per surface.
3. **The palette is neutral.** Bone → platinum → greys → black. No chromatic
   accent. The only warmth is the bronze rim-light *inside the emblem* — a
   material property, never a UI state. No red/green/amber status colors; use
   brightness + a hairline instead. **Negative states (failing/stale) render as
   bone brightness**, not as a warning hue.
4. **Three voices, strictly cast.** **Cormorant** (serif) = display: wordmark,
   titles, the score numeral, italic taglines. **Hanken Grotesk** = UI body,
   names, prose. **JetBrains Mono** = *all* telemetry: labels, counts,
   timestamps, figures, statuses — wide-tracked.
5. **Earned minimalism.** Density is fine (telemetry surfaces especially) but
   never decorative. Silence (calm grey) is the default; brightness is spent
   sparingly. One primary (bone) action per view at most.

---

## 2. Tokens → code

Tokens live in `src/app/globals.css`. We keep **Tailwind v4** (`@import
"tailwindcss"` + `@theme`). Two coexisting layers:

- **`--pg-*` CSS variables** (ported verbatim from `tokens.css`): the temperature
  ramp, panel/field/sheen gradients, hairline rules, radii, motion. Referenced
  directly via `style={{…}}` or arbitrary Tailwind values for the bespoke
  surfaces (kanban, Ops console).
- **`@theme` color names** (the Tailwind utility palette): re-pointed from the
  old cyan/blue ramp to the neutral ramp, so existing `text-ink`,
  `border-hairline`, etc. keep working and immediately inherit the new look.

### The neutral luminance ramp

| `--pg-*` | Hex | `@theme` alias | Use |
|---|---|---|---|
| `--pg-bone` | `#E7E2D8` | `signal`, `bone` | **Signal only** — hot/fresh, failing, total, the score |
| `--pg-platinum` | `#D4CFC4` | `platinum` | display headings, wordmark, active nav/tab, `ink` |
| `--pg-body` | `#C7C1B5` | `body`, `ink` | default body text |
| `--pg-text-2` | `#BCB7AC` | `text-2` | card names, ledger emphasis, `warn` |
| `--pg-mid` | `#9C9A90` | `mid`, `ink-dim`, `ok` | secondary text / sublabels |
| `--pg-muted` | `#84837B` | `muted` | tertiary text |
| `--pg-dim` | `#6B6E70` | `dim`, `ink-faint` | inactive nav, meta labels |
| `--pg-faint` | `#565854` | `faint` | micro-labels, table axis headers |
| `--pg-fainter` | `#3C3F40` | `fainter` | dormant dots, lowest marks |
| `--pg-black` | `#0C0D0E` | `black`, `obsidian` | page floor |

Old-name remaps (so nothing breaks; semantics preserved where possible):
`ink → body`, `ink-dim → mid`, `ink-faint → dim`, `signal → bone`,
`obsidian → black`, `graphite → field base`, `surface → panel`,
`surface-2 → panel-2`, `hairline → rule (rgba)`, `hairline-2 → rule-strong`.
Status: **`fail → bone`** (demands attention, per Law 3), `warn → text-2`
(bright = look), `ok → mid` (recedes). These three lose color but keep a
luminance hierarchy and are migrated off case-by-case per surface.

### Surface gradients (CSS vars, used directly)

- `--pg-field` — page bg: `radial-gradient(125% 95% at 18% -12%, #232628, #181a1b 52%, #0e0f10)`
- `--pg-panel` — console: `linear-gradient(168deg, #1f2224, #16181a 58%, #0f1011)`
- `--pg-panel-shadow` — `inset 0 1px 0 rgba(231,226,216,.05), 0 26px 64px rgba(0,0,0,.55)`
- `--pg-sheen` — raking light overlay (first child of any panel, `pointer-events:none`)
- `--pg-rule-h` / `--pg-rule-v` — fading hairline rules (replace borders between sections)
- `--pg-rule-faint` — `rgba(231,226,216,.04)` list-row separators

### The temperature ramp (`--pg-t0..t3`)

Four tiers — **t0 dormant → t1 stirring → t2 active → t3 hot**. Each bundles a
text / sub / dot / card-bg / shadow. t3 is bone + glow (the only true white).
This is the engine behind the **Intercepts kanban cards**, the **Ops pipeline
stages**, the **company-health register**, and the **poll-runs log**. Exposed as
a TS helper `tempMeta(tier)` in `src/components/ui` so every surface computes it
the same way. **Negative states (failing/stale) = t3 brightness + hairline.**

### Radii / type / motion

Radii: panel 16, card 10, card-sm 8, control 4, chip 3, pill 16. Motion:
`--pg-ease cubic-bezier(.4,0,.1,1)`; hover/bg `.25s`; panel/detail reveal `.42s`
with a 10px rise+fade; status dots breathe (`pg-breathe`, ~3s opacity pulse). No
bounce/spring. Honor `prefers-reduced-motion`.

---

## 3. Shell & layout

A **fixed ~60px top bar**, not a left rail (the old shell is replaced):

- **Left cluster (~300px):** `PEREGRINE` wordmark (Cormorant 20px, `ls 7px`,
  platinum) + the **emblem** (the diving-wing SVG, ~64–68px) immediately right.
- **Center:** nav links (mono 10px, `ls 3px`; inactive `dim`, active `platinum`).
- **Right cluster (~300px, right-aligned):** the **system status** — a 5–7px dot
  + mono caption. Dot is filled `body` and breathing when the sensor is live;
  **hollow** (1px border, transparent) when paused. The caption is per-surface
  (Intercepts: `N TARGETS · M NEW`; Watchlist: `N SOURCES · M ACTIVE`; Ops:
  `PAUSED · OUTSIDE WINDOW` / `ACTIVE`).
- **Bottom edge:** a horizontal light-rule, not a border.

Below the bar: a **title row** (Cormorant 27px platinum title + a mono
sub-caption; right-aligned mono readouts e.g. `last poll · 1603m ago`; tabs/
toggles sit between). Then **one console panel** holding the surface, with
sections living *open* inside it, parted by hairline rules.

`DashboardShell` is rewritten to this geometry; it still takes `active`,
`title`, `sub`, `pollAgeMinutes`, a `status` slot, and `children`. Logout moves
to a quiet control in the header/footer. Real `pollAgeMinutes` drives the live
dot exactly as today.

---

## 4. Component catalog (in `src/components/ui` + `…/shell` + `…/brand`)

Recipes, reused to compose every surface (handoff §5):

- **`AppShell` / header** — §3.
- **`TitleRow`** — title + sub + right readouts + optional tabs.
- **`Console`** (Panel rewrite) — the one blended container: `--pg-panel` bg,
  panel shadow, a sheen overlay as first child, `overflow-hidden`, radius 16.
- **`SectionHeader`** — `[MONO LABEL][optional mono sub][——fading rule——][right meta/chip]`.
- **`Rule`** — horizontal (`--pg-rule-h`, `margin:0 26px`) or vertical (`--pg-rule-v`).
- **`Card`** (signal-bearing) — full + rail variants, styled entirely by
  `tempMeta`. Top sheen sliver; dot + name + tier; meta line; divider; footer.
  Used by the kanban.
- **`Register` row** — open rows on `--pg-rule-faint`; `[dot][name flex,ellipsis]
  [meta fixed mono][value fixed right mono]`; luminance follows tier; paused →
  `opacity .55`; failing → bone + dot-glow. (Company health, companies list.)
- **`Ledger`** — right-aligned mono figures; faint header; TOTAL row with top
  hairline + bone figures. (Cost.)
- **`TelemetryLog`** — dense mono table; row brightness encodes activity; bone on
  the key metric for fired rows; idle rows recede. `overflow-x:auto` + min-width.
  (Poll runs.)
- **`PipelineFlow`** — horizontal stage panels (graded wash) joined by `▸`
  chevrons brightening downstream; each stage dot + label + big mono figure +
  optional meter + footer; luminance = activity.
- **`AlertCard`** — the "as sent" artifact: bone score numeral, Cormorant title,
  mono meta, body, mono chips, actions.
- **`Tabs` / segmented toggle** — Cormorant-italic (kanban layouts) or mono;
  active = platinum + a fading underline rule; pill toggle for booleans.
- **`Button`** — **Primary (rare):** bone gradient, dark text, mono label — one
  per view. **Ghost:** transparent, 1px `rgba(231,226,216,.16)`, hovers up one step.
- **`SignalDot`** — temperature-colored; bone+glow at t3; hollow = paused; optional breathe.
- **`Meter`** — 2px track `rgba(231,226,216,.08)`, fill in tier color.
- **`Chip`** — mono 8.5–11.5px, radius 3, `rgba(231,226,216,.05)` bg, mid text.
- **`ScoreNumeral`** — Cormorant 300–500, 42px (card) → 106px (hero). Bone+glow at
  ≥7, body/mid below; paired with mono `/10` + verdict (EXCEPTIONAL/STRONG/MODERATE/LOW).
- **`Emblem`** / **`Wordmark`** — the diving-wing SVG (`/assets/peregrine-emblem.svg`,
  ported to a React component, never recolored to a chromatic hue / flattened / flipped).

---

## 5. Intercepts — the primary surface (the kanban)

**Purpose:** see and act on every scored role across its attention/lifecycle
stage. The kanban is the default and the core of the UX; on any return to the
surface (navigation or new session) it resets to the kanban.

### 5.1 The attention/lifecycle mapping

The kanban's four temperature tiers ARE the user's states of attention.
Each opportunity's tier is computed (helper `opportunityTemp(job)`):

| Tier | Meaning for a role | Driven by |
|---|---|---|
| **t3 hot** (bone, right edge) | fresh, high-fit, unreviewed — act now | `status=new` & `score≥instantMin` & fresh; or `route=instant` |
| **t2 active** | surfaced & worth a look | `status∈{new,alerted}`, mid fit |
| **t1 stirring** | on the radar, aging / lower-priority | `status=digested`, or aging `new` |
| **t0 dormant** (left, receded) | settled / closed | `status∈{applied,dismissed,archived}` or `stale` |

"Signal flows right": dormant on the left, hot on the right — the eye lands on
the freshest opportunities. Within a column, cards sort by score desc then
recency. The card carries a sub-status pill (NEW / APPLIED / DISMISSED /
ARCHIVED / IN FLIGHT) so the tracker function survives the collapse into
dormant, and the **score numeral** on the card carries fit brightness.

### 5.2 Three layouts (the italic tabs — the kanban's own toggle)

- **Drift** — four equal temperature columns (the canonical board).
- **Strata** — horizontal bands = **fit tiers** (Exceptional ≥9 / Strong 7–8 /
  Moderate 5–6 / Low ≤4); within a band, cards settle left→right by attention temp.
- **Sweep** — temperature columns whose **width follows attention** (hot/active
  open wide for full cards; dormant/stirring compress to rails).

### 5.3 Secondary views & below-the-fold (per the user's guidance)

- **Tabs (always secondary, reset to kanban on return):** a **Ledger/List** tab —
  the dense, power-filter table (status / origin / route / eligibility / company /
  min-score), reskinned as a `Register`/`TelemetryLog`. This is the home of the
  old `/inbox` filter UX; it fits the console's wide shape.
- **Below the fold:** reserved for anything that doesn't fit the kanban shape
  (none required at launch; the Ledger tab covers filtering).

### 5.4 Card → detail

A card opens the **opportunity detail** (`/jobs/[id]`, reskinned): hero score
numeral (acquisition rings at ≥7), verdict, title/company, a 4-cell meta strip
(workplace / eligibility / posted / ATS / source / comp), enrichment rationale
prose, cover-letter config (template / sections / projects / angle, chips),
flags, normalization provenance, the description (scroll), raw payload
(collapsed), and a sticky action bar (APPLY ↗ / DISMISS / ARCHIVE → REOPEN,
wired to `setJobStatus`). The **letter** page extrapolates the same language.
Drag-between-columns is a future enhancement; launch ships click-to-detail +
detail actions (status changes re-flow the kanban on next load).

---

## 6. Ops — faithful to the prototype

One console panel, four open zones parted by hairline rules (handoff README §D):

1. **Pipeline** (full-width band): SENSOR → CLASSIFIER → ENRICHMENT → DIGEST as a
   connected flow; stage luminance = activity; figures mono; weekly quotas as
   meters. Maps to `getPollHealth`, `getUsageThisWeek` (classifier/enrichment
   caps), last digest.
2. **Daily Check + Company Health** (left col): the paused/cadence narrative +
   the 5-stat grid (NEW / ESCALATED / DIGESTED / STALE-GATED / OLDEST ALERT,
   from `runDailyCheck`); then the health **register** — failing sources bone +
   dot-glow, paused dimmed, `N FAILING` in the header.
3. **Cost + Last Alert** (right col): the **ledger** (`getCostReport`) with a
   bone TOTAL; then the **Last Alert "as sent"** card rendered from the stored
   Slack Block Kit payload.
4. **Poll Runs** (full-width): the telemetry **log** (latest 20) — fired rows
   brighter (bone on SEEN), idle rows recede; the cadence reads as brightness
   rhythm. Feed-source controls stay (a quiet section).

---

## 7. Extrapolated surfaces (recipe = handoff §8)

**Watchlist (management).** Console of sections: *Add company* (resolver + bulk
CSV import + poll-now), *Discovered* prospects (quiet register), *Resolve queue*
(collapsed), *Companies* register with inline tier/status/tags edit. Registers,
not the kanban. Calm; signal only on a failing/unresolved source.

**Operator (materials).** Console: an *Assembly contract* note + the
**Operator-agent** overlay (restyled to the stealth chat), *Resume* slot,
*Assembly playbook* (quiet mono textarea), then *Templates / Sections / Projects*
each a register of editable blocks. Block slugs are the enrichment vocabulary —
keep that copy.

**Settings (the dimmest surface).** Console: *Filter policy* JSON editor +
*Active policy* summary, *Routing thresholds*, *Caps*, *Freshness*, *Timezone*,
*Polling schedule*, *Models*, and the *Operator profile* editor with the
vocabulary readout. Mono everywhere; minimal brightness.

**Landing / login.** Emblem + wordmark, the italic tagline, a single bone CTA
into Intercepts; the radar plot-field motif is replaced by the raking-light
field. Login: minimal centered console.

---

## 8. Delivery plan (staged PRs off `autonomy/peregrine`'s spirit → `main`)

> Note: the existing `autonomy/peregrine` branch is stale (19 commits behind
> main). Each PR branches off current `main` and merges when green.

- **PR1 — Foundation:** tokens, fonts, emblem/wordmark, top-bar shell, console +
  primitives + `tempMeta`, landing, login, remove `/design`. Old token names
  remapped so every page still renders.
- **PR2 — Intercepts:** rename inbox→intercepts; the Drift/Strata/Sweep kanban +
  Ledger tab; reskin `/jobs/[id]` detail + letter.
- **PR3 — Ops:** the four-zone console.
- **PR4 — Watchlist + Operator + Settings:** the management surfaces.

Each PR keeps the app building (`npm run build`) and tests green (`npm test`),
touches only the presentation layer, and preserves every server action and data
path.
