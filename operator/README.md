# Operator configuration examples

The files in this directory are fictional, safe-to-share format references:

- `operator-profile.md` — candidate background, positioning, portfolio evidence,
  and criteria narrative. This is the enrichment scoring context.
- `scoring-directives.md` — optional authoritative calibration that can change
  how profile evidence is scored without mixing those rules into biography.

Runtime enrichment reads DB-backed settings, not these files. To initialize an
instance, replace the fictional content with truthful configuration and run the
corresponding push command. The dashboard Settings page is the primary editing
surface after initialization.

- `npm run profile:push` pushes `operator-profile.md`.
- `npm run scoring-directives:push` pushes `scoring-directives.md`.

Both push commands refuse to overwrite an existing DB row unless passed `--force`.
