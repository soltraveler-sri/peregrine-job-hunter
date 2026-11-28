import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

/**
 * The claude-cli provider with `spawn` mocked out entirely: no real process
 * and no model call. Each spawned fake child is scripted by `behaviour`.
 */

interface SpawnCall {
  bin: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin: string;
  systemPrompt: string | null;
  child: FakeChild;
}

interface Behaviour {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  delayMs?: number;
  /** Emit an ENOENT spawn error instead of running. */
  enoent?: boolean;
  /** Ignore SIGTERM (only SIGKILL ends the process). */
  ignoreTerm?: boolean;
  /** Never exit on its own. */
  hang?: boolean;
}

class FakeChild extends EventEmitter {
  stdout = Object.assign(new EventEmitter(), { setEncoding: () => undefined });
  stderr = Object.assign(new EventEmitter(), { setEncoding: () => undefined });
  stdinText = "";
  stdin = Object.assign(new EventEmitter(), {
    end: (text: string) => {
      this.stdinText = text;
    },
  });
  signals: string[] = [];
  private closed = false;
  ignoreTerm = false;

  kill(signal: string) {
    this.signals.push(signal);
    if (signal === "SIGKILL" || !this.ignoreTerm) this.close(null);
    return true;
  }

  close(code: number | null) {
    if (this.closed) return;
    this.closed = true;
    this.emit("close", code);
  }
}

const state = vi.hoisted(() => ({
  calls: [] as unknown[],
  behaviours: [] as unknown[],
  defaultBehaviour: {} as unknown,
  running: 0,
  maxRunning: 0,
}));

vi.mock("node:child_process", () => ({
  spawn: (bin: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => {
    const behaviour = ((state.behaviours.shift() as Behaviour | undefined) ??
      (state.defaultBehaviour as Behaviour)) as Behaviour;
    const child = new FakeChild();
    child.ignoreTerm = Boolean(behaviour.ignoreTerm);
    const fileIndex = args.indexOf("--system-prompt-file");
    const systemFile = fileIndex === -1 ? null : args[fileIndex + 1];
    const call: SpawnCall = {
      bin,
      args,
      cwd: options.cwd,
      env: options.env,
      stdin: "",
      systemPrompt:
        systemFile && existsSync(systemFile) ? readFileSync(systemFile, "utf8") : null,
      child,
    };
    state.calls.push(call);
    state.running += 1;
    state.maxRunning = Math.max(state.maxRunning, state.running);
    child.on("close", () => {
      state.running -= 1;
    });
    setTimeout(() => {
      call.stdin = child.stdinText;
      if (behaviour.enoent) {
        child.emit(
          "error",
          Object.assign(new Error(`spawn ${bin} ENOENT`), { code: "ENOENT" }),
        );
        return;
      }
      if (behaviour.hang) return;
      setTimeout(() => {
        if (behaviour.stdout) child.stdout.emit("data", behaviour.stdout);
        if (behaviour.stderr) child.stderr.emit("data", behaviour.stderr);
        child.close(behaviour.exitCode ?? 0);
      }, behaviour.delayMs ?? 0);
    }, 0);
    return child;
  },
}));

import {
  buildClaudeCliArgs,
  buildClaudeCliEnv,
  checkClaudeCli,
  ClaudeCliError,
  claudeCliJsonCall,
  ClaudeCliLimiter,
  classifyClaudeCliFailure,
  parseClaudeCliOutput,
  renderTranscript,
  resetClaudeCliLimiterForTests,
  resolveClaudeCliConcurrency,
  runClaudeCli,
  STRIPPED_ENV_VARS,
} from "./claude-cli";

const calls = () => state.calls as SpawnCall[];

/** Shape of a real success envelope (Claude Code 2.1.x print mode, trimmed). */
function envelope(result: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result,
    stop_reason: "end_turn",
    api_error_status: null,
    total_cost_usd: 0.0021,
    usage: {
      input_tokens: 12,
      output_tokens: 4,
      cache_creation_input_tokens: 600,
      cache_read_input_tokens: 80,
    },
    modelUsage: { "claude-haiku-5-5": { inputTokens: 12, outputTokens: 4 } },
    ...extra,
  });
}

function errorEnvelope(status: number | null, result: string): string {
  return JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: true,
    result,
    api_error_status: status,
    total_cost_usd: 0,
    usage: { input_tokens: 0, output_tokens: 0 },
    modelUsage: {},
  });
}

beforeEach(() => {
  state.calls.length = 0;
  state.behaviours.length = 0;
  state.defaultBehaviour = { stdout: envelope("ok") };
  state.running = 0;
  state.maxRunning = 0;
  resetClaudeCliLimiterForTests();
  vi.unstubAllEnvs();
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetClaudeCliLimiterForTests();
});

describe("buildClaudeCliArgs", () => {
  it("builds the print-mode argv with no tools, no settings, no session", () => {
    expect(
      buildClaudeCliArgs({
        model: "claude-cli:sonnet",
        effort: "medium",
        systemPromptFile: "/t/system.md",
      }),
    ).toEqual([
      "-p",
      "--model",
      "sonnet",
      "--effort",
      "medium",
      "--tools",
      "",
      "--strict-mcp-config",
      "--setting-sources",
      "",
      "--disable-slash-commands",
      "--system-prompt-file",
      "/t/system.md",
      "--no-session-persistence",
      "--output-format",
      "json",
    ]);
  });

  it("never uses --bare, which ignores the subscription login", () => {
    expect(buildClaudeCliArgs({ model: "haiku", systemPromptFile: "/f" })).not.toContain(
      "--bare",
    );
  });

  it("omits effort when unset or when the model rejects it", () => {
    expect(
      buildClaudeCliArgs({ model: "claude-cli:haiku", effort: null, systemPromptFile: "/f" }),
    ).not.toContain("--effort");
    expect(
      buildClaudeCliArgs({
        model: "claude-cli:claude-haiku-4-5",
        effort: "low",
        systemPromptFile: "/f",
      }),
    ).not.toContain("--effort");
    const full = buildClaudeCliArgs({
      model: "claude-cli:claude-opus-5-5",
      effort: "high",
      systemPromptFile: "/f",
    });
    expect(full.slice(1, 5)).toEqual(["--model", "claude-opus-5-5", "--effort", "high"]);
  });
});

describe("buildClaudeCliEnv", () => {
  it("strips API credentials, endpoint overrides and parent-session variables, keeps the rest", () => {
    const parent: Record<string, string | undefined> = {
      PATH: "/usr/bin",
      HOME: "/home/u",
      CLAUDE_CONFIG_DIR: "/home/u/.claude",
      ANTHROPIC_API_KEY: "sk-test",
      ANTHROPIC_AUTH_TOKEN: "tok",
      ANTHROPIC_BASE_URL: "https://proxy.invalid",
      CLAUDE_CODE_USE_BEDROCK: "1",
      CLAUDE_CODE_USE_VERTEX: "1",
      CLAUDECODE: "1",
      CLAUDE_CODE_SESSION_ID: "abc",
      CLAUDE_EFFORT: "max",
    };
    const child = buildClaudeCliEnv(parent);
    for (const key of STRIPPED_ENV_VARS) expect(child[key]).toBeUndefined();
    expect(child).toMatchObject({
      PATH: "/usr/bin",
      HOME: "/home/u",
      CLAUDE_CONFIG_DIR: "/home/u/.claude",
    });
    expect(parent.ANTHROPIC_API_KEY).toBe("sk-test"); // the parent env is not mutated
  });
});

describe("parseClaudeCliOutput", () => {
  const base = { stderr: "", exitCode: 0, requestedModel: "claude-cli:haiku", durationMs: 5 };

  it("reads text, tokens, the model that ran and the notional cost", () => {
    expect(parseClaudeCliOutput({ ...base, stdout: `${envelope("YES")}\n` })).toEqual({
      text: "YES",
      model: "claude-haiku-5-5",
      tokensIn: 12,
      tokensOut: 4,
      cacheReadTokens: 80,
      cacheCreationTokens: 600,
      notionalCostUsd: 0.0021,
      stopReason: "end_turn",
      durationMs: 5,
    });
  });

  it("finds the envelope line after other output and falls back to the requested model", () => {
    const stdout = `Warning: something\n${envelope("hi", { modelUsage: {} })}\n`;
    const parsed = parseClaudeCliOutput({ ...base, stdout });
    expect(parsed.text).toBe("hi");
    expect(parsed.model).toBe("haiku");
  });

  it.each([
    [401, "Invalid API key · Please run /login", "not_logged_in"],
    [null, "Not logged in · Please run /login", "not_logged_in"],
    [429, "rate limited", "rate_limited"],
    [null, "Claude AI usage limit reached|1767225600", "rate_limited"],
    [null, "You've hit your session limit · resets 3pm", "rate_limited"],
    [529, "Overloaded", "rate_limited"],
    [404, "There's an issue with the selected model (claude-nope).", "other"],
  ])("classifies an error envelope (status %s, %s) as %s", (status, text, kind) => {
    try {
      parseClaudeCliOutput({ ...base, exitCode: 1, stdout: errorEnvelope(status, text) });
      throw new Error("expected a ClaudeCliError");
    } catch (error) {
      expect(error).toBeInstanceOf(ClaudeCliError);
      expect((error as ClaudeCliError).kind).toBe(kind);
      expect((error as ClaudeCliError).deferrable).toBe(kind !== "other");
    }
  });

  it("treats unreadable output on a clean exit as bad_output, not deferrable", () => {
    expect(() => parseClaudeCliOutput({ ...base, stdout: "not json" })).toThrow(
      expect.objectContaining({ kind: "bad_output", deferrable: false }),
    );
  });

  it("classifies a failure with no envelope from stderr", () => {
    expect(() =>
      parseClaudeCliOutput({
        ...base,
        exitCode: 1,
        stdout: "",
        stderr: "Error: Not logged in. Please run /login",
      }),
    ).toThrow(expect.objectContaining({ kind: "not_logged_in", deferrable: true }));
    expect(() =>
      parseClaudeCliOutput({
        ...base,
        exitCode: 2,
        stdout: "",
        stderr: "error: unknown option",
      }),
    ).toThrow(expect.objectContaining({ kind: "other" }));
  });

  it("rejects a success envelope without a text result", () => {
    expect(() =>
      parseClaudeCliOutput({
        ...base,
        stdout: JSON.stringify({ type: "result", subtype: "success", is_error: false }),
      }),
    ).toThrow(expect.objectContaining({ kind: "bad_output" }));
  });

  it("classifyClaudeCliFailure prefers the status over text", () => {
    expect(classifyClaudeCliFailure({ apiErrorStatus: 403, text: "rate limit" })).toBe(
      "not_logged_in",
    );
    expect(classifyClaudeCliFailure({ text: "something else" })).toBe("other");
  });
});

describe("runClaudeCli", () => {
  it("spawns the CLI in a fresh temp dir with the system file, prompt on stdin, stripped env", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-should-not-leak");
    vi.stubEnv("CLAUDE_BIN", "/opt/claude/bin/claude");
    const result = await runClaudeCli({
      system: "SYSTEM PROMPT",
      user: "USER PROMPT",
      model: "claude-cli:haiku",
      effort: "low",
    });
    expect(result.text).toBe("ok");
    const [call] = calls();
    expect(call.bin).toBe("/opt/claude/bin/claude");
    expect(call.args).toContain("--setting-sources");
    expect(call.systemPrompt).toBe("SYSTEM PROMPT");
    expect(call.stdin).toBe("USER PROMPT");
    expect(call.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(call.cwd).toContain("peregrine-claude-cli-");
    expect(call.args[call.args.indexOf("--system-prompt-file") + 1].startsWith(call.cwd)).toBe(
      true,
    );
    expect(existsSync(call.cwd)).toBe(false); // removed after the call
  });

  it("reports a missing binary as not_installed (deferrable)", async () => {
    state.behaviours.push({ enoent: true });
    await expect(
      runClaudeCli({ system: "s", user: "u", model: "haiku" }),
    ).rejects.toMatchObject({
      kind: "not_installed",
      deferrable: true,
    });
    expect(existsSync(calls()[0].cwd)).toBe(false);
  });

  it("kills an overrunning call with SIGTERM, then SIGKILL, and reports a timeout", async () => {
    state.behaviours.push({ hang: true, ignoreTerm: true });
    await expect(
      runClaudeCli({ system: "s", user: "u", model: "haiku", timeoutMs: 20, killGraceMs: 10 }),
    ).rejects.toMatchObject({ kind: "timeout", deferrable: true });
    expect(calls()[0].child.signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("does not send SIGKILL when SIGTERM is enough", async () => {
    state.behaviours.push({ hang: true });
    // A generous grace window: the fake child exits on SIGTERM almost at once,
    // so the run settles long before it; a tight window flaked under load.
    await expect(
      runClaudeCli({ system: "s", user: "u", model: "haiku", timeoutMs: 20, killGraceMs: 5_000 }),
    ).rejects.toMatchObject({
      kind: "timeout",
    });
    expect(calls()[0].child.signals).toEqual(["SIGTERM"]);
  });

  it("does not start a call whose deadline has already passed", async () => {
    await expect(
      runClaudeCli({ system: "s", user: "u", model: "haiku", deadlineMs: Date.now() - 1 }),
    ).rejects.toMatchObject({ kind: "deadline", deferrable: true });
    expect(calls()).toHaveLength(0);
  });

  it("runs at most CLAUDE_CLI_CONCURRENCY calls at once", async () => {
    vi.stubEnv("CLAUDE_CLI_CONCURRENCY", "2");
    state.defaultBehaviour = { stdout: envelope("ok"), delayMs: 30 };
    const run = () => runClaudeCli({ system: "s", user: "u", model: "haiku" });
    await Promise.all([run(), run(), run(), run(), run()]);
    expect(calls()).toHaveLength(5);
    expect(state.maxRunning).toBe(2);
  });

  it("does not count queue time against the per-call timeout", async () => {
    vi.stubEnv("CLAUDE_CLI_CONCURRENCY", "1");
    // Queue wait (200 ms) far exceeds the second call's timeout (100 ms), and
    // its own run (5 ms) is far under it, so load cannot flip the verdict.
    state.behaviours.push({ stdout: envelope("first"), delayMs: 200 });
    state.behaviours.push({ stdout: envelope("second"), delayMs: 5 });
    const [first, second] = await Promise.all([
      runClaudeCli({ system: "s", user: "u", model: "haiku" }),
      runClaudeCli({ system: "s", user: "u", model: "haiku", timeoutMs: 100 }),
    ]);
    expect(first.text).toBe("first");
    expect(second.text).toBe("second");
  });

  it("defers a queued call whose deadline passes before a slot frees", async () => {
    vi.stubEnv("CLAUDE_CLI_CONCURRENCY", "1");
    state.behaviours.push({ stdout: envelope("first"), delayMs: 80 });
    const first = runClaudeCli({ system: "s", user: "u", model: "haiku" });
    const second = runClaudeCli({
      system: "s",
      user: "u",
      model: "haiku",
      deadlineMs: Date.now() + 20,
    });
    await expect(second).rejects.toMatchObject({ kind: "deadline", deferrable: true });
    await expect(first).resolves.toMatchObject({ text: "first" });
    expect(calls()).toHaveLength(1);
  });
});

describe("ClaudeCliLimiter", () => {
  it("hands slots over in FIFO order and frees them on release", async () => {
    const limiter = new ClaudeCliLimiter(1);
    const order: string[] = [];
    const releaseA = await limiter.acquire();
    const b = limiter.acquire().then((release) => {
      order.push("b");
      return release;
    });
    const c = limiter.acquire().then((release) => {
      order.push("c");
      return release;
    });
    expect(limiter.waiting).toBe(2);
    releaseA();
    (await b)();
    (await c)();
    expect(order).toEqual(["b", "c"]);
    expect(limiter.running).toBe(0);
    expect(limiter.waiting).toBe(0);
  });

  it("removes an aborted waiter from the queue", async () => {
    const limiter = new ClaudeCliLimiter(1);
    const release = await limiter.acquire();
    const controller = new AbortController();
    const waiting = limiter.acquire({ signal: controller.signal });
    controller.abort();
    await expect(waiting).rejects.toBeInstanceOf(ClaudeCliError);
    expect(limiter.waiting).toBe(0);
    release();
    expect(limiter.running).toBe(0);
  });

  it("resolveClaudeCliConcurrency defaults to 2 and rejects junk loudly", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(resolveClaudeCliConcurrency({})).toBe(2);
    expect(resolveClaudeCliConcurrency({ CLAUDE_CLI_CONCURRENCY: "4" })).toBe(4);
    expect(resolveClaudeCliConcurrency({ CLAUDE_CLI_CONCURRENCY: "0" })).toBe(2);
    expect(resolveClaudeCliConcurrency({ CLAUDE_CLI_CONCURRENCY: "999" })).toBe(16);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("CLAUDE_CLI_CONCURRENCY"));
    error.mockRestore();
  });
});

describe("claudeCliJsonCall", () => {
  const schema = z.object({ answer: z.enum(["yes", "no"]), confidence: z.number() });

  it("appends the JSON contract to the system prompt and validates the reply", async () => {
    state.behaviours.push({
      stdout: envelope('```json\n{"answer":"yes","confidence":0.9}\n```'),
    });
    const result = await claudeCliJsonCall({
      system: "Judge.",
      user: "q",
      model: "claude-cli:haiku",
      schema,
    });
    expect(result.output).toEqual({ answer: "yes", confidence: 0.9 });
    expect(result.reason).toBeNull();
    const system = calls()[0].systemPrompt ?? "";
    expect(system.startsWith("Judge.")).toBe(true);
    expect(system).toContain("Reply with one JSON object");
    expect(system).toContain('"confidence"');
  });

  it("returns null with a reason when the reply misses the schema", async () => {
    state.behaviours.push({ stdout: envelope('{"answer":"maybe","confidence":1}') });
    const result = await claudeCliJsonCall({ system: "s", user: "q", model: "haiku", schema });
    expect(result.output).toBeNull();
    expect(result.reason).toContain("answer");
  });
});

describe("renderTranscript", () => {
  it("passes a single message through and frames earlier turns as context", () => {
    expect(renderTranscript([{ role: "user", content: "hi" }])).toBe("hi");
    const text = renderTranscript([
      { role: "user", content: "first" },
      { role: "assistant", content: "reply" },
      { role: "user", content: "last" },
    ]);
    expect(text).toContain("[assistant]\nreply");
    expect(text.trim().endsWith("Final message:\n\nlast")).toBe(true);
  });
});

describe("checkClaudeCli", () => {
  it("reports version and login without account identifiers", async () => {
    state.behaviours.push({ stdout: "2.1.332 (Claude Code)\n" });
    state.behaviours.push({
      stdout: JSON.stringify({
        loggedIn: true,
        authMethod: "claude.ai",
        apiProvider: "firstParty",
        email: "someone@example.com",
        subscriptionType: "pro",
      }),
    });
    const status = await checkClaudeCli();
    expect(status).toEqual({
      installed: true,
      version: "2.1.332 (Claude Code)",
      loggedIn: true,
      authMethod: "claude.ai",
      apiProvider: "firstParty",
      subscriptionType: "pro",
      error: null,
    });
    expect(calls().map((c) => c.args)).toEqual([["--version"], ["auth", "status", "--json"]]);
  });

  it("reports a missing CLI", async () => {
    state.behaviours.push({ enoent: true });
    const status = await checkClaudeCli();
    expect(status.installed).toBe(false);
    expect(status.error).toContain("not found");
  });

  it("reports a logged-out CLI", async () => {
    state.behaviours.push({ stdout: "2.1.332 (Claude Code)\n" });
    state.behaviours.push({ stdout: JSON.stringify({ loggedIn: false }), exitCode: 1 });
    const status = await checkClaudeCli();
    expect(status).toMatchObject({ installed: true, loggedIn: false, authMethod: null });
    expect(status.error).toContain("not logged in");
  });
});
