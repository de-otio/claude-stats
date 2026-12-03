/**
 * Backend stamping (gateway support, P2): read the backend-marks file
 * incrementally into `backend_marks`, and stamp `messages.backend` for whole
 * sessions with core `assignBackends`.
 *
 * Imperative shell around pure core: file I/O and the store live here; the
 * parsing (`parser/backendMarks`) and the matching (`backend`) are pure.
 *
 * The marks file is written by the user's hooks, outside claude-stats, and is
 * untrusted: the core parser validates every field and drops `cwd`. Nothing
 * here writes to it.
 */
import fs from "node:fs";
import crypto from "node:crypto";
import { paths } from "@claude-stats/core/paths";
import { parseBackendMarks, type BackendMark } from "@claude-stats/core/parser/backendMarks";
import { assignBackends } from "@claude-stats/core/backend";
import type { Store } from "../store/index.js";

/** At most this many bytes are read per call; the rest waits for the next one. */
export const MAX_MARKS_READ_BYTES = 16 * 1024 * 1024;
/** Bytes of the consumed head that are hashed to notice a replaced file. */
const HEAD_HASH_BYTES = 1024;

export interface IngestMarksResult {
  /** The file exists and was examined. */
  present: boolean;
  /** The stored marks were dropped and the file re-read from byte 0 (truncated or replaced). */
  reset: boolean;
  /** Marks added this call. */
  read: number;
  /** Complete lines that failed validation this call. */
  rejected: number;
  /** Sessions that gained marks this call. */
  sessionIds: Set<string>;
}

function hashHead(fd: number, len: number): string {
  const buf = Buffer.alloc(len);
  const n = len > 0 ? fs.readSync(fd, buf, 0, len, 0) : 0;
  return crypto.createHash("sha256").update(buf.subarray(0, n)).digest("hex");
}

/**
 * Read the marks file from the stored offset and add its complete lines to
 * `backend_marks`. A file that shrank below the offset, or whose consumed
 * head changed, is treated as replaced: stored marks are cleared and the file
 * is read from byte 0. A missing file changes nothing (stamps and marks stay).
 *
 * `opts.fromStart` forces the replace path (used by `repair backends`).
 * Runs in one transaction: marks and offset move together or not at all.
 */
export function ingestBackendMarks(
  store: Store,
  opts: { filePath?: string; fromStart?: boolean; now?: () => number } = {},
): IngestMarksResult {
  const filePath = opts.filePath ?? paths.backendMarksFile;
  const now = opts.now ?? Date.now;
  const result: IngestMarksResult = { present: false, reset: false, read: 0, rejected: 0, sessionIds: new Set() };

  let fd: number;
  try {
    fd = fs.openSync(filePath, "r");
  } catch {
    return result; // absent or unreadable: nothing to learn, nothing to undo
  }
  try {
    result.present = true;
    const size = fs.fstatSync(fd).size;
    const prev = store.getBackendMarksState(filePath);
    let offset = prev?.offset ?? 0;
    const replaced =
      opts.fromStart === true ||
      prev === null ||
      size < offset ||
      (prev.headLen > 0 && hashHead(fd, prev.headLen) !== prev.headHash);
    if (replaced) offset = 0;

    const toRead = Math.min(size - offset, MAX_MARKS_READ_BYTES);
    const buf = Buffer.alloc(Math.max(0, toRead));
    const n = toRead > 0 ? fs.readSync(fd, buf, 0, toRead, offset) : 0;
    // Cut at the last newline in BYTES, so a multi-byte character split by
    // the read cap is never decoded: what is parsed is whole lines only.
    const lastNl = buf.subarray(0, n).lastIndexOf(0x0a);
    const consumedBytes = lastNl + 1; // 0 when no complete line
    const parsed = parseBackendMarks(buf.subarray(0, consumedBytes).toString("utf8"));
    const newOffset = offset + consumedBytes;
    const headLen = Math.min(newOffset, HEAD_HASH_BYTES);
    const headHash = hashHead(fd, headLen);

    store.transaction(() => {
      if (replaced && prev !== null) {
        store.clearBackendMarks();
        result.reset = true;
      }
      store.addBackendMarks(parsed.marks);
      store.setBackendMarksState(filePath, { offset: newOffset, headHash, headLen }, now());
    });
    result.read = parsed.marks.length;
    result.rejected = parsed.rejected;
    for (const m of parsed.marks) result.sessionIds.add(m.sessionId);
  } finally {
    fs.closeSync(fd);
  }
  return result;
}

export interface StampResult {
  /** Top-level sessions processed. */
  sessions: number;
  /** Message rows whose `backend` changed. */
  messagesChanged: number;
  markedSegments: number;
  defaultSegments: number;
  unmarkedSegments: number;
  /** Turns before a session's first mark (pre-hook history); not in `unmarkedSegments`. */
  preMarkSegments: number;
}

/**
 * Recompute `messages.backend` for the given sessions (any id; each is
 * resolved to its top-level session, which brings its subagent rows along).
 * Value per row: the non-default label, `'default'` for a turn matched to a
 * `default` mark, NULL when the turn has no mark.
 *
 * `marksFor` defaults to the stored marks; `dryRun` computes the same counts
 * and writes nothing. `messagesChanged` counts rows whose value differs from
 * the stored one, so a dry run reports exactly what a real run would change.
 */
export function stampBackends(
  store: Store,
  sessionIds: Iterable<string>,
  opts: { dryRun?: boolean; marksFor?: (rootSessionId: string) => BackendMark[] } = {},
): StampResult {
  const marksFor = opts.marksFor ?? ((id: string) => store.getBackendMarks(id));
  const result: StampResult = { sessions: 0, messagesChanged: 0, markedSegments: 0, defaultSegments: 0, unmarkedSegments: 0, preMarkSegments: 0 };
  const roots = new Set<string>();
  for (const id of sessionIds) roots.add(store.rootSessionId(id));

  const run = (): void => {
    for (const root of roots) {
      const rows = store.getBackendStampRows(root);
      if (rows.length === 0) continue;
      const a = assignBackends(rows, marksFor(root));
      const changed: Array<{ uuid: string; backend: string | null }> = [];
      for (const r of rows) {
        const backend = a.labels.get(r.uuid) ?? (a.rowBasis.get(r.uuid) === "default" ? "default" : null);
        if (backend !== r.backend) changed.push({ uuid: r.uuid, backend });
      }
      result.sessions++;
      result.messagesChanged += changed.length;
      result.markedSegments += a.markedSegments;
      result.defaultSegments += a.defaultSegments;
      result.unmarkedSegments += a.unmarkedSegments;
      result.preMarkSegments += a.preMarkSegments;
      if (!opts.dryRun) store.applyBackendStamps(changed);
    }
  };
  if (opts.dryRun) run();
  else store.transaction(run);
  return result;
}
