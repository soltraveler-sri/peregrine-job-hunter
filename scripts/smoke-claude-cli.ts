/**
 * claude-cli provider smoke: checks the `claude` CLI is installed and logged
 * in, then makes ONE tiny real call through the same runner the pipeline
 * uses and prints the parsed envelope.
 *
 *   npm run smoke:claude-cli              # claude-cli:haiku, low effort
 *   npm run smoke:claude-cli -- sonnet    # another alias or model id
 *
 * On a subscription login (authMethod "claude.ai") the call uses the plan's
 * usage, not API billing. Needs no database and no API key; any
 * ANTHROPIC_API_KEY in the environment is removed from the CLI's environment.
 */
import { checkClaudeCli, ClaudeCliError, runClaudeCli } from "@/llm/claude-cli";

async function main(): Promise<number> {
  const model = `claude-cli:${(process.argv[2] ?? "haiku").replace(/^claude-cli:/, "")}`;

  const status = await checkClaudeCli();
  console.log("preflight", JSON.stringify(status, null, 2));
  if (!status.installed || !status.loggedIn) {
    console.error(`FAIL preflight: ${status.error ?? "not ready"}`);
    return 1;
  }
  if (status.authMethod !== "claude.ai") {
    console.warn(
      `note: authMethod is "${status.authMethod}", not "claude.ai"; this call is not on a Claude subscription login`,
    );
  }

  const startedAt = Date.now();
  try {
    const result = await runClaudeCli({
      system: "You are a connectivity check. Reply with exactly the word: pong",
      user: "ping",
      model,
      effort: "low",
      timeoutMs: 60_000,
    });
    const wallMs = Date.now() - startedAt;
    console.log("result", JSON.stringify({ ...result, wallMs }, null, 2));
    const ok = /pong/i.test(result.text);
    console.log(
      ok ? `PASS ${model} replied in ${wallMs} ms` : `FAIL unexpected reply: ${result.text}`,
    );
    return ok ? 0 : 1;
  } catch (error) {
    if (error instanceof ClaudeCliError) {
      console.error(
        `FAIL ${error.kind}${error.deferrable ? " (deferrable)" : ""}: ${error.message}`,
      );
    } else {
      console.error(`FAIL ${error instanceof Error ? error.message : String(error)}`);
    }
    return 1;
  }
}

main().then((code) => process.exit(code));
