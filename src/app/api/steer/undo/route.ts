import { NextResponse } from "next/server";
import { isAuthed } from "@/lib/dashboard-auth";
import { UndoInvocationError, undoInvocation } from "@/steerable/ledger/undo-service";

export const dynamic = "force-dynamic";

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
  const { invocationId, stepId } = body as Record<string, unknown>;
  if (typeof invocationId !== "string" || invocationId.length === 0) {
    return NextResponse.json({ error: "invocationId is required" }, { status: 400 });
  }
  if (stepId !== undefined && (typeof stepId !== "string" || stepId.length === 0)) {
    return NextResponse.json({ error: "stepId must be a non-empty string" }, { status: 400 });
  }

  try {
    return NextResponse.json(
      await undoInvocation({ invocationId, stepId: stepId as string | undefined }),
    );
  } catch (error) {
    if (error instanceof UndoInvocationError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: 404 });
    }
    console.error("Steering undo failed", error);
    return NextResponse.json({ error: "undo failed" }, { status: 500 });
  }
}
