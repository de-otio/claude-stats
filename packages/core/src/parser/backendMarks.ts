/**
 * Reader for the backend-marks file: one JSON line per submitted prompt,
 * written by a `UserPromptSubmit` hook the user installs per backend.
 *
 *   {"session_id":"<uuid>","cwd":"<path>","timestamp":"2026-12-03T12:19:46Z","backend":"<label>"}
 *
 * The hook in the user's global settings writes label `default`; a wrapper that
 * points Claude Code at another backend (a metered gateway, say) loads an extra
 * settings file whose hook writes that backend's label. Both fire under the
 * wrapper, so one prompt can carry two marks; `assignBackends` resolves that.
 *
 * The file is written outside claude-stats and is UNTRUSTED input. Every field
 * is validated where it enters; a line that fails any check is counted in
 * `rejected` and otherwise ignored. `cwd` is never read: nothing needs it, and
 * a path is personal data.
 *
 * Pure: takes text, returns records. Reading the file and keeping a byte-offset
 * checkpoint is the caller's job; `consumedChars` tells it how far the complete
 * lines reach, so a line still being written is left for the next read.
 */
import { validOpaqueId } from "../identifiers.js";

/** The label the global (seat / login) hook writes. */
export const DEFAULT_BACKEND_LABEL = "default";

/**
 * A backend label: lowercase alphanumerics and `-`, starting alphanumeric, at
 * most 32 characters. The label is a user-chosen name, so the class is kept
 * narrow enough that it can never carry a path, markup or a CSV formula.
 */
export const BACKEND_LABEL_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** Longer lines are rejected unparsed. A real mark is ~150 bytes. */
export const MAX_MARK_LINE_CHARS = 4096;

/**
 * Strict ISO-8601 UTC/offset timestamp. `Date.parse` alone accepts far looser
 * shapes (`"2026"`, `"Dec 3"`), which would silently mis-place a mark.
 */
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

export interface BackendMark {
  /** The Claude Code session the prompt belongs to. */
  sessionId: string;
  /** When the hook ran, epoch-ms. The writer floors to whole seconds. */
  timestamp: number;
  /** Validated backend label; `default` for the login backend. */
  label: string;
}

export interface BackendMarksParse {
  marks: BackendMark[];
  /** Complete, non-blank lines that failed validation. */
  rejected: number;
  /**
   * Length of the prefix of `text` made of complete lines (through the last
   * `\n`). A trailing segment without a newline may be a line still being
   * written: it is neither parsed nor counted, and is read again next time.
   */
  consumedChars: number;
}

/** A backend label, or null. */
export function validBackendLabel(value: unknown): string | null {
  return typeof value === "string" && BACKEND_LABEL_RE.test(value) ? value : null;
}

/** Parse one line (without its newline), or null when it is not a valid mark. */
export function parseBackendMarkLine(line: string): BackendMark | null {
  if (line.length > MAX_MARK_LINE_CHARS) return null;
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return null;
  }
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return null;
  const rec = entry as Record<string, unknown>;

  const sessionId = validOpaqueId(rec["session_id"]);
  const label = validBackendLabel(rec["backend"]);
  const ts = rec["timestamp"];
  if (sessionId === null || label === null || typeof ts !== "string" || !ISO_TIMESTAMP_RE.test(ts)) {
    return null;
  }
  const timestamp = Date.parse(ts);
  if (!Number.isFinite(timestamp)) return null;
  return { sessionId, timestamp, label };
}

/** Parse every complete line of `text`. */
export function parseBackendMarks(text: string): BackendMarksParse {
  const end = text.lastIndexOf("\n") + 1; // 0 when there is no complete line
  const marks: BackendMark[] = [];
  let rejected = 0;
  if (end > 0) {
    for (const raw of text.slice(0, end - 1).split("\n")) {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (line.trim() === "") continue;
      const mark = parseBackendMarkLine(line);
      if (mark === null) rejected++;
      else marks.push(mark);
    }
  }
  return { marks, rejected, consumedChars: end };
}
