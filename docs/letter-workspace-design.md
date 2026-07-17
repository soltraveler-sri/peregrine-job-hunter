# Peregrine V5 — Letter Workspace (design spec)

> Product/UX design for a Claude-Cowork-style cover-letter authoring workspace, plus a
> second-phase Slack extension. **Design only.** Grounded in the live codebase
> (schema, `/operator`, `/jobs/[id]/letter`, `src/notify/*`, Steerable registry,
> DESIGN-V3 aesthetic). Everything below is verified against source, not assumed;
> file:line anchors are given where a decision reconciles with existing code.

---

## 0. The one-paragraph orientation

The **Letter Workspace** is a generative, conversational surface where the user keeps a
small library of writing context (resume, cover-letter exemplars, portfolio, style guide)
and custom instructions, connects a job from the pipeline, and chats with a model
(Sonnet 5 default, GPT-5.6 Terra selectable) to author an original cover letter for that
job. When the letter is ready they **Approve & attach**, which writes it into the existing
per-job `letter_drafts` slot (`src/db/schema.ts:302`) so the letter travels with the job
everywhere it appears — exactly as a job description does today. The **same conversation
object** is later drivable from Slack (Phase 2), which is the elegant core of the whole
feature: one conversation per job, two surfaces.

---

## 1. Product summary + coexistence with the legacy block system

### 1.1 Product summary

> **Superseded (2026-07-17):** the legacy block-assembly letter system and the `/operator`
> page were **removed by owner directive**. The Letter Workspace is now the *only*
> letter-authoring surface. The coexistence framing below is retained as a period design
> document; the block library (`letter_blocks`), the `coverLetterConfig` enrichment leg,
> the assembly runtime, and the operator page no longer exist in the codebase. Dormant DB
> columns/tables were left in place (non-destructive), but nothing reads or writes them.

Two genuinely different letter-authoring philosophies now live in the app, and this is a
feature, not a conflict:

- **Legacy block system (`/operator` + enrichment):** *deterministic, curated, automatic.*
  Enrichment selects a `template` + `sections` + `projects` from the operator's pre-written
  block library (`letter_blocks`) and the letter is **assembled verbatim** — the model
  never writes a word of copy (`src/core/letters.ts:16-23`). Great for a power operator who
  has hand-tuned a block library and wants zero-touch drafts on every alert.
- **New Letter Workspace:** *generative, interactive, user-driven.* The model **writes**
  original copy from the user's uploaded materials and custom instructions, in a chat, for
  one specific connected job. No block library required — this is the public product's
  letter-authoring home, usable by someone who just uploaded a resume and one good example.

Both write into the **same** `letter_drafts` slot (one editable draft per job). That slot
is the single source of truth for "the letter attached to this job"; the two systems are
just different *authors* of it. Precedence is honest last-write-wins with a visible
provenance marker (§3.4, §2.5).

### 1.2 How they coexist

On the **owner's instance** both exist: `/operator` (block library, playbook) stays, and
the workspace is added. On the **public product** `/operator` is hidden behind an env flag
(§6); the workspace is the only authoring surface, and the pipeline's block-assembly path
degrades cleanly to "no assembled draft" when the block library is empty (a fresh public
deploy has no blocks, so `vocabularyFromLibrary()` returns null and enrichment falls back
to profile markdown — `src/core/letters.ts:38-55`). The `/jobs/[id]/letter` page becomes
the neutral **"attached letter" viewer** that shows whatever is in `letter_drafts`
regardless of author, and links into the workspace to (re)author. Nothing about the
pipeline, freshness gate, caps, or alerts changes.

---

## 2. UX walkthrough (with wireframes)

Aesthetic law throughout: Falcon × B-21 (DESIGN-V3). Bone `#E7E2D8` is signal-only and
spent once per view — here it is the **Approve & attach** action. Mono (`tlm` micro-labels)
for all telemetry; Cormorant serif for the letter title/preview and the score numeral;
surfaces blend via hairline rules, not boxes; the context area is **collapsed by default**.
Reuse existing primitives: `Panel` (console), `Button` (ghost/primary), `AutoGrowTextarea`,
`Pill`, `Chip`, `SectionHeader`, `ScoreNumeral`, `details/summary` collapse (as `/operator`
already does).

Nav gains one item. Public order: `INTERCEPTS · WATCHLIST · LETTERS · SETTINGS · OPS`.
Owner order: `INTERCEPTS · WATCHLIST · LETTERS · OPERATOR · SETTINGS · OPS`.
Nav label: **Letters** (clear for a public audience; on-brand alt "Dispatch" noted but not
chosen — clarity wins on the public surface). Route: **`/letters`**.

### 2.A Workspace — empty / context collapsed (default landing)

```
┌───────────────────────────────────────────────────────────────────────────────┐
│ PEREGRINE ◇        INTERCEPTS  WATCHLIST  LETTERS  SETTINGS  OPS      ● SYSTEM  │
├───────────────────────────────────────────────────────────────────────────────┤
│  Letters                                                     last poll · 3m ago │
│  LETTER WORKSPACE                                                                │
│                                                                                 │
│  ┌── Context library ─────────────────────────────────────────────  Manage ▸ ─┐│  ← collapsed
│  │  ▸ 4 DOCUMENTS · INSTRUCTIONS SET · resume, 2 examples, style guide          ││    details/summary
│  └─────────────────────────────────────────────────────────────────────────────┘│
│                                                                                 │
│  ┌── Conversation ─────────────────────────────────────────────────────────────┐│
│  │                                                                              ││
│  │         ◇  No job connected yet.                                             ││
│  │                                                                              ││
│  │         Connect a target from your pipeline to begin drafting.              ││
│  │                                                                              ││
│  │              [ Connect a job ]        recent: Stripe · PM  ·  Ramp · GPM     ││  ← quick reopen of
│  │                                                                              ││    existing convos
│  └──────────────────────────────────────────────────────────────────────────────┘│
└───────────────────────────────────────────────────────────────────────────────┘
```

The context library is one collapsed `Register`-style row (mono summary). It never eats
vertical space until expanded. "recent:" chips reopen prior per-job conversations.

### 2.B Context library — expanded (Manage ▸)

```
┌── Context library ──────────────────────────────────────────────────  Collapse ▴ ┐
│                                                                                   │
│  DOCUMENTS                                                        + Add document  │
│  ┌───────────────────────────────────────────────────────────────────────────┐  │
│  │ ● resume.pdf            RESUME        58 KB · 1.2k tok · updated 3d ago   × │  │
│  │ ● cover-acme.pdf        EXAMPLE       22 KB · 0.6k tok · updated 3d ago   × │  │
│  │ ● cover-founder.md      EXAMPLE       4 KB  · 0.2k tok · updated 1w ago   × │  │
│  │ ● voice-guide.md        STYLE GUIDE   9 KB  · 0.4k tok · updated 1w ago   × │  │
│  └───────────────────────────────────────────────────────────────────────────┘  │
│      accepted: pdf · docx · md · txt   ·   parsed to text on upload (max ~4 MB)   │
│                                                                                   │
│  ── hairline rule ──────────────────────────────────────────────────────────     │
│                                                                                   │
│  CUSTOM INSTRUCTIONS                                     do's & don'ts · markdown  │
│  ┌───────────────────────────────────────────────────────────────────────────┐  │
│  │ - Open with a specific hook tied to the company's product, never "I am      │  │
│  │   writing to apply for…"                                                    │  │
│  │ - One concrete metric per paragraph. No adjectives without evidence.        │  │
│  │ - Never invent employers or numbers not in my resume.                       │  │
│  │ - Close with a forward-looking ask, ≤ 250 words total.                      │  │
│  └───────────────────────────────────────────────────────────────────────────┘  │
│      [ Save instructions ]   applies to every conversation · no deploy            │
└───────────────────────────────────────────────────────────────────────────────────┘
```

Document `KIND` is a segmented control on the add form: `RESUME · EXAMPLE · PORTFOLIO ·
STYLE GUIDE · OTHER`. Each doc shows a token estimate so the user can see context weight.
Custom instructions reuse the `AutoGrowTextarea` + save-action pattern from `/operator`'s
playbook (`operator/page.tsx:226-244`).

### 2.C Connect-a-job flow (from the workspace)

Clicking **Connect a job** opens an in-console overlay (not a route change) — a searchable
picker sourced from the existing `jobs.list_opportunities` read query
(`src/steerable/queries/jobs.ts`, already used by Steerable and Intercepts):

```
┌── Connect a target ───────────────────────────────────────────────────  esc ✕ ──┐
│  ⌕ search title / company…                                     sort: score ▾     │
│  ──────────────────────────────────────────────────────────────────────────────  │
│   9  Group PM, Payments      Stripe        remote-US · fresh · new      [connect] │
│   8  Senior PM, Growth       Ramp          hybrid-NY · alerted          [connect] │
│   7  Product Manager         Watershed     remote-US · digested         [connect] │
│   —  (manual entries from the Funnel are not letter-attachable yet — see §8)      │
└───────────────────────────────────────────────────────────────────────────────────┘
```

Selecting a job calls `createOrOpenConversation(jobId)` (idempotent — one conversation per
job, §3) and drops you into 2.D. This is the workspace-side direction.

### 2.D Conversation — connected, with the working-draft panel + Approve

The core two-column surface: chat on the left, the live **working draft** on the right (the
Claude-artifacts pattern). The connected-job header is a compact "Target" strip.

```
┌───────────────────────────────────────────────────────────────────────────────────┐
│  ┌── Context library ▸ 4 DOCS · INSTRUCTIONS SET ──────────────────  Manage ▸ ──┐  │  ← still collapsed
│  └───────────────────────────────────────────────────────────────────────────────┘  │
│                                                                                     │
│  ┌── Target ──────────────────────────────────────────────────────────────────────┐ │
│  │  ⟨9⟩  Group PM, Payments · Stripe      remote-US · fresh    model: [Sonnet 5 ▾] │ │  ← ScoreNumeral sm,
│  │       ↳ open job detail                                    ⟳ change · Disconnect │ │    model picker,
│  └────────────────────────────────────────────────────────────────────────────────┘ │    GPT-5.6 Terra selectable
│                                                                                     │
│  ┌── Conversation ─────────────────────────┐ ┌── Working draft ───────────────────┐│
│  │                                          │ │  DRAFT · not yet attached          ││
│  │  you                                     │ │  ────────────────────────────────  ││
│  │  Draft it — lean on the payments-        │ │  Dear Stripe team,                 ││
│  │  infra work at Ramp.                     │ │                                    ││
│  │                                          │ │  When a merchant's first payout    ││
│  │  ◇ assistant                             │ │  fails at 2am, someone has to…     ││
│  │  Drafted. I led with the payout-         │ │  [full letter, Cormorant-set,      ││
│  │  reliability story and kept it to        │ │   editable textarea]               ││
│  │  240 words. Want it warmer?         →→→  │ │                                    ││
│  │                                          │ │  …I'd love to build that with you. ││
│  │  you                                     │ │                                    ││
│  │  Tighten the intro, drop the adverb.     │ │  ────────────────────────────────  ││
│  │                                          │ │  240 words · edited just now       ││
│  │  ◇ assistant                             │ │  [ Save edit ]  [ Copy ]           ││
│  │  Done — intro is two sentences now. →→→  │ │                                    ││
│  │                                          │ │  ┌──────────────────────────────┐  ││
│  │ ───────────────────────────────────────  │ │  │   ★ Approve & attach         │  ││  ← THE bone action
│  │  ⌨ message…                      [ Send ] │ │  └──────────────────────────────┘  ││    (one per view)
│  └──────────────────────────────────────────┘ │  attaches to Stripe · Group PM     ││
│                                                └────────────────────────────────────┘│
└───────────────────────────────────────────────────────────────────────────────────────┘
```

Behavior:
- Assistant turns stream (SSE, §4). When a turn contains a letter, the server extracts it
  (delimiter convention, §4.3) into the conversation's `current_draft`; the right panel
  updates and the chat bubble shows only the surrounding commentary (the "→→→" affordance
  jumps the eye to the draft panel). Revisions replace `current_draft`.
- The draft panel textarea is **editable** (preserves today's editable-draft behavior from
  `letter/page.tsx:125-131`); "Save edit" persists to `current_draft` without a model call.
- **Model picker** is per-conversation (`Sonnet 5` default / `GPT-5.6 Terra`), switchable
  mid-conversation — messages are provider-agnostic text, so the provider abstraction just
  routes the next turn.

### 2.E The approve moment

**Approve & attach** (bone) → a one-line confirm (shows the exact target) → upserts
`letter_drafts` from `current_draft` with `source='workspace'` and the `conversation_id`
stamped → toast: *"Attached to Stripe · Group PM — it now travels with the target."* The
draft panel header flips `DRAFT · not yet attached` → `ATTACHED · workspace · just now`.
No job status change (attaching a letter ≠ applying).

If an **assembled** draft already exists for this job (owner instance), the confirm names
it: *"This replaces the block-assembled draft currently attached."* — honest overwrite with
provenance, no silent clobber.

### 2.F What the attached result looks like on `/jobs/[id]`

The detail page's existing "Cover letter" region (`jobs/[id]/page.tsx:192-220`) becomes
provenance-aware:

```
  Cover letter · draft attached                                    open letter →
  ────────────────────────────────────────────────────────────────────────────
  ▓ WORKSPACE   Sonnet 5 · approved 2h ago                         Copy · Re-open
  "When a merchant's first payout fails at 2am, someone has to…"   ← first line preview
```

- If a **workspace** draft is attached → show the provenance pill (`WORKSPACE · <model> ·
  approved <ago>`), a one-line preview, and `open letter →` / `Copy` / `Re-open in
  workspace`.
- If only a **block config** exists (owner, no chat draft) → show today's config chips
  (`template / sections / projects / angle`) unchanged.
- If **neither** → "No letter yet — [Draft in workspace →]".

And `/jobs/[id]/letter` (the Slack deep-link target, kept) renders whichever draft is in the
slot, with a provenance header and an **Open in workspace** button to re-author. From a job
card / detail, the **Draft letter** entry (already present in the Slack alert
`blocks.ts:161-168` and the detail "open draft →") repoints to `/letters?job=<id>` — this is
the **job-side** direction of connect-a-job. Both directions land in the same conversation.

---

## 3. Data model (drizzle-style, new tables + columns)

All additive. Follows the repo's conventions: text-column "enums" (no PG enums, so adding a
value is code-only — matches `src/db/schema.ts:35-51`), uuid PKs, `withTimezone` timestamps,
base64-in-Postgres for small blobs (precedent: `operatorFiles`, `schema.ts:319`).

### 3.1 `letter_documents` — the global context library

```ts
export const LETTER_DOC_KINDS = [
  "resume", "cover_letter_example", "portfolio", "style_guide", "other",
] as const;

export const letterDocuments = pgTable("letter_documents", {
  id: uuid("id").primaryKey().defaultRandom(),
  kind: text("kind", { enum: LETTER_DOC_KINDS }).notNull(),
  name: text("name").notNull(),                       // original filename / user label
  mimeType: text("mime_type").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  extractedText: text("extracted_text").notNull(),    // the workhorse — parsed on upload
  tokenEstimate: integer("token_estimate").notNull().default(0), // chars/4, for budgeting UI
  // Original bytes retained ONLY when small enough to be cheap to re-download; large
  // uploads keep just the extracted text. Justification below.
  originalBase64: text("original_base64"),            // null when omitted (size gate)
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
```

Docs are **account-global** (single-operator instance; single-user-per-deploy public
product), not per-job — same scope as `operatorFiles`. They are *not* `kind`-unique (unlike
`operatorFiles` resume), because you can have several examples/portfolio pieces.

**`originalBase64` justification:** the model only ever needs `extractedText`, so that is
`notNull`. The original bytes are a *convenience* (let the user re-download what they
uploaded). Store them base64 **only under a threshold** (recommend **≤ 1.5 MB**); above
that, keep text only and mark the row `original omitted (N MB)`. This bounds Postgres/TOAST
growth while covering the common case (resumes, short examples are small). The existing
resume in `operator_files` can be migrated in or left as-is and surfaced read-only as a
`kind='resume'` doc — recommend **read `operator_files.resume` as a virtual doc** in the
library rather than duplicating storage (no migration of bytes needed; §8 open question).

### 3.2 `letter_conversations` — one per job, the shared object

```ts
export const LETTER_CONVERSATION_STATUSES = ["active", "archived"] as const;

export const letterConversations = pgTable("letter_conversations", {
  id: uuid("id").primaryKey().defaultRandom(),
  jobId: uuid("job_id").notNull().unique()            // 1:1 with a pipeline job
    .references(() => jobs.id),
  model: text("model").notNull().default("sonnet"),   // per-conversation model choice
  status: text("status", { enum: LETTER_CONVERSATION_STATUSES }).notNull().default("active"),
  // Denormalized live draft (extracted from the latest letter-bearing assistant turn).
  // Fast preview + Slack document render + approve source, without re-scanning messages.
  currentDraft: text("current_draft"),                // null until first letter produced
  currentDraftMessageId: uuid("current_draft_message_id"),
  // Slack binding (Phase 2) — set when a Slack thread is opened for this conversation.
  slackChannelId: text("slack_channel_id"),
  slackThreadTs: text("slack_thread_ts"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  lastMessageAt: timestamp("last_message_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("letter_conversations_job_id_unique").on(t.jobId),
           uniqueIndex("letter_conversations_slack_thread_unique")
             .on(t.slackChannelId, t.slackThreadTs)]);
```

**THE key decision — conversation per *job*, not per job+source.** A job has exactly one
attachable letter (`letter_drafts.jobId` is unique, `schema.ts:305-308`), so its authoring
process is one thread. The web page and the Slack thread are two *windows* onto that one
conversation; `source` is per-*message* metadata (§3.3), never a reason to fork the
conversation. This is what makes "feedback from Slack continues the same chat" fall out for
free: Slack looks up the conversation by `(slackChannelId, slackThreadTs)`, the web looks it
up by `jobId`, both append to the same `letter_messages`.

### 3.3 `letter_messages` — the turns

```ts
export const LETTER_MESSAGE_ROLES = ["user", "assistant"] as const;
export const LETTER_MESSAGE_SOURCES = ["web", "slack"] as const;

export const letterMessages = pgTable("letter_messages", {
  id: uuid("id").primaryKey().defaultRandom(),
  conversationId: uuid("conversation_id").notNull()
    .references(() => letterConversations.id, { onDelete: "cascade" }),
  role: text("role", { enum: LETTER_MESSAGE_ROLES }).notNull(),
  source: text("source", { enum: LETTER_MESSAGE_SOURCES }).notNull().default("web"),
  content: text("content").notNull(),                 // raw turn text (letter delimiters intact)
  // True when this assistant turn produced/updated the letter → drove current_draft.
  producedDraft: boolean("produced_draft").notNull().default(false),
  model: text("model"),                               // model that generated an assistant turn
  tokensIn: integer("tokens_in"),
  tokensOut: integer("tokens_out"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("letter_messages_conversation_idx").on(t.conversationId, t.createdAt)]);
```

### 3.4 `letter_drafts` — two new columns (reconcile the two authors)

```ts
// additions to the EXISTING table (schema.ts:302-314):
  source: text("source", { enum: ["assembled", "workspace"] }).notNull().default("assembled"),
  conversationId: uuid("conversation_id").references(() => letterConversations.id),
  approvedAt: timestamp("approved_at", { withTimezone: true }),  // set on workspace approve
```

Precedence semantics (honest, no parallel attachment mechanism):
- **Approve (workspace)** → upsert on the unique `jobId`: `content=current_draft`,
  `source='workspace'`, `conversationId=<id>`, `approvedAt=now`, `assembledFrom=null`.
- **Re-assemble from config** (`reassembleDraft`, `core/letters.ts:168`) → upsert:
  `content=<assembled>`, `source='assembled'`, `assembledFrom=<config>`,
  `conversationId=null`. The letter page's re-assemble button (`letter/page.tsx:158-166`)
  gains a guard: if `source='workspace'`, it warns *"discards the approved workspace letter"*
  before overwriting.
- The UI **always shows `source`** so the human sees which author last wrote the slot. Last
  write wins, but never silently — this is the reconciliation the brief asked for.

### 3.5 Settings keys (reuse the `settings` k/v table, `schema.ts:268`)

| Key | Type | Default | Purpose |
|---|---|---|---|
| `letter_instructions` | `{ markdown: string, updatedAt }` | `""` | Custom instructions (do's/don'ts) for the chat author. Distinct from `letter_playbook` (which governs *block selection* for the legacy assembler). |
| `slack_cover_letter_enabled` | `boolean` | `false` | Phase-2 toggle. Gates the extra "Cover letter" alert button + interactive handlers. |
| `slack_alert_channel` | `string \| null` | `null` | Channel id alerts post into via `chat.postMessage` when the Slack app is configured (needed for threading, §5). |

Add to `SETTING_KEYS` in `src/core/settings.ts` with `get*/set*Mutation` helpers mirroring
the existing playbook/timezone patterns (`registry.server.ts:146-173`).

---

## 4. Server surface + context-assembly recipe

### 4.1 Routes / server actions (signatures)

Server actions (in `src/app/(dashboard)/letters/actions.ts`, `"use server"`, guarded by
`requireDashboardAuth()` like `actions.ts`):

```ts
// Library
uploadDocument(form: FormData /* file, kind */): Promise<void>   // parse → letter_documents
deleteDocument(id: string): Promise<void>
saveInstructions(form: FormData /* markdown */): Promise<void>   // → settings.letter_instructions

// Conversation lifecycle
createOrOpenConversation(jobId: string): Promise<{ id: string }> // idempotent on jobId
setConversationModel(conversationId: string, model: "sonnet"|"gpt-terra"): Promise<void>
saveDraftEdit(conversationId: string, content: string): Promise<void> // hand-edit current_draft
approveDraft(conversationId: string): Promise<void>              // upsert letter_drafts (§3.4)
disconnectConversation(conversationId: string): Promise<void>    // archive; keeps history
```

Streaming chat is a **route handler**, not a server action (mirrors `/api/steer`):

```ts
// POST /api/letters/[conversationId]/messages   body: { text }
//   → appends user message, calls provider chat() streaming, streams assistant tokens (SSE),
//     on completion: extracts letter (§4.3), updates current_draft, persists assistant
//     message, increments llm_usage(kind:"agent") with real tokens.
```

Document parsing helper (`src/core/letter-docs.ts`):

```ts
parseUpload(file: { name; mimeType; bytes: Buffer }): Promise<{ text: string; tokenEstimate: number }>
//   pdf  → unpdf   (extractText; serverless-safe, no fs, pure pdf.js build)
//   docx → mammoth (extractRawText)
//   md/txt → utf-8 decode
```

**Library choices + serverless viability:**
- **`unpdf`** for PDF text — built for serverless/edge (no filesystem access, no native
  binaries), unlike `pdf-parse` (which reads a bundled test file at import and breaks on
  Vercel). Verified concern: this repo is Vercel serverless with **no filesystem
  persistence**, so `unpdf` is the right call.
- **`mammoth`** for DOCX → raw text (pure JS, no native deps, Vercel-safe).
- **md/txt** need no library.
- Both are small, well-maintained, dependency-light. Add to `dependencies`.

Upload path: server action receiving `FormData` with a `File`. **Flag:** Vercel caps
server-action / route bodies at **~4.5 MB** — enforce a **~4 MB** client + server limit and
show it in the add-document UI (2.B). Larger PDFs are the main risk (§7).

### 4.2 Provider abstraction (design against, do not build)

Assume the orchestrator's `chat(model, system, messages) → text` (streaming variant returns
an async iterator of tokens + a final `{ tokensIn, tokensOut }`). Model ids resolved through
the existing `src/llm/model-config.ts` slot config; the workspace uses a new **`agent`-class
slot** (Sonnet 5 default, effort ≥ medium per the LLM-call policy memory; GPT-5.6 Terra as
the alternate). Cost lands in `llm_usage` with the **already-existing** `kind:"agent"`
(`schema.ts:357`) — no new ledger. A **daily agent cap** should gate it (reuse the caps
machinery; §7 open question on the exact number).

### 4.3 Context-assembly recipe (system prompt) + token budgeting

The chat system prompt is assembled fresh per turn from stable + job-specific parts. Order
(stable prefix first, so a provider prompt-cache can hold it across turns — mirrors the
enrichment cache_control pattern, `enrich.ts:100-120`):

```
1. BASE AUTHOR PROMPT (constant, in-repo .md):
   "You are the user's cover-letter writing collaborator. Write original copy in THEIR
    voice, grounded ONLY in their materials below — never invent employers, dates, or
    metrics. When you produce or revise the letter, output the COMPLETE letter wrapped in
    ⟦LETTER⟧ … ⟦/LETTER⟧ and keep any commentary OUTSIDE those markers. One letter per turn."
2. CUSTOM INSTRUCTIONS       (settings.letter_instructions)           — full, high priority
3. STYLE GUIDE docs          (kind=style_guide)                       — budget A
4. EXEMPLARS                 (kind=cover_letter_example)              — budget B
5. RESUME + PORTFOLIO        (kind=resume | portfolio | other)       — budget C
6. (optional) OPERATOR PROFILE background (settings.operator_profile) — candidate facts
7. CONNECTED JOB: title, company (name/tier/stage/tags), workplace, eligibility, comp,
   description = stripHtml(descriptionHtml).slice(0, 6000)   — reuse enrich.ts:92 budget
```

Then the `letter_messages` turns as the `messages` array.

**Token budgeting (loud, never silent — per the LLM-call policy memory):**
- Per-doc `tokenEstimate` (chars/4) is stored at upload. At assembly, apply a **per-kind
  budget** (recommend style_guide 6k, exemplars 12k, resume/portfolio 16k tokens) and an
  **overall doc ceiling** (~40k tokens). Large context models make this generous, but the
  ceiling is real.
- When a doc exceeds its per-kind budget, truncate (head, or head+tail for a resume) and
  append `…[truncated N chars of "<name>"]`; **`console.warn` the truncation** so it is
  visible in logs. Surface a subtle "context truncated" note in the library UI so the user
  can trim.
- The job description reuses the existing 6k-char strip. The messages array is capped by a
  turn budget (keep the last N turns + always the current draft) so long revision threads
  don't blow the window.

---

## 5. Slack phase spec (Phase 2 — complete enough to implement)

Today Slack is a **bare incoming webhook** (`src/notify/slack.ts:29`), which cannot do
buttons, threads, files, or inbound messages. Phase 2 requires a **real Slack app**.

### 5.1 Slack app requirements

- **Bot token** (`SLACK_BOT_TOKEN`, `xoxb-…`) with scopes:
  `chat:write` (post + threaded replies), `files:write` (upload the letter document),
  and one of `channels:history` / `groups:history` (read thread replies in the alert
  channel via Events). `commands` only if a slash entry is added (not required).
- **Signing secret** (`SLACK_SIGNING_SECRET`) for request verification.
- **Interactivity** enabled → Request URL `https://<app>/api/slack/interactions`.
- **Event Subscriptions** enabled → Request URL `https://<app>/api/slack/events`; subscribe
  to `message.channels` (and/or `message.groups`). Handle the initial `url_verification`
  challenge.
- New env: `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`, plus `slack_alert_channel` setting.
  Keep `SLACK_WEBHOOK_URL` as the fallback send path when the app isn't configured.

### 5.2 Signature verification (both endpoints)

On every request: read the **raw** body (`await req.text()` *before* JSON/form parsing —
Next.js route handlers allow this), compute
`HMAC_SHA256(signing_secret, "v0:" + timestamp + ":" + rawBody)`, constant-time compare to
`X-Slack-Signature`, and reject if `|now - X-Slack-Request-Timestamp| > 300s` (replay
guard). Shared helper `verifySlackSignature(req, rawBody)`.

### 5.3 The "document within Slack" — decision

Evaluated three ways to deliver the letter as *a document they open and read inside Slack*:

| Option | Verdict |
|---|---|
| **`files.uploadV2` — markdown/text snippet in the thread** | **CHOSEN.** Native Slack file object; opens in Slack's inline viewer, persists in the thread, is downloadable, versionable (re-upload on each revision). Matches "a document of some kind they can open and read within Slack" exactly. Needs only `files:write`. |
| Slack **Canvas** API | Richer/editable, but heavier (`canvases:write`, per-message canvas lifecycle), API still maturing, and editability isn't asked for. Noted as a future upgrade. |
| Block Kit **modal** | Rejected: modals are transient (close and it's gone — not "a document"), can't be reopened/read later, and the ≤3000-char section limit forces ugly chunking of a letter. |

So each draft/revision is uploaded as `cover-letter-<company>.md` into the thread.

### 5.4 Message / thread choreography (prompt → draft → feedback → approve)

Precondition: alerts must be posted via **`chat.postMessage`** (returns `ts` + channel) into
`slack_alert_channel`, not the incoming webhook, so a thread can attach. **Migration flag:**
this changes the send path in `slack.ts` when the bot token is present (store the returned
`ts` on the `notifications` row / job so the button knows which message to thread under).
Webhook remains the fallback when no bot token.

1. **Alert** (existing `buildInstantAlertBlocks`) gains a **"Cover letter"** button —
   `action_id="letter_start"`, `value=<jobId>` — rendered **only when
   `slack_cover_letter_enabled` is true** (gate in `blocks.ts:161`, beside "Apply").
2. **Click "Cover letter"** → `/api/slack/interactions` → verify → **ack 200 within 3s** →
   in `after()`/`waitUntil`: `createOrOpenConversation(jobId)`, store
   `slackChannelId`+`slackThreadTs` (= the alert `ts`) on the conversation, and post a
   threaded reply: *"🖋 Cover letter for {title} @ {company}. Reply in this thread with any
   notes (or 'draft it') and I'll write it from your uploaded materials. Model: Sonnet 5."*
3. **User replies in thread** → `/api/slack/events` `message` event (carries `thread_ts`) →
   verify → **ack 200** → in `after()`: ignore if `bot_id` present (no self-loops) or if
   `event_id` already processed (dedupe; Slack retries on `X-Slack-Retry-Num`); look up
   conversation by `(channel, thread_ts)`; append `letter_messages` (`source='slack'`); run
   provider `chat()`; extract the letter → update `current_draft`; **`files.uploadV2`** the
   letter into the thread; post a short bot message *"Draft ready ↑ — reply to revise, or
   Approve to attach,"* carrying an **Approve** button (`action_id="letter_approve"`,
   `value=<conversationId>`) and an overflow (**Regenerate**, **Switch model**).
4. **Revisions** — each further thread reply repeats step 3 (new file version, `current_draft`
   updated). Same conversation, so these turns also appear on the web surface tagged `slack`.
5. **Approve** → `/api/slack/interactions` `letter_approve` → verify → ack → `approveDraft`
   (upserts `letter_drafts`, `source='workspace'`) → post *"✓ Attached to {job} in
   Peregrine"* with an **Open in Peregrine** link (`/jobs/<id>/letter`).

### 5.5 Serverless timing constraint (must-flag)

Slack requires a **3-second ack**, but an LLM draft takes longer. Pattern: **ack 200
immediately**, then do the model work in Next's `after()` (from `next/server`) / Vercel
`waitUntil`, posting the result with `chat.postMessage`. Ensure the function's
`maxDuration` is raised (Vercel function config) to cover the LLM call. This is a genuine
risk (§7): if the platform kills the function after the ack, the draft never posts. Mitigate
with a high `maxDuration` and idempotent, event_id-deduped handlers so a Slack retry re-runs
safely.

### 5.6 The toggle

`slack_cover_letter_enabled` lives in **Settings** (DB-backed, default **OFF**). The Settings
panel shows it disabled with *"requires the Slack app (bot token + signing secret)"* until
`SLACK_BOT_TOKEN`/`SLACK_SIGNING_SECRET` are present in env.

---

## 6. Env-flag spec — hiding legacy `/operator` publicly

- Add server env `OPERATOR_ENABLED` (values `"1"` / unset). **Server-only** (not
  `NEXT_PUBLIC_*`) because the nav is rendered in a **server** component
  (`DashboardShell`), so it never needs to reach the client bundle — keeping it out is
  cleaner and avoids advertising the hidden surface publicly.
- **Nav guard:** in `DashboardShell.tsx:15-21`, build the `NAV` array conditionally —
  include the `operator` item only when `process.env.OPERATOR_ENABLED === "1"`. Always add
  the new `letters` item. (`DashboardSegment` gains `"letters"`.)
- **Route guard:** `/operator/page.tsx` (and its sub-actions) call `notFound()` when the
  flag is off, so the route is unreachable even by direct URL on the public deploy.
- The owner's instance sets `OPERATOR_ENABLED=1`; the public deploy leaves it unset.
- **Pipeline untouched:** enrichment still emits `coverLetterConfig`; block-assembly still
  works *if* blocks exist. On a public deploy with no blocks, `/jobs/[id]/letter` simply
  shows "no assembled draft — draft in the workspace," and the workspace is the path. If any
  *client* component ever needs the flag, mirror it to `NEXT_PUBLIC_OPERATOR_ENABLED`; not
  needed for this design.

---

## 7. Implementation plan (phased checklist, sized, with tests + risks)

### Phase 1 — Letter Workspace (web)

| # | Item | Size |
|---|---|---|
| 1 | Migrations: `letter_documents`, `letter_conversations`, `letter_messages`; `letter_drafts` +`source`/`conversation_id`/`approved_at`; settings keys | **M** |
| 2 | `letter-docs.ts` parser (unpdf/mammoth/utf-8) + token estimate; add deps | **M** |
| 3 | Context library UI: collapsed `details` row, doc list + add/delete, instructions editor (reuse `/operator` patterns) | **M** |
| 4 | `/letters` route + shell nav item (`DashboardSegment` +`letters`); empty state + recent conversations | **S** |
| 5 | Connect-a-job overlay (reads `jobs.list_opportunities`); `createOrOpenConversation` | **M** |
| 6 | Conversation surface: two-column chat + working-draft panel, Target header, model picker | **L** |
| 7 | Streaming chat route `/api/letters/[id]/messages`; context-assembly recipe + budgeting; letter extraction; `llm_usage(agent)` + daily agent cap | **L** |
| 8 | Approve & attach (upsert `letter_drafts`, provenance) + confirm/overwrite guard | **S** |
| 9 | `/jobs/[id]` + `/jobs/[id]/letter` provenance-aware rendering; repoint "Draft letter" entries to `/letters?job=` | **M** |

**Phase 1 test strategy (mostly free / mock-provider):**
- Unit: `parseUpload` against fixture pdf/docx/md/txt → expected text; token-estimate math.
- Unit: context-assembly recipe — budget enforcement + **truncation warning fires**; letter
  extraction from `⟦LETTER⟧` delimiters (present / absent / multiple).
- Unit: `approveDraft` precedence — assembled→workspace overwrite sets `source`/provenance;
  re-assemble guard warns over a workspace draft; upsert idempotent on `jobId`.
- Integration (mock `chat()`): connect job → send prompt → assistant turn → `current_draft`
  set → approve → `letter_drafts` row present with `source='workspace'` → `/jobs/[id]` shows
  it. **No real API calls needed for wiring.**
- One small **real-model** smoke (Sonnet, a single job) to confirm the letter reads well and
  respects instructions — right-sized, ~one call (cost discipline).
- UX-eval lens (per the project's ux-eval-harness): grade the **rendered** draft panel and
  the attached result on `/jobs/[id]`, not the action's return value — catch "approved but
  nothing attached" and "draft panel shows stale text" class bugs.

### Phase 2 — Slack extension

| # | Item | Size |
|---|---|---|
| 10 | Slack signature-verification helper + `SLACK_BOT_TOKEN`/`SLACK_SIGNING_SECRET` env | **S** |
| 11 | Send-path upgrade: `chat.postMessage` when bot token present; store alert `ts`/channel; webhook fallback | **M** |
| 12 | `slack_cover_letter_enabled` toggle in Settings + gate the "Cover letter" button in `blocks.ts` | **S** |
| 13 | `/api/slack/interactions`: `letter_start`, `letter_approve`, overflow; 3s-ack + `after()` | **M** |
| 14 | `/api/slack/events`: `url_verification`, thread `message` handling, event dedupe, self-loop guard | **M** |
| 15 | `files.uploadV2` letter-document builder + thread choreography | **M** |
| 16 | Conversation lookup by `(channel, thread_ts)`; interleave Slack turns on the web surface | **S** |

**Phase 2 test strategy:**
- Unit: signature verification (known payload/secret vector; timestamp-skew reject); event
  dedupe by `event_id`; bot-message ignore; toggle-gated button presence.
- Unit (pure builders): "Cover letter" button block; `files.uploadV2` payload; thread-reply
  blocks — no network.
- Integration: scripted Slack `message` event → conversation append (`source='slack'`) →
  mock `chat()` → `current_draft` update → file-upload builder called → Approve interaction
  → `letter_drafts` upsert. All mock-provider / mock-Slack (free).
- Manual smoke against a real Slack test workspace for the 3s-ack + `after()` timing and the
  file viewer rendering (the one thing mocks can't prove).

### Risks / open questions for the orchestrator

1. **Provider abstraction shape** — need the exact streaming signature and whether it returns
   `{tokensIn,tokensOut}` (for `llm_usage`) and supports a cacheable stable system prefix.
2. **Vercel `after()`/`maxDuration`** for Slack async LLM after the 3s ack — confirm the
   function tier allows a long-enough `maxDuration`; otherwise drafts may not post (§5.5).
3. **Send-path migration** (webhook → `chat.postMessage`) touches the freshness-critical
   alert path — must stay idempotent (the `(jobId,type)` notification gate, `slack.ts:63`)
   and never double-send. Needs care.
4. **Daily agent cap** number — the chat is user-driven and uncapped by nature; pick a
   sane daily `agent` cap (reuse caps UI) to bound spend.
5. **Letter-extraction reliability** — if the model omits `⟦LETTER⟧` markers, fall back to a
   "Use this message as the draft" affordance on any assistant bubble (web) so the user is
   never stuck. Confirm we want that fallback.
6. **Upload size** — 4 MB ceiling vs. large design-portfolio PDFs; acceptable? (Alternative:
   Vercel Blob, but the brief says no new paid infra — so **not** now.)
7. **Resume dual-home** — keep `operator_files.resume` as the canonical resume surfaced
   read-only in the library, or migrate it into `letter_documents`? (Recommend surface, no
   byte migration.)
8. **Model id for GPT-5.6 Terra** in `model-config` slot config — confirm the id string.

---

## 8. What I deliberately did NOT include (scope discipline)

- **Unconnected / scratch conversations.** A conversation always has a job — that is what
  makes the attach semantics and Slack thread binding clean. Free-floating letters were not
  asked for and would fork the model.
- **Per-source conversation forking.** Explicitly rejected in favor of one-conversation-per-
  job with per-message `source` (§3.2) — the elegant core.
- **Letters for manual Funnel entries** (`tracked_applications`) — they have no `jobs` row,
  hence no `letter_drafts` slot. Noted as a later extension (would need a nullable-target
  draft model); out of scope now.
- **Rich WYSIWYG / PDF export of the final letter.** V1 is chat + an editable text draft +
  Copy; the app stores text. PDF/branded export is a later nicety.
- **Slack Canvas** (chose `files.uploadV2`), **slash-command** entry, and **inline draft
  editing inside Slack** (revise via thread reply instead).
- **Real-time multi-window sync** of an open web conversation while Slack edits it — reloads
  reflect the shared conversation; live push (SSE fan-out to the web page from a Slack turn)
  is a polish item, not launch.
- **`letters.approve_draft` as a declared Steerable action** — deferred (see below). Approve
  is a deliberate human moment; auto-steering it is not needed at launch.
- **New paid infra** (Blob storage, a queue, a vector DB). Everything fits Postgres + the
  provider abstraction, per the constraints.

### Steering integration note (brief, per the brief)

The workspace should **publish facts** on its surface via the existing `SteeringFacts`
pattern (docs count by kind, `instructions.present`, `connected_job.id`, `conversation.model`,
`draft.attached`) so the global Steering panel can answer "does this job have a letter yet?"
Declaring **actions** is a deliberate *later* step: the natural candidates are
`letters.approve_draft` (undoable → restore the prior `letter_drafts` row/none) and possibly
`letters.connect_job`. These slot into the existing `actionMeta` + `registry.server.ts`
binding pattern (`letters.*` already lives there, `registry.server.ts:170-184`) with a
`durableWrite`/`undoable` shape identical to `letters.create_block`. Not needed for the v1
workspace; recommended once the human flow is proven.
```

---

## Key design decisions (summary)

- **One conversation per job**, `source` is per-message metadata — the same `letter_conversations` row is opened by `jobId` (web) or `(slackChannelId, slackThreadTs)` (Slack). This single choice makes "Slack continues the same chat" fall out for free. **The elegant core.**
- **Two authors, one slot.** Legacy block-assembly and the new generative chat both upsert the existing `letter_drafts` (unique per job). Added `source`/`conversation_id`/`approved_at` columns; last-write-wins but **always shows provenance**, and re-assemble warns before clobbering a workspace letter.
- **Generative ≠ block-assembly.** The workspace model *writes* original copy from uploaded docs + custom instructions; it does **not** touch `letter_blocks`. Clean separation from the operator kit.
- **Context library is global + collapsed-by-default** (`details/summary`), docs parsed to text on upload (**unpdf** for PDF — serverless-safe, **mammoth** for DOCX), stored in Postgres; original bytes only under ~1.5 MB.
- **Working-draft panel** beside chat (artifacts pattern); assistant wraps letters in `⟦LETTER⟧…⟦/LETTER⟧` so the server can extract a clean draft to preview/approve/render-in-Slack. Draft stays hand-editable.
- **Connect-a-job from both directions** — a searchable picker in the workspace, and repointed "Draft letter" entries on the job card/detail/Slack alert — both land in the same conversation.
- **Slack Phase 2** needs a real app (bot token + signing secret): `/api/slack/events` + `/api/slack/interactions`, HMAC signature verification on raw body, 3s-ack + `after()` for the LLM work, the letter delivered as a **`files.uploadV2` markdown snippet** in-thread (chosen over Canvas/modal). Toggle in Settings, default OFF.
- **`/operator` hidden** via a server-only `OPERATOR_ENABLED` flag (nav omit + route `notFound()`); nav item named **Letters** at `/letters`.
- Cost lands in the **existing `llm_usage` `kind:"agent"`**; add a daily agent cap.

## Open questions I'd want the orchestrator to close
1. Exact provider `chat()` streaming signature + whether it returns token counts and supports a cacheable system prefix.
2. Vercel `maxDuration` headroom for the Slack post-ack LLM call (the one real serverless risk).
3. Whether to migrate the existing `operator_files.resume` into the library or surface it read-only (I recommend surface).
4. The daily agent-cap number, the GPT-5.6 Terra model id, and confirming the 4 MB upload ceiling is acceptable (no Blob, per constraints).

The full doc (wireframes, drizzle DDL, route signatures, context-assembly recipe, Slack choreography, phased checklist with sizes/tests/risks) is at:
`/private/tmp/claude-501/-Users-admin-Projects-peregrine/648ffd9e-4526-4e51-92ec-3e87e8e8e31a/scratchpad/v5-letter-workspace-design.md`

