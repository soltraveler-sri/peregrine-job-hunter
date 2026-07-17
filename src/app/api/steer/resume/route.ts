import { NextResponse } from "next/server";
import { isAuthed } from "@/lib/dashboard-auth";
import { DbActionLedger } from "@/steerable/ledger";
import { createServerRegistry } from "@/steerable/registry.server";
import {
  encodeNdjson,
  NDJSON_HEADERS,
  resumeCrossSurfaceInvocation,
  resumeHeldInvocation,
  type SteeringStreamEvent,
} from "@/steerable/runtime";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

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
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "body must be an object" }, { status: 400 });
  }
  const {
    invocationId,
    decision,
    grant,
    surfaceRegistered,
    surfaceTimeout,
    surfaceCanceled,
    retry,
  } = body as Record<string, unknown>;
  if (typeof invocationId !== "string" || !invocationId) {
    return NextResponse.json({ error: "invocationId is required" }, { status: 400 });
  }
  const approvalMode = decision === "approve" || decision === "decline";
  const registeredMode =
    typeof surfaceRegistered === "string" && retry !== true && surfaceCanceled !== true;
  const timeoutMode = surfaceTimeout === true;
  const canceledMode = surfaceCanceled === true;
  const retryMode = retry === true;
  const modes = [approvalMode, registeredMode, timeoutMode, canceledMode, retryMode].filter(
    Boolean,
  );
  if (modes.length !== 1) {
    return NextResponse.json(
      {
        error:
          "provide exactly one resume mode: decision, surfaceRegistered, surfaceTimeout, surfaceCanceled, or retry",
      },
      { status: 400 },
    );
  }
  if (decision !== undefined && !approvalMode) {
    return NextResponse.json({ error: "decision must be approve or decline" }, { status: 400 });
  }
  if (surfaceRegistered !== undefined && typeof surfaceRegistered !== "string") {
    return NextResponse.json(
      { error: "surfaceRegistered must be a surface ID" },
      { status: 400 },
    );
  }
  if (grant !== undefined && typeof grant !== "boolean") {
    return NextResponse.json({ error: "grant must be a boolean" }, { status: 400 });
  }
  if (grant !== undefined && !approvalMode) {
    return NextResponse.json(
      { error: "grant is only valid with an approval decision" },
      { status: 400 },
    );
  }

  const ledger = await DbActionLedger.load({ recordId: invocationId });
  const record = ledger.getRecord(invocationId);
  if (!record) {
    return NextResponse.json(
      { error: `Unknown held invocation "${invocationId}".` },
      { status: 404 },
    );
  }
  const registry = createServerRegistry();
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const emit = (event: SteeringStreamEvent) => {
        if (event.type === "error") {
          console.error("steering error", {
            message: event.message,
            invocationId: event.invocationId ?? invocationId,
          });
        }
        if (!closed) controller.enqueue(encoder.encode(encodeNdjson(event)));
      };
      try {
        if (approvalMode) {
          await resumeHeldInvocation({
            invocationId,
            decision,
            grant: grant === true,
            ledger,
            registry,
            emit,
          });
        } else {
          await resumeCrossSurfaceInvocation({
            invocationId,
            mode: retryMode
              ? "retry"
              : timeoutMode
                ? "timeout"
                : canceledMode
                  ? "canceled"
                  : "registered",
            ...(typeof surfaceRegistered === "string" ? { surfaceRegistered } : {}),
            ledger,
            registry,
            emit,
          });
        }
      } catch (error) {
        const message = errorMessage(error);
        console.error("Steering resume failed", error);
        // A failed revalidation is terminal for this approval attempt and must
        // never leave a stale-success appearance in the activity trail.
        if (approvalMode) {
          for (const step of record.steps.filter(
            (candidate) => candidate.status === "held" || candidate.status === "proposed",
          )) {
            ledger.updateStep(invocationId, step.stepId, {
              status: "failed",
              undo: { noUndoReason: "resume_revalidation_failed" },
              executionResult: {
                ok: false,
                errorCode: "resume_revalidation_failed",
                errorSummary: message,
              },
            });
            emit({
              type: "step",
              invocationId,
              stepId: step.stepId,
              actionId: step.actionId,
              title: registry.getAction(step.actionId)?.title ?? step.actionId,
              status: "failed",
              error: message,
            });
          }
        }
        emit({
          type: "error",
          invocationId,
          message: `${approvalMode ? "Held work" : "Continuation"} was not executed: ${message}`,
        });
      } finally {
        try {
          await ledger.flush();
        } catch (error) {
          console.error("Steering resume ledger flush failed", error);
          emit({
            type: "error",
            invocationId,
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
