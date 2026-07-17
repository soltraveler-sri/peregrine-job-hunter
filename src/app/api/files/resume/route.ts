import { eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { operatorFiles } from "@/db/schema";
import { isAuthed } from "@/lib/dashboard-auth";

/** Operator resume download — dashboard-session gated, never public. */
export const dynamic = "force-dynamic";

export async function GET() {
  if (!(await isAuthed())) {
    return new Response("unauthorized", { status: 401 });
  }
  const db = getDb();
  const [file] = await db
    .select()
    .from(operatorFiles)
    .where(eq(operatorFiles.kind, "resume"))
    .limit(1);
  if (!file) return new Response("no resume uploaded", { status: 404 });

  return new Response(Buffer.from(file.dataBase64, "base64"), {
    headers: {
      "Content-Type": file.mimeType,
      "Content-Disposition": `attachment; filename="${file.filename.replace(/[^\w.\- ]/g, "_")}"`,
      "Cache-Control": "no-store",
    },
  });
}
