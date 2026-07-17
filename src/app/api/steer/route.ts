import { NextResponse } from "next/server";
import { isAuthed } from "@/lib/dashboard-auth";
import { factsMeta } from "@/steerable/capabilities/meta";
import { DbActionLedger } from "@/steerable/ledger";
import {
  createServerRegistry,
  type FactsSnapshotByCapability,
} from "@/steerable/registry.server";
import { routeSteeringIntent, SteeringCapExhaustedError } from "@/steerable/router";
import {
  encodeNdjson,
  executeRoutedIntent,
  NDJSON_HEADERS,
  runWorkflowLoop,
  type SteeringStreamEvent,
} from "@/steerable/runtime";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

interface SteerRequest {
  message: string;
  history: Array<{ role: "user" | "assistant"; content: string }>;
  surfaceId: string;
  facts: Record<string, unknown>;
}

export async function POST(request: Request) {
  if (!(await isAuthed())) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }
  const parsed = parseSteerRequest(body);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });

  const factsSnapshot = normalizeFacts(parsed.value.surfaceId, parsed.value.facts);
  let registry;
  try {
    registry = createServerRegistry(factsSnapshot);
    registry.registerSurface(parsed.value.surfaceId);
    // Force strict snapshot validation at the request boundary. The registry's
    // publisher is otherwise lazy and a malformed client snapshot must never
    // enter prompts or execution context.
    for (const facts of registry.getLiveFacts(parsed.value.surfaceId)) await facts.publish();
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 400 });
  }
  const ledger = await DbActionLedger.load();
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const emit = (event: SteeringStreamEvent) => {
        if (event.type === "error") {
          console.error("steering error", {
            message: event.message,
            invocationId: event.invocationId,
          });
        }
        if (!closed) controller.enqueue(encoder.encode(encodeNdjson(event)));
      };
      try {
        const route = await routeSteeringIntent(parsed.value.message, {
          registry,
          surfaceId: parsed.value.surfaceId,
          facts: parsed.value.facts,
          history: parsed.value.history,
        });
        emit({ type: "route", routeClass: route.routeClass, source: route.source });
        if (route.routeClass === "workflow_loop") {
          await runWorkflowLoop({
            ...parsed.value,
            registry,
            ledger,
            emit,
          });
        } else {
          await executeRoutedIntent({
            route,
            message: parsed.value.message,
            surfaceId: parsed.value.surfaceId,
            registry,
            ledger,
            emit,
          });
        }
      } catch (error) {
        const cap = error instanceof SteeringCapExhaustedError;
        emit({
          type: "error",
          recoverable: cap,
          message: cap ? error.message : `Steering stopped safely: ${errorMessage(error)}`,
        });
      } finally {
        try {
          await ledger.flush();
        } catch (error) {
          console.error("Steering ledger flush failed", error);
          emit({
            type: "error",
            message: `Action history could not be persisted: ${errorMessage(error)}`,
          });
        }
        closed = true;
        controller.close();
      }
    },
  });
  return new Response(stream, { headers: NDJSON_HEADERS });
}

function normalizeFacts(
  surfaceId: string,
  facts: Record<string, unknown>,
): FactsSnapshotByCapability {
  const declaration = factsMeta.find((candidate) => candidate.surface === surfaceId);
  if (!declaration) throw new Error(`Unknown steering surface "${surfaceId}".`);
  const keyed = facts[declaration.id];
  return {
    [declaration.id]:
      keyed && typeof keyed === "object" && !Array.isArray(keyed)
        ? (keyed as Record<string, unknown>)
        : facts,
  };
}

function parseSteerRequest(
  body: unknown,
): { ok: true; value: SteerRequest } | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "body must be an object" };
  }
  const input = body as Record<string, unknown>;
  if (
    typeof input.message !== "string" ||
    !input.message.trim() ||
    input.message.length > 50_000
  ) {
    return {
      ok: false,
      error: "message must be a non-empty string of at most 50000 characters",
    };
  }
  if (typeof input.surfaceId !== "string" || !input.surfaceId) {
    return { ok: false, error: "surfaceId is required" };
  }
  if (!input.facts || typeof input.facts !== "object" || Array.isArray(input.facts)) {
    return { ok: false, error: "facts must be an object" };
  }
  if (!Array.isArray(input.history)) return { ok: false, error: "history must be an array" };
  const history = input.history
    .filter((entry): entry is SteerRequest["history"][number] =>
      Boolean(
        entry &&
        typeof entry === "object" &&
        !Array.isArray(entry) &&
        ["user", "assistant"].includes(String((entry as Record<string, unknown>).role)) &&
        typeof (entry as Record<string, unknown>).content === "string",
      ),
    )
    .slice(-30);
  if (history.length !== input.history.length) {
    return {
      ok: false,
      error: "history entries must contain a user or assistant role and string content",
    };
  }
  return {
    ok: true,
    value: {
      message: input.message.trim(),
      surfaceId: input.surfaceId,
      facts: input.facts as Record<string, unknown>,
      history,
    },
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
