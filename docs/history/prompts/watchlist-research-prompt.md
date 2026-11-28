> **Historical design document from the original build; may not match the current code.**

# Research prompt — build a company watchlist

Use this template in a research-capable session. Replace every `{{PLACEHOLDER}}`
before running it. The resulting CSV can feed `scripts/seed-watchlist.ts`.

---

I'm building a watchlist of companies for an automated `{{TARGET_ROLE}}` job
monitoring system. Produce a CSV with exactly these columns:

`name,careers_url,tier,industry_tags,stage,notes`

Configuration:

- **Candidate background:** `{{CANDIDATE_BACKGROUND}}`
- **Target-role criteria:** `{{TARGET_ROLE_CRITERIA}}`
- **Preferred industries/products:** `{{INDUSTRY_STRATEGY}}`
- **Preferred company stages:** `{{STAGE_STRATEGY}}`
- **Location strategy:** `{{LOCATION_STRATEGY}}`
- **Target row count:** `{{TARGET_COUNT}}`
- **Tier mix:** `{{TIER_STRATEGY}}`

Field rules:

- **tier**: `A` for priority companies, `B` for useful coverage, and `W` for
  watch-only entries (unscreened finds or companies with known caveats — put
  the caveat in `notes`). Apply the supplied tier strategy consistently.
- **industry_tags**: semicolon-separated lowercase tags, e.g. `ai;devtools`.
- **stage**: one of `seed`, `series_a`, `series_b`, `growth`, `public`.
- **careers_url**: the actual careers or jobs page. Prefer a direct supported ATS
  board URL when one is discoverable. Supported ATS platforms:
  `{{SUPPORTED_ATS_PLATFORMS}}`.

Workflow:

1. Build a broad candidate-company list from the role, industry, stage, and
   location strategies above.
2. Verify each company is real and currently operating.
3. Verify each careers URL resolves and belongs to the company. Use the direct
   ATS board URL when available and record the ATS in `notes`.
4. Exclude companies whose only available hiring system is unsupported. List up
   to `{{DEFERRED_COUNT}}` promising unsupported companies separately after the
   CSV so they can be revisited later.
5. Remove duplicates by normalized company name and careers-board identity.
6. Assign tiers from evidence, not brand familiarity. Briefly note the decisive
   fit signal or uncertainty in `notes`.

Output only:

1. The CSV in one fenced code block, with the exact header and no extra columns.
2. A short deferred-company list with company, careers URL, and unsupported ATS.
