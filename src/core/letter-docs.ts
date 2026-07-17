/**
 * Letter Workspace document parsing (V5 §4.1). Uploaded materials are parsed to
 * plain text on upload and stored as text — the model only ever needs the text,
 * never the bytes. Library choices are serverless-safe by design:
 *   - PDF  → `unpdf` (pure pdf.js build, no filesystem, no native binaries;
 *            unlike pdf-parse which reads a bundled test file at import and
 *            breaks on Vercel).
 *   - DOCX → `mammoth` (pure JS, no native deps).
 *   - md / txt → utf-8 decode (no library).
 */

/** Vercel caps server-action / route bodies at ~4.5 MB; enforce ~4 MB (§4.1). */
export const UPLOAD_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Original bytes are a re-download convenience only; retain them base64 only
 * under this threshold so Postgres/TOAST growth stays bounded (§3.1). Above it,
 * keep just the extracted text.
 */
export const ORIGINAL_RETAIN_MAX_BYTES = 1.5 * 1024 * 1024;

export type ParsedDocType = "pdf" | "docx" | "md" | "txt";

export interface UploadInput {
  name: string;
  mimeType: string;
  bytes: Buffer;
}

export interface ParsedUpload {
  text: string;
  tokenEstimate: number;
}

const PDF_MIME = "application/pdf";
const DOCX_MIME =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/** chars/4 — the cheap, stable estimate stored per doc for the budgeting UI (§4.3). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Resolve the parse strategy from the filename extension first (most reliable —
 * browsers send inconsistent mime types for md/txt), then the mime type. Returns
 * null for an unsupported type so the caller can reject with visible copy.
 */
export function classifyUpload(name: string, mimeType: string): ParsedDocType | null {
  const ext = name.toLowerCase().split(".").pop() ?? "";
  if (ext === "pdf" || mimeType === PDF_MIME) return "pdf";
  if (ext === "docx" || mimeType === DOCX_MIME) return "docx";
  if (ext === "md" || ext === "markdown" || mimeType === "text/markdown") return "md";
  if (ext === "txt" || mimeType === "text/plain") return "txt";
  return null;
}

export class UnsupportedDocumentError extends Error {
  constructor(name: string) {
    super(`Unsupported file "${name}" — upload a pdf, docx, md, or txt.`);
    this.name = "UnsupportedDocumentError";
  }
}

async function extractPdfText(bytes: Buffer): Promise<string> {
  const { extractText, getDocumentProxy } = await import("unpdf");
  // A fresh Uint8Array copy — pdf.js may detach/transfer the underlying buffer.
  const pdf = await getDocumentProxy(new Uint8Array(bytes));
  const result = (await extractText(pdf, { mergePages: true })) as {
    text: string | string[];
  };
  return Array.isArray(result.text) ? result.text.join("\n") : result.text;
}

async function extractDocxText(bytes: Buffer): Promise<string> {
  const mammoth = await import("mammoth");
  const { value } = await mammoth.extractRawText({ buffer: bytes });
  return value;
}

/** Normalize whitespace without destroying paragraph structure. */
export function normalizeExtractedText(raw: string): string {
  return raw
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Parse an uploaded document to plain text + a token estimate. Throws
 * `UnsupportedDocumentError` for a type we can't parse — callers surface it.
 */
export async function parseUpload(file: UploadInput): Promise<ParsedUpload> {
  const type = classifyUpload(file.name, file.mimeType);
  if (!type) throw new UnsupportedDocumentError(file.name);

  let raw: string;
  switch (type) {
    case "pdf":
      raw = await extractPdfText(file.bytes);
      break;
    case "docx":
      raw = await extractDocxText(file.bytes);
      break;
    case "md":
    case "txt":
      raw = file.bytes.toString("utf-8");
      break;
  }

  const text = normalizeExtractedText(raw);
  return { text, tokenEstimate: estimateTokens(text) };
}
