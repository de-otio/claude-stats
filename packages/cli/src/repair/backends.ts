/**
 * `repair backends` — rebuild `backend_marks` from the marks file and restamp
 * `messages.backend` for every session that has marks or stamps.
 *
 * Collect only stamps sessions it touches; this is the full recompute: after
 * an upgrade (history collected before V29), after the tolerance or the rule
 * changes, or to repair a store whose marks drifted from the file. Sessions
 * with stamps but no marks are cleared back to NULL.
 *
 * Touches only `messages.backend` and the two `backend_marks*` tables, in one
 * transaction each; no transcript is re-parsed, so no lock or backup is
 * needed. A missing marks file keeps the stored marks (the file may have been
 * moved aside) and restamps from them.
 *
 * `--dry-run` reads the file into memory, writes nothing, and reports the same
 * counts a real run would produce. Counts only — never ids or labels.
 */
import fs from "node:fs";
import { paths } from "@claude-stats/core/paths";
import { parseBackendMarks, type BackendMark } from "@claude-stats/core/parser/backendMarks";
import { ingestBackendMarks, stampBackends, MAX_MARKS_READ_BYTES } from "../backend/index.js";
import type { Store } from "../store/index.js";

export interface RepairBackendsSummary {
  dryRun: boolean;
  /** The marks file exists. */
  filePresent: boolean;
  /** Marks read from the file (0 when absent). */
  marksRead: number;
  /** Lines in the file that failed validation. */
  marksRejected: number;
  /** Top-level sessions restamped. */
  sessions: number;
  /** Message rows whose backend changed (or would change). */
  messagesChanged: number;
  markedTurns: number;
  defaultTurns: number;
  unmarkedTurns: number;
  /** Turns before a session's first mark: history from before the hooks. */
  preMarkTurns: number;
}

function readMarksFile(filePath: string): { present: boolean; marks: BackendMark[]; rejected: number } {
  let text: string;
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const size = Math.min(fs.fstatSync(fd).size, MAX_MARKS_READ_BYTES);
      const buf = Buffer.alloc(size);
      const n = fs.readSync(fd, buf, 0, size, 0);
      const end = buf.subarray(0, n).lastIndexOf(0x0a) + 1;
      text = buf.subarray(0, end).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { present: false, marks: [], rejected: 0 };
  }
  const parsed = parseBackendMarks(text);
  return { present: true, marks: parsed.marks, rejected: parsed.rejected };
}

export function repairBackends(
  store: Store,
  opts: { dryRun?: boolean; filePath?: string; now?: () => number } = {},
): RepairBackendsSummary {
  const filePath = opts.filePath ?? paths.backendMarksFile;
  const dryRun = opts.dryRun === true;

  let filePresent: boolean;
  let marksRead: number;
  let marksRejected: number;
  let marksFor: ((root: string) => BackendMark[]) | undefined;
  let withMarks: string[];

  if (dryRun) {
    const file = readMarksFile(filePath);
    filePresent = file.present;
    marksRead = file.marks.length;
    marksRejected = file.rejected;
    if (file.present) {
      const bySession = new Map<string, BackendMark[]>();
      for (const m of file.marks) {
        const list = bySession.get(m.sessionId);
        if (list) list.push(m);
        else bySession.set(m.sessionId, [m]);
      }
      marksFor = (root) => bySession.get(root) ?? [];
      withMarks = [...bySession.keys()];
    } else {
      withMarks = store.sessionIdsWithBackendMarks();
    }
  } else {
    const ingest = ingestBackendMarks(store, { filePath, fromStart: true, ...(opts.now ? { now: opts.now } : {}) });
    filePresent = ingest.present;
    marksRead = ingest.read;
    marksRejected = ingest.rejected;
    withMarks = store.sessionIdsWithBackendMarks();
  }

  const ids = new Set<string>([...withMarks, ...store.sessionIdsWithBackendStamps()]);
  const stamp = stampBackends(store, ids, { dryRun, ...(marksFor ? { marksFor } : {}) });
  return {
    dryRun,
    filePresent,
    marksRead,
    marksRejected,
    sessions: stamp.sessions,
    messagesChanged: stamp.messagesChanged,
    markedTurns: stamp.markedSegments,
    defaultTurns: stamp.defaultSegments,
    unmarkedTurns: stamp.unmarkedSegments,
    preMarkTurns: stamp.preMarkSegments,
  };
}
