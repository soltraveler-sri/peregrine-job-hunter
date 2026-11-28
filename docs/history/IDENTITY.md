> **Historical design document from the original build; may not match the current code.**

# Peregrine — Identity & Design System

> The single source of truth for Peregrine's **aesthetic**. DESIGN.md owns the
> system's architecture and behavior; this document owns how it looks and feels.
> Where the two touch, DESIGN.md §10 defers here for the visual language.
>
> This is a presentation layer only. It defines tokens, a mark, and a kit of
> view components — and touches no application logic. It is built to be
> *complementary* to the dashboard work in PR-6: PR-6 wires the real routes,
> auth, data, and pipeline; this layer hands it a finished aesthetic to wear.

---

## 1. The design philosophy — transmutation, not depiction

When you name a product after a living thing, the lazy instinct is *depiction*:
borrow its surface and decorate with it — feathers, earth tones, a literal bird
in the logo. We reject that completely. Our method is **transmutation, not
depiction**. We don't take the peregrine's appearance; we take its **essence** —
the qualities that make it the peregrine and nothing else: the patient vantage
from altitude, total vigilance, the folded-wing stoop, the single decisive
strike, raw speed in service of precision. Then we re-express those essential
qualities entirely in the native material vocabulary of *our* world — advanced
stealth tech, precision instrumentation, the cold confidence of an engineered
system. The reference point is Northrop Grumman and the B-2: they didn't paint a
falcon on an airframe, they distilled the raptor into faceted, radar-absorbent,
supremely advanced form. The bird is fully present, yet there is not a single
feather. That tension — a creature of nature, rendered in the most advanced tech
imaginable — is exactly the resonance we're after, because it is the same
tension the product embodies: an organic, almost predatory drive to hunt,
executed through frontier autonomous technology.

So the design test, every time, is a **two-way recognition**. A choice earns its
place only if it satisfies both directions: someone who knows the *falcon*
should look at the interface and feel the hunter — the vigilance, the altitude,
the strike — without ever being shown a bird; and someone who only knows the
*interface* should, on learning it is named for the fastest predator alive,
think *"of course — that follows."* The theme and the aesthetic have to
vindicate each other. This is also why the identity self-corrects toward our
other principles rather than fighting them: stealth *is* restraint, so it gives
us elegant (half-)minimalism honestly — the quiet is not empty space, it is a
low-observable surface, and what occupies it is precision, telemetry, intent. As
we refine from here, we never ask "what would look nice"; we ask **"what quality
of the peregrine is this surface expressing, and is it speaking in the language
of advanced tech rather than the language of nature?"** Hold those two questions
and the aesthetic stays coherent no matter how far we take it.

## 2. The idea

**Peregrine is the falcon, rendered as a stealth instrument.**

That is what §1's philosophy resolves to when applied to *this* product: the
raptor's essence, re-expressed in the vocabulary of advanced stealth aerospace.
It is not a metaphor we reach for occasionally — it is load-bearing, because the
falcon's qualities map one-to-one onto what the system actually does:

| Falcon / stealth quality | Product behavior |
|---|---|
| Watches the whole field from altitude | Polls a curated watchlist across every ATS |
| Total vigilance, low signature | Runs quietly in the background, near-$0, no noise |
| Acquires and locks a target | Scores each posting against the user's criteria |
| The decisive strike | The instant, pre-scored alert on your phone |
| Speed | New posting → phone in (poll interval + 2 min) |
| The human falconer | Human-in-the-loop: the system preps, you submit |

## 3. The governing principle: **low-observable**

The interface is *low-observable* — matte, radar-absorbent, quiet. This is the
thematic resolution of "elegant minimalism, never bare minimalism": the space
is not empty, it is **stealthed**. What occupies it is precision telemetry, not
decoration. Detail emerges on attention; the signal appears only when the
falcon acquires. Three rules follow:

1. **Everything earns its place.** Every element is a readout or a control. If
   it isn't carrying information or enabling an action, it isn't there.
2. **The signal is sacred.** The single cold accent (`--color-signal`) means
   *live / locked / acquired*. Never use it for decoration, never for more than
   one idea per view. Its rarity is what makes a 9/10 hit feel like a strike.
3. **Restraint is the brand.** Quiet is the point, not a budget. Matte
   surfaces, hairline seams, tabular telemetry — the confidence of an
   instrument that doesn't need to shout.

## 4. Palette (dark-first — this is the canonical theme)

Surfaces are value-stepped like the blended radar-absorbent panels of a
stealth airframe. Lighting is cool, never warm.

| Token | Hex | Role |
|---|---|---|
| `--color-obsidian` | `#06070a` | deepest void / page base |
| `--color-graphite` | `#0a0d11` | app background |
| `--color-surface` | `#10151a` | panel |
| `--color-surface-2` | `#161c23` | raised panel / facet highlight |
| `--color-hairline` | `#1e252d` | panel seams, borders |
| `--color-hairline-2` | `#2a333d` | emphasized divider |
| `--color-ink` | `#d9e0e6` | primary text |
| `--color-ink-dim` | `#889099` | secondary text |
| `--color-ink-faint` | `#565f69` | labels, metadata |
| **`--color-signal`** | **`#54d4dd`** | **the sensor — live / locked / acquired** |
| `--color-signal-bright` | `#8deff4` | glow / hover / emphasis |
| `--color-signal-dim` | `#2b6f77` | inactive / muted signal |
| `--color-ok` | `#5cb98a` | eligible / healthy |
| `--color-warn` | `#c6a14c` | soft / degraded |
| `--color-fail` | `#cb6060` | ineligible / failure |

Semantic states (`ok`/`warn`/`fail`) are intentionally desaturated so the
signal stays the only truly luminous color in the system.

> **Retuning the accent:** the entire signal identity is one token. Change
> `--color-signal` (and the two adjacent shades) in `globals.css` and the whole
> system re-tints. The `/design` overview shows it in context for evaluation.

## 5. Type

Engineered, not warm. Three faces, each with a clear job:

- **Display — Space Grotesk** (`--font-display`): the wordmark and headers.
  Precise, techy character; reads like a tail code on an airframe.
- **UI — Inter** (`--font-sans`): body and dense tables of postings/companies.
  The quiet workhorse.
- **Telemetry — JetBrains Mono** (`--font-mono`): readouts, raw payloads, all
  metadata.

The **`.tlm`** class is the recurring instrument motif — wide-tracked mono
small-caps "data blocks," the way stencilled labels read on an airframe. Use it
for every label.

## 6. Geometry & motifs (what makes it Northrop, not generic dark mode)

- **The mark** (`PeregrineMark`): a faceted swept delta that reads at once as a
  peregrine in a stoop (wings spread, body diving to a point) and a flying-wing
  planform. Two wing facets at stepped values; a single signal-lit **spine** is
  the sensor core — it dims to a hairline when `live={false}`.
- **HUD reticle** (`.hud`, `<Panel hud>`): targeting-bracket corners around the
  *locked* element — the acquired target, the focused panel.
- **Artificial horizon** (`.horizon`): a single fine fading rule. The altitude
  vantage, made literal. Use as a section divider.
- **Sensor sweep** (`.sweep`) & **pulse** (`.pulse`): "watching" / "live" — a
  slow rotating wedge, a single breathing indicator. Sparse, ambient.
- **Plot field** (`.grid-field`): a faint radar/coordinate grid for ambient
  depth on the entry surface — never behind dense content.
- **Sharp corners.** Radii are 1–4px. An instrument, not a bubble.

All motion respects `prefers-reduced-motion`.

## 7. The component kit — `src/components/ui`

Dependency-free view components. Props in, markup out. No data, API, or DB
access — safe to import anywhere. PR-6 should compose surfaces from these
rather than restyling from scratch.

| Component | Purpose |
|---|---|
| `Panel` | Faceted surface; optional `.tlm` header + `aside` slot + `hud` reticle |
| `SignalDot` | Status indicator — `live` (pulse+glow) / `ok` / `warn` / `fail` / `idle` |
| `ScoreBadge` | Enrichment score 1–10; ≥7 lights + reticle-frames; `null` → "—" |
| `Pill` / `TierPill` | Data-block chips (status, type, tier) |
| `Telemetry` | Labelled readout (`.tlm` label over a tabular value) |
| `PeregrineMark` / `Wordmark` | The identity mark and lockup (`src/components/brand`) |

## 8. Surface specs — `/design`

The `/design` route is a **living style guide and visual spec** (mock data, no
real routes/data). It is *not* the application — it shows PR-6 the intended look
of each DESIGN.md §10 surface so implementation has a concrete target:

- `/design` — palette, type, motion, and the component gallery.
- `/design/inbox` — postings list (score↓) + locked job detail (rationale,
  cover-letter config, raw payload, actions).
- `/design/watchlist` — add-company flow + companies table.
- `/design/settings` — policy JSON editor, routing thresholds, caps, operator
  profile.
- `/design/ops` — poll runs, system health, LLM budget meters, attention list.

The `/design` route namespace is deliberately distinct from the real dashboard
routes (`/inbox`, `/watchlist`, …) so it never collides with PR-6.

## 9. Removal / graceful failure

Every part of this layer degrades or removes cleanly:

- **Fonts** fall back to system stacks (`display: "swap"`, explicit fallbacks).
- **Motion** is disabled under `prefers-reduced-motion`.
- **The accent** is one token; semantics survive even if it's neutralized.
- **To remove entirely:** revert `globals.css`, `layout.tsx`, `page.tsx`,
  `app/icon.svg`; delete `src/components/brand`, `src/components/ui`, and
  `src/app/design`. Nothing under `/api`, `/core`, `/adapters`, `/db`, `/llm`
  is touched by any of it.
