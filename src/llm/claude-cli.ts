import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  CLAUDE_CLI_PREFIX,
  claudeCliModelName,
  isClaudeCliModel,
  isValidClaudeCliModel,
  modelSupportsEffort,
  type LlmEffort,
} from "@/llm/model-config";

/**
 * The "claude-cli" model provider: single-shot model calls run through the
 * local `claude` CLI (Claude Code) in print mode, on the user's Claude Code
 * subscription login. No API key is involved.
 *
 * A slot selects it with a model name of the form `claude-cli:<model>`, where
 * <model> is a CLI alias (sonnet, opus, haiku) or a full model id.
 *
 * Every call:
 *  - runs in a fresh, empty temporary working directory (removed afterwards),
 *    so no project CLAUDE.md, settings or git state is picked up;
 *  - loads no setting sources (`--setting-sources ""`), which keeps the
 *    user's own CLAUDE.md, hooks, plugins and settings out of scoring calls;
 *  - has no built-in tools, no MCP servers, no slash commands or skills, and
 *    saves no session transcript;
 *  - receives the system prompt as a file and the user prompt on stdin, and
 *    returns one JSON envelope on stdout.
 *
 * Calls share a process-wide concurrency limit (CLAUDE_CLI_CONCURRENCY,
 * default 2). Time spent waiting for a slot does not count against the
 * per-call timeout, but a call never starts after the caller's deadline.
 *
 * Environment variables are read from process.env directly rather than
 * through getEnv(): the smoke script and setup checks run without a database.
 */

export { CLAUDE_CLI_PREFIX, claudeCliModelName, isClaudeCliModel, isValidClaudeCliModel };

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type ClaudeCliErrorKind =
  | "not_installed"
  | "not_logged_in"
  | "rate_limited"
  | "timeout"
  /** The caller's deadline passed while the call waited for a slot; it never started. */
  | "deadline"
  | "bad_output"
  | "other";

/**
 * Deferrable failures say nothing about the input: the provider was
 * unavailable, so the work should be retried later rather than recorded as a
 * failed result.
 */
const DEFERRABLE_KINDS: ReadonlySet<ClaudeCliErrorKind> = new Set([
  "not_installed",
  "not_logged_in",
  "rate_limited",
  "timeout",
  "deadline",
]);

const USER_MESSAGES: Record<ClaudeCliErrorKind, string> = {
  not_installed:
    "The Claude Code CLI (`claude`) was not found. Install Claude Code, or set CLAUDE_BIN to the path of the claude executable.",
  not_logged_in:
    "Claude Code is not logged in. Run `claude` in a terminal and sign in with /login, then try again.",
  rate_limited:
    "Claude Code reported a usage or rate limit. Work is deferred and will be retried after the limit resets.",
  timeout: "The Claude Code call timed out. The work is deferred and will be retried.",
  deadline: "The Claude Code call was not started because the run's time budget had passed.",
  bad_output: "The Claude Code CLI returned output that could not be read.",
  other: "The Claude Code call failed.",
};

export class ClaudeCliError extends Error {
  readonly kind: ClaudeCliErrorKind;
  readonly deferrable: boolean;
  /** Diagnostic detail (CLI message, exit code). Never contains prompt text. */
  readonly detail: string;

  constructor(kind: ClaudeCliErrorKind, detail = "") {
    super(detail ? `${USER_MESSAGES[kind]} (${detail})` : USER_MESSAGES[kind]);
    this.name = "ClaudeCliError";
    this.kind = kind;
    this.deferrable = DEFERRABLE_KINDS.has(kind);
    this.detail = detail;
  }
}

const AUTH_PATTERN =
  /not logged in|please run \/login|run \/login|invalid api key|oauth token (has )?(expired|revoked)|authentication_error|please log in|login required/i;
// Subscription usage limits ("usage limit reached", "hit your limit · resets
// 3pm"), API rate limits, and capacity overload (529) are all transient
// conditions of the provider, so they are classified together and deferred.
const RATE_PATTERN =
  /usage limit|rate[ _-]?limit|limit reached|hit your [a-z -]*limit|too many requests|overloaded/i;

/** Map a CLI failure (envelope fields and/or stderr) to an error kind. */
export function classifyClaudeCliFailure(input: {
  apiErrorStatus?: number | null;
  text?: string;
  stderr?: string;
}): ClaudeCliErrorKind {
  const status = input.apiErrorStatus ?? null;
  if (status === 401 || status === 403) return "not_logged_in";
  if (status === 429 || status === 529) return "rate_limited";
  const haystack = `${input.text ?? ""}\n${input.stderr ?? ""}`;
  if (AUTH_PATTERN.test(haystack)) return "not_logged_in";
  if (RATE_PATTERN.test(haystack)) return "rate_limited";
  return "other";
}

// ---------------------------------------------------------------------------
// Arguments and environment
// ---------------------------------------------------------------------------

type EnvLike = Record<string, string | undefined>;

export function claudeCliBin(env: EnvLike = process.env): string {
  return env.CLAUDE_BIN?.trim() || "claude";
}

export function buildClaudeCliArgs(options: {
  model: string;
  effort?: LlmEffort | null;
  systemPromptFile: string;
}): string[] {
  const model = claudeCliModelName(options.model);
  // Effort is passed where the model takes it; legacy Haiku ids reject it.
  // Aliases (sonnet, opus, haiku) resolve to current models, which all do.
  const effort = options.effort && modelSupportsEffort(model) ? options.effort : null;
  return [
    "-p",
    "--model",
    model,
    ...(effort ? ["--effort", effort] : []),
    // No built-in tools: these are single-shot text calls.
    "--tools",
    "",
    // No MCP servers from any configuration.
    "--strict-mcp-config",
    // Load no user, project or local settings: keeps the user's CLAUDE.md,
    // hooks, plugins and permission settings out of the call. Authentication
    // is unaffected. (`--bare` is deliberately not used: it reads only an API
    // key and never the subscription login.)
    "--setting-sources",
    "",
    "--disable-slash-commands",
    "--system-prompt-file",
    options.systemPromptFile,
    "--no-session-persistence",
    "--output-format",
    "json",
  ];
}

/**
 * Variables removed from the child's environment:
 *  - ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN: when present, the CLI bills the
 *    API account instead of using the subscription login.
 *  - ANTHROPIC_BASE_URL, CLAUDE_CODE_USE_BEDROCK, CLAUDE_CODE_USE_VERTEX:
 *    would route the call to another endpoint or cloud provider.
 *  - CLAUDECODE, CLAUDE_CODE_SESSION_ID, CLAUDE_CODE_CHILD_SESSION, and the
 *    other session variables: present when the app itself was started from a
 *    Claude Code session. A scoring call is not a child of that session and
 *    must not attach to it or inherit its effort.
 * CLAUDE_CONFIG_DIR is kept: it locates the login.
 */
export const STRIPPED_ENV_VARS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_CHILD_NOTES_DIR",
  "CLAUDE_PID",
  "CLAUDE_EFFORT",
] as const;

export function buildClaudeCliEnv(env: EnvLike = process.env): NodeJS.ProcessEnv {
  const child = { ...env } as NodeJS.ProcessEnv;
  for (const key of STRIPPED_ENV_VARS) delete child[key];
  return child;
}

// ---------------------------------------------------------------------------
// Envelope parsing
// ---------------------------------------------------------------------------

export interface ClaudeCliResult {
  text: string;
  /** The model that ran, as the CLI reports it; the requested name when absent. */
  model: string;
  /** Uncached input tokens (same meaning as the Anthropic API's input_tokens). */
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  /**
   * The CLI's list-price estimate for the call. Informational only: a
   * subscription call is not billed per token, so the cost ledger records $0.
   */
  notionalCostUsd: number | null;
  stopReason: string | null;
  durationMs: number;
}

const envelopeSchema = z
  .object({
    type: z.string().optional(),
    subtype: z.string().optional(),
    is_error: z.boolean().optional(),
    result: z.unknown().optional(),
    stop_reason: z.string().nullable().optional(),
    api_error_status: z.number().nullable().optional(),
    total_cost_usd: z.number().nullable().optional(),
    usage: z
      .object({
        input_tokens: z.number().optional(),
        output_tokens: z.number().optional(),
        cache_read_input_tokens: z.number().optional(),
        cache_creation_input_tokens: z.number().optional(),
      })
      .passthrough()
      .optional(),
    modelUsage: z.record(z.string(), z.unknown()).optional(),
    model: z.string().nullable().optional(),
  })
  .passthrough();

type Envelope = z.infer<typeof envelopeSchema>;

function readEnvelope(stdout: string): Envelope | null {
  const candidates = [stdout.trim(), ...stdout.split("\n").map((line) => line.trim())];
  for (const candidate of candidates) {
    if (!candidate.startsWith("{")) continue;
    try {
      const parsed = envelopeSchema.safeParse(JSON.parse(candidate));
      if (parsed.success) return parsed.data;
    } catch {
      // try the next candidate
    }
  }
  return null;
}

function firstLine(text: string, max = 300): string {
  const line = text.split("\n").find((l) => l.trim().length > 0) ?? "";
  return line.trim().slice(0, max);
}

/**
 * Turn the CLI's output into a result, or throw a typed ClaudeCliError. The
 * envelope is read even on a non-zero exit: API errors arrive as an envelope
 * with is_error set and exit code 1.
 */
export function parseClaudeCliOutput(input: {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  requestedModel: string;
  durationMs: number;
}): ClaudeCliResult {
  const envelope = readEnvelope(input.stdout);
  if (!envelope) {
    const kind = classifyClaudeCliFailure({ stderr: input.stderr, text: input.stdout });
    const detail = `exit ${input.exitCode ?? "signal"}: ${firstLine(input.stderr) || firstLine(input.stdout) || "no output"}`;
    throw new ClaudeCliError(
      kind === "other" ? (input.exitCode === 0 ? "bad_output" : "other") : kind,
      detail,
    );
  }
  const resultText = typeof envelope.result === "string" ? envelope.result : "";
  if (envelope.is_error || (envelope.subtype && envelope.subtype !== "success")) {
    const kind = classifyClaudeCliFailure({
      apiErrorStatus: envelope.api_error_status,
      text: resultText,
      stderr: input.stderr,
    });
    const status = envelope.api_error_status ? `status ${envelope.api_error_status}: ` : "";
    throw new ClaudeCliError(
      kind,
      `${status}${firstLine(resultText) || firstLine(input.stderr) || envelope.subtype || "error"}`,
    );
  }
  if (typeof envelope.result !== "string") {
    throw new ClaudeCliError("bad_output", "envelope has no text result");
  }
  const usage = envelope.usage ?? {};
  const reportedModel = Object.keys(envelope.modelUsage ?? {})[0] ?? envelope.model ?? null;
  return {
    text: envelope.result,
    model: reportedModel ?? claudeCliModelName(input.requestedModel),
    tokensIn: usage.input_tokens ?? 0,
    tokensOut: usage.output_tokens ?? 0,
    cacheReadTokens: usage.cache_read_input_tokens ?? 0,
    cacheCreationTokens: usage.cache_creation_input_tokens ?? 0,
    notionalCostUsd: envelope.total_cost_usd ?? null,
    stopReason: envelope.stop_reason ?? null,
    durationMs: input.durationMs,
  };
}

// ---------------------------------------------------------------------------
// Concurrency limiter
// ---------------------------------------------------------------------------

export const DEFAULT_CLAUDE_CLI_CONCURRENCY = 2;
const MAX_CLAUDE_CLI_CONCURRENCY = 16;

export function resolveClaudeCliConcurrency(env: EnvLike = process.env): number {
  const raw = env.CLAUDE_CLI_CONCURRENCY?.trim();
  if (!raw) return DEFAULT_CLAUDE_CLI_CONCURRENCY;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    console.error(
      `CLAUDE_CLI_CONCURRENCY="${raw}" is not a positive integer — using ${DEFAULT_CLAUDE_CLI_CONCURRENCY}`,
    );
    return DEFAULT_CLAUDE_CLI_CONCURRENCY;
  }
  return Math.min(value, MAX_CLAUDE_CLI_CONCURRENCY);
}

interface Waiter {
  resolve: () => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

/** FIFO semaphore. A waiter whose deadline passes or whose signal aborts leaves the queue. */
export class ClaudeCliLimiter {
  private active = 0;
  private readonly queue: Waiter[] = [];

  constructor(readonly limit: number) {}

  get running(): number {
    return this.active;
  }

  get waiting(): number {
    return this.queue.length;
  }

  acquire(
    options: { deadlineMs?: number; signal?: AbortSignal; now?: () => number } = {},
  ): Promise<() => void> {
    const now = options.now ?? Date.now;
    if (options.signal?.aborted) return Promise.reject(new ClaudeCliError("other", "aborted"));
    if (options.deadlineMs !== undefined && now() >= options.deadlineMs) {
      return Promise.reject(
        new ClaudeCliError("deadline", "deadline passed before the call started"),
      );
    }
    const release = this.releaser();
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve(release);
    }
    return new Promise<() => void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => leave(new ClaudeCliError("other", "aborted"));
      const waiter: Waiter = {
        resolve: () => {
          waiter.cleanup();
          resolve(release);
        },
        reject,
        cleanup: () => {
          if (timer) clearTimeout(timer);
          options.signal?.removeEventListener("abort", onAbort);
        },
      };
      const leave = (error: Error) => {
        const index = this.queue.indexOf(waiter);
        if (index !== -1) this.queue.splice(index, 1);
        waiter.cleanup();
        reject(error);
      };
      if (options.deadlineMs !== undefined) {
        timer = setTimeout(
          () =>
            leave(
              new ClaudeCliError("deadline", "deadline passed while waiting for a free slot"),
            ),
          Math.max(0, options.deadlineMs - now()),
        );
      }
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(waiter);
    });
  }

  private releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.queue.shift();
      if (next) {
        // The slot passes straight to the next waiter; `active` is unchanged.
        next.resolve();
      } else {
        this.active -= 1;
      }
    };
  }
}

let sharedLimiter: ClaudeCliLimiter | null = null;

function limiter(): ClaudeCliLimiter {
  sharedLimiter ??= new ClaudeCliLimiter(resolveClaudeCliConcurrency());
  return sharedLimiter;
}

/** Test-only: drop the shared limiter so the next call re-reads CLAUDE_CLI_CONCURRENCY. */
export function resetClaudeCliLimiterForTests(): void {
  sharedLimiter = null;
}

// ---------------------------------------------------------------------------
// The call
// ---------------------------------------------------------------------------

export const DEFAULT_CLAUDE_CLI_TIMEOUT_MS = 120_000;
/** Grace between SIGTERM and SIGKILL when a call overruns. */
export const CLAUDE_CLI_KILL_GRACE_MS = 5_000;
const MAX_STDOUT_BYTES = 16 * 1024 * 1024;

export interface ClaudeCliRequest {
  system: string;
  user: string;
  /** `claude-cli:<model>` or the bare alias / id. */
  model: string;
  effort?: LlmEffort | null;
  /** Wall-clock limit for the process once it starts; queue time is excluded. */
  timeoutMs?: number;
  /** Epoch ms after which the call must not start (it is deferred instead). */
  deadlineMs?: number;
  signal?: AbortSignal;
  /** Grace between SIGTERM and SIGKILL on timeout; defaults to CLAUDE_CLI_KILL_GRACE_MS. */
  killGraceMs?: number;
}

interface ProcessOutcome {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  spawnError: NodeJS.ErrnoException | null;
}

function runProcess(
  bin: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    input: string;
    timeoutMs: number;
    signal?: AbortSignal;
    killGraceMs?: number;
  },
): Promise<ProcessOutcome> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const child = spawn(bin, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const finish = (outcome: Omit<ProcessOutcome, "stdout" | "stderr" | "timedOut">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({ stdout, stderr, timedOut, ...outcome });
    };
    const terminate = () => {
      child.kill("SIGTERM");
      killTimer ??= setTimeout(
        () => child.kill("SIGKILL"),
        options.killGraceMs ?? CLAUDE_CLI_KILL_GRACE_MS,
      );
    };
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, options.timeoutMs);
    const onAbort = () => terminate();
    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < MAX_STDOUT_BYTES) stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < 64 * 1024) stderr += chunk;
    });
    child.on("error", (error: NodeJS.ErrnoException) =>
      finish({ exitCode: null, spawnError: error }),
    );
    child.on("close", (code: number | null) => finish({ exitCode: code, spawnError: null }));
    // A child that exits before reading stdin raises EPIPE here; the exit is
    // what gets reported.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(options.input);
  });
}

/**
 * Run one print-mode call through the `claude` CLI and return the parsed
 * reply. Throws ClaudeCliError on any failure; `error.deferrable` says
 * whether the work should be retried later.
 */
export async function runClaudeCli(request: ClaudeCliRequest): Promise<ClaudeCliResult> {
  const release = await limiter().acquire({
    deadlineMs: request.deadlineMs,
    signal: request.signal,
  });
  let dir: string | null = null;
  try {
    dir = await mkdtemp(join(tmpdir(), "peregrine-claude-cli-"));
    const systemPromptFile = join(dir, "system.md");
    await writeFile(systemPromptFile, request.system, "utf8");
    const args = buildClaudeCliArgs({
      model: request.model,
      effort: request.effort,
      systemPromptFile,
    });
    const startedAt = Date.now();
    const outcome = await runProcess(claudeCliBin(), args, {
      cwd: dir,
      env: buildClaudeCliEnv(),
      input: request.user,
      timeoutMs: request.timeoutMs ?? DEFAULT_CLAUDE_CLI_TIMEOUT_MS,
      signal: request.signal,
      killGraceMs: request.killGraceMs,
    });
    const durationMs = Date.now() - startedAt;
    if (outcome.spawnError) {
      throw new ClaudeCliError(
        outcome.spawnError.code === "ENOENT" ? "not_installed" : "other",
        `${outcome.spawnError.code ?? "spawn error"}: ${outcome.spawnError.message}`,
      );
    }
    if (outcome.timedOut) {
      throw new ClaudeCliError(
        "timeout",
        `no reply within ${Math.round((request.timeoutMs ?? DEFAULT_CLAUDE_CLI_TIMEOUT_MS) / 1000)}s`,
      );
    }
    if (request.signal?.aborted) throw new ClaudeCliError("other", "aborted");
    return parseClaudeCliOutput({
      stdout: outcome.stdout,
      stderr: outcome.stderr,
      exitCode: outcome.exitCode,
      requestedModel: request.model,
      durationMs,
    });
  } finally {
    release();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// JSON replies
// ---------------------------------------------------------------------------

/** Pull the JSON object out of a reply and validate it; tolerates a code fence or stray prose. */
export function parseCliJsonReply<T>(
  text: string,
  schema: z.ZodType<T>,
): { ok: true; value: T } | { ok: false; reason: string } {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return { ok: false, reason: "no JSON object in the reply" };
  let raw: unknown;
  try {
    raw = JSON.parse(text.slice(start, end + 1));
  } catch (error) {
    return {
      ok: false,
      reason: `not valid JSON (${error instanceof Error ? error.message : String(error)})`,
    };
  }
  const result = schema.safeParse(raw);
  if (!result.success) {
    const issue = result.error.issues[0];
    return {
      ok: false,
      reason: `${issue?.path.join(".") || "(root)"}: ${issue?.message ?? "schema mismatch"}`,
    };
  }
  return { ok: true, value: result.data };
}

/** The output contract appended to a system prompt for a JSON reply. */
export function jsonOutputContract(schema: z.ZodType): string {
  return [
    "# Output",
    "",
    "Reply with one JSON object and nothing else: no prose before or after it, and no code fence.",
    "It must validate against the JSON Schema below. Include every property the schema lists, using null where the schema allows it for a property that does not apply.",
    "",
    JSON.stringify(z.toJSONSchema(schema)),
  ].join("\n");
}

export interface ClaudeCliJsonResult<T> {
  /** Null when the reply did not validate (the caller owns any retry). */
  output: T | null;
  reason: string | null;
  call: ClaudeCliResult;
}

/**
 * One CLI call that must answer with JSON matching `schema`. The schema is
 * given in the prompt and the reply validated here (the same approach as the
 * enrichment path). Throws ClaudeCliError when the CLI itself fails.
 */
export async function claudeCliJsonCall<T>(
  request: ClaudeCliRequest & { schema: z.ZodType<T> },
): Promise<ClaudeCliJsonResult<T>> {
  const { schema, ...rest } = request;
  const call = await runClaudeCli({
    ...rest,
    system: `${rest.system}\n\n${jsonOutputContract(schema)}`,
  });
  const parsed = parseCliJsonReply(call.text, schema);
  return parsed.ok
    ? { output: parsed.value, reason: null, call }
    : { output: null, reason: parsed.reason, call };
}

/**
 * Render a short conversation as one prompt: print mode takes a single user
 * message, so earlier turns are given as context ahead of the final message.
 */
export function renderTranscript(
  messages: Array<{ role: "user" | "assistant"; content: string }>,
): string {
  if (messages.length === 0) return "";
  if (messages.length === 1) return messages[0].content;
  const earlier = messages
    .slice(0, -1)
    .map((message) => `[${message.role}]\n${message.content}`)
    .join("\n\n");
  return `Earlier conversation, for context only:\n\n${earlier}\n\nFinal message:\n\n${messages[messages.length - 1].content}`;
}

// ---------------------------------------------------------------------------
// Preflight
// ---------------------------------------------------------------------------

export interface ClaudeCliStatus {
  installed: boolean;
  version: string | null;
  loggedIn: boolean;
  /** e.g. "claude.ai" for a subscription login. */
  authMethod: string | null;
  apiProvider: string | null;
  subscriptionType: string | null;
  /** Why a check failed, when it did. */
  error: string | null;
}

/**
 * Whether the CLI is installed and logged in, as the provider will see it
 * (same binary, same stripped environment). Reports no account identifiers.
 */
export async function checkClaudeCli(
  options: { timeoutMs?: number } = {},
): Promise<ClaudeCliStatus> {
  const status: ClaudeCliStatus = {
    installed: false,
    version: null,
    loggedIn: false,
    authMethod: null,
    apiProvider: null,
    subscriptionType: null,
    error: null,
  };
  const timeoutMs = options.timeoutMs ?? 15_000;
  const bin = claudeCliBin();
  const env = buildClaudeCliEnv();
  const cwd = tmpdir();

  const version = await runProcess(bin, ["--version"], { cwd, env, input: "", timeoutMs });
  if (version.spawnError) {
    status.error =
      version.spawnError.code === "ENOENT"
        ? new ClaudeCliError("not_installed").message
        : `could not run ${bin}: ${version.spawnError.message}`;
    return status;
  }
  if (version.timedOut || version.exitCode !== 0) {
    status.error = `${bin} --version failed: ${firstLine(version.stderr) || `exit ${version.exitCode}`}`;
    return status;
  }
  status.installed = true;
  status.version = firstLine(version.stdout) || null;

  const auth = await runProcess(bin, ["auth", "status", "--json"], {
    cwd,
    env,
    input: "",
    timeoutMs,
  });
  try {
    const parsed = z
      .object({
        loggedIn: z.boolean(),
        authMethod: z.string().nullable().optional(),
        apiProvider: z.string().nullable().optional(),
        subscriptionType: z.string().nullable().optional(),
      })
      .passthrough()
      .parse(JSON.parse(auth.stdout.trim()));
    status.loggedIn = parsed.loggedIn;
    status.authMethod = parsed.authMethod ?? null;
    status.apiProvider = parsed.apiProvider ?? null;
    status.subscriptionType = parsed.subscriptionType ?? null;
    if (!parsed.loggedIn) status.error = new ClaudeCliError("not_logged_in").message;
  } catch {
    status.error = `${bin} auth status --json returned no readable status: ${firstLine(auth.stderr) || firstLine(auth.stdout) || `exit ${auth.exitCode}`}`;
  }
  return status;
}
