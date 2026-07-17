<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

## Disk & repo housekeeping

Follow these to avoid accumulating storage bloat. They are guardrails, not
restrictions — you're still free to install, build, download, and test
whatever the task genuinely needs.

1. Never commit dependencies or build output to git. Make sure .gitignore
   excludes at least: node_modules/, .next/, dist/, build/, target/, .venv/,
   __pycache__/, *.log, .DS_Store, and any large binaries or model weights
   (*.whl, *.gguf, *.bin, *.safetensors, *.dylib, *.node). If you find any of
   these already tracked in git, point it out instead of committing more.

2. Don't make full duplicate copies or re-clones of a repo to do work. Use a
   git branch or `git worktree`. For a checkpoint/backup, use a git commit or
   `git bundle`, never a folder copy like "project-copy" or "project-v2".

3. Use the package manager the repo already uses (the one whose lockfile is
   present). Don't introduce a second one.

4. Keep large or generated files out of the repo. Put scratch/temporary files
   in the system temp dir ($TMPDIR), not inside the project folder.

5. Don't leave heavy downloads behind. Don't save installers (.dmg, .pkg),
   datasets, or model files into the repo or Downloads. Use a shared cache,
   and if you fetch anything over ~500 MB, tell me what and how big.

6. Before a step that will download or generate more than ~1 GB, tell me first.

7. After a heavy or one-off build, clean up build dirs you created solely for
   that task, and flag anything larger than ~200 MB you've left behind so I
   can decide whether to keep it.

8. Prefer reproducible installs (e.g. `npm ci`, build-from-source on demand)
   over checking in heavy artifacts.

## Test & eval cost discipline

Tests and evals that make real model/API calls cost money. Running them is expected and
encouraged — the goal is **intentionality and efficiency, NOT avoidance**. Before a run
that will spend on API calls:

- **Right-size it.** Use the fewest passes / samples / model-arms / sizes that give a
  trustworthy signal. Pilot small first, then scale only if the signal needs it; prune
  dimensions once a trend is clear.
- **Match spend to importance.** A larger spend is warranted for a high-stakes task
  (validating a production change, eval'ing an expensive model like Opus) and not for a
  routine check. Rule of thumb: if a single run will cost more than a few dollars — or is
  non-trivial on a *cheap* model (a `-mini`/`-nano` tier) — say so up front and confirm
  it's warranted before launching.
- **Prefer free validation where it suffices.** Mock-provider unit tests and dry-runs
  catch most correctness/wiring bugs at zero cost; reserve real-call runs for what
  genuinely needs them (real model behavior, end-to-end integration).
- **Not a ban.** Do run cost-incurring tests when the task calls for it — being careless
  about the VOLUME of API calls is the thing to avoid, not spending itself.

Guiding principle, not a hard cap.
