import { AutoGrowTextarea, Button, Panel, Pill, cx } from "@/components/ui";
import { timeAgo } from "@/lib/format";
import type { LibraryDocument } from "@/core/letter-workspace";
import { deleteDocumentAction, saveInstructions, uploadDocument } from "./actions";

/**
 * Context library (V5 §2.B) — one collapsed `details` row that never eats
 * vertical space until expanded (Manage ▸). Documents parsed to text on upload;
 * custom instructions apply to every conversation. Uses the shared
 * details/summary + AutoGrowTextarea + save-action register.
 */

const KIND_LABEL: Record<LibraryDocument["kind"], string> = {
  resume: "RESUME",
  cover_letter_example: "EXAMPLE",
  portfolio: "PORTFOLIO",
  style_guide: "STYLE GUIDE",
  other: "OTHER",
};

const INPUT =
  "rounded-[4px] border border-hairline-2 bg-black/40 px-2.5 py-1.5 font-mono text-xs text-body outline-none placeholder:text-faint focus:border-[rgba(231,226,216,0.32)]";

function tok(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k tok` : `${n} tok`;
}

export function ContextLibrary({
  documents,
  virtualResume,
  instructions,
  defaultOpen = false,
}: {
  documents: LibraryDocument[];
  virtualResume: { filename: string; sizeBytes: number; updatedAt: Date } | null;
  instructions: string;
  defaultOpen?: boolean;
}) {
  const totalDocs = documents.length + (virtualResume ? 1 : 0);
  const instructionsSet = instructions.trim().length > 0;
  const summary = [
    `${totalDocs} DOCUMENT${totalDocs === 1 ? "" : "S"}`,
    instructionsSet ? "INSTRUCTIONS SET" : "NO INSTRUCTIONS",
  ].join(" · ");

  return (
    <Panel flush>
      <details open={defaultOpen} className="group">
        <summary className="flex cursor-pointer list-none select-none items-center justify-between gap-3 px-5 py-3 font-mono text-[10px] uppercase tracking-[0.16em] text-mid hover:text-body">
          <span className="flex items-center gap-2">
            <span className="text-faint transition-transform group-open:rotate-90">▸</span>
            Context library
          </span>
          <span className="flex items-center gap-3">
            <span className="text-faint">{summary}</span>
            <span className="text-faint">Manage ▸</span>
          </span>
        </summary>

        <div
          className="border-t px-5 py-5"
          style={{ borderColor: "var(--pg-rule-faint)" }}
        >
          {/* Documents */}
          <div className="flex items-center justify-between">
            <span className="tlm">Documents</span>
            <span className="font-mono text-[9px] text-faint">
              pdf · docx · md · txt · parsed to text on upload (max ~4 MB)
            </span>
          </div>
          <div className="mt-3 flex flex-col">
            {virtualResume && (
              <div
                className="flex items-center gap-3 border-b py-2.5"
                style={{ borderColor: "var(--pg-rule-faint)" }}
              >
                <span className="size-1.5 shrink-0 rounded-full bg-mid" />
                <span className="min-w-0 flex-1 truncate font-mono text-xs text-body">
                  {virtualResume.filename}
                </span>
                <Pill tone="neutral">RESUME</Pill>
                <span className="hidden font-mono text-[10px] text-faint sm:inline">
                  {(virtualResume.sizeBytes / 1024).toFixed(0)} KB · resume on file
                </span>
                <span className="w-6 text-right font-mono text-[9px] text-faint" title="Read-only">
                  ◇
                </span>
              </div>
            )}
            {documents.map((doc) => (
              <div
                key={doc.id}
                className="flex items-center gap-3 border-b py-2.5 last:border-b-0"
                style={{ borderColor: "var(--pg-rule-faint)" }}
              >
                <span className="size-1.5 shrink-0 rounded-full bg-mid" />
                <span className="min-w-0 flex-1 truncate font-mono text-xs text-body">
                  {doc.name}
                </span>
                <Pill tone="neutral">{KIND_LABEL[doc.kind]}</Pill>
                <span className="hidden font-mono text-[10px] text-faint sm:inline">
                  {doc.sizeBytes < 1024 ? `${doc.sizeBytes} B` : `${(doc.sizeBytes / 1024).toFixed(0)} KB`} · {tok(doc.tokenEstimate)} · updated{" "}
                  {timeAgo(doc.updatedAt)} ago
                </span>
                <form action={deleteDocumentAction}>
                  <input type="hidden" name="id" value={doc.id} />
                  <button
                    type="submit"
                    title="Remove document"
                    className="w-6 cursor-pointer text-right font-mono text-[11px] text-faint transition-colors hover:text-bone"
                  >
                    ×
                  </button>
                </form>
              </div>
            ))}
            {totalDocs === 0 && (
              <p className="py-2 text-xs text-mid">
                No documents yet — add a resume and a good cover-letter example to begin.
              </p>
            )}
          </div>

          {/* Add document */}
          <form
            action={uploadDocument}
            className="mt-4 flex flex-wrap items-center gap-2.5"
          >
            <select name="kind" defaultValue="cover_letter_example" className={cx(INPUT, "uppercase")}>
              <option value="resume">RESUME</option>
              <option value="cover_letter_example">EXAMPLE</option>
              <option value="portfolio">PORTFOLIO</option>
              <option value="style_guide">STYLE GUIDE</option>
              <option value="other">OTHER</option>
            </select>
            <input
              type="file"
              name="file"
              accept=".pdf,.docx,.md,.markdown,.txt,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/markdown,text/plain"
              className="font-mono text-[10.5px] text-mid file:mr-2 file:rounded-[3px] file:border file:border-hairline-2 file:bg-transparent file:px-2 file:py-1 file:font-mono file:text-[10.5px] file:text-mid"
            />
            <Button type="submit" variant="ghost">
              + Add document
            </Button>
          </form>

          <hr className="horizon my-5" />

          {/* Custom instructions */}
          <div className="flex items-center justify-between">
            <span className="tlm">Custom instructions</span>
            <span className="font-mono text-[9px] text-faint">
              do&apos;s &amp; don&apos;ts · applies to every conversation · no deploy
            </span>
          </div>
          <form action={saveInstructions} className="mt-3 flex flex-col gap-3">
            <AutoGrowTextarea
              name="markdown"
              rows={Math.max(4, instructions.split("\n").length + 1)}
              defaultValue={instructions}
              placeholder={
                "e.g.\n- Open with a specific hook tied to the company's product, never \"I am writing to apply for…\".\n- One concrete metric per paragraph. No adjectives without evidence.\n- Never invent employers or numbers not in my resume.\n- Close with a forward-looking ask, ≤ 250 words total."
              }
              className="w-full min-h-[6rem] rounded-[4px] border border-hairline-2 bg-black/50 p-4 font-mono text-[0.75rem] leading-relaxed text-body outline-none placeholder:text-faint focus:border-[rgba(231,226,216,0.32)]"
            />
            <Button type="submit" variant="ghost" className="self-start">
              Save instructions
            </Button>
          </form>
        </div>
      </details>
    </Panel>
  );
}
