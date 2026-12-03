/**
 * Which backend served each message: the login backend (seat) or another one
 * (for example a metered gateway reached through a wrapper with its own
 * `ANTHROPIC_BASE_URL`). Transcripts do not record it, so it is derived from
 * the backend-marks file (`parser/backendMarks.ts`).
 *
 * Pure; no I/O. The caller hands in the messages of the sessions to stamp and
 * the marks of those sessions.
 *
 * ## Rule, per session
 *
 * 1. **Segments** start at each main-transcript turn start (`isTurnStart`, the
 *    first response to a real prompt), and at the session's earliest main
 *    message if that is not a turn start. Subagent rows never start a segment:
 *    a subagent's first response answers its task prompt, not a human one.
 * 2. **Prompt slots.** Each submitted prompt writes one mark per hook that
 *    fired, all in the same (floored) second: `default` from the global hook,
 *    plus the wrapper's label under a gateway wrapper. Marks are grouped by
 *    timestamp into slots; a timestamp holds as many slots as its most frequent
 *    label has lines (two prompts in one second ⇒ two slots). A slot's label is
 *    its non-default label if any (the greatest, if several), else `default`.
 * 3. **Matching.** Segment k's window is `[prevLast − tolerance, start_k]`,
 *    `prevLast` being the latest main-session row before `start_k` (a background
 *    subagent may still write after the next prompt); the first window
 *    is unbounded below. Marks are floored to whole seconds and written before
 *    the request goes out, so a prompt's slot sits at or before its first
 *    response. Slots are matched one-to-one to segments, forwards: a segment
 *    takes the earliest free slot in its window, unless some free slots there
 *    can serve no later segment, in which case it takes the latest of those.
 *    The matching is maximum, so a short turn's slot never also labels the
 *    next turn; a slot goes to the first turn it fits; and of an abandoned
 *    prompt and the real one, the real (later) one wins.
 * 4. **No slot.** A segment whose window holds no unused slot inherits the
 *    previous segment's slot if `start_k − slot.ts ≤ tolerance`: the previous
 *    prompt and this turn's first response are so close that no restart fits
 *    between them, so it is the same process. Otherwise the segment is
 *    `unmarked` (hook missing or failed, or the row predates the marks file):
 *    its rows get no label, and the segment says so in `segments`.
 *
 * Guarantee (property-tested): a segment reported `marked` or `default` has
 * the right backend. Only `unmarked` segments can be wrong, and with every
 * hook firing there are none.
 * 5. Every row in `[start_k, start_{k+1})` (subagent rows included) takes
 *    segment k's label; `default` is reported as "no label".
 *
 * Why turn granularity is enough: the backend is fixed per process, and a
 * switch needs a restart (`--continue`), which always begins with a new
 * prompt, so it can only happen at a turn boundary. Assumption, used by rule 4:
 * a restart takes longer than the tolerance (2 s by default).
 */
import { DEFAULT_BACKEND_LABEL, type BackendMark } from "./parser/backendMarks.js";

/** Default lower tolerance of a prompt window, in ms. */
export const DEFAULT_BACKEND_TOLERANCE_MS = 2000;

export interface BackendMessage {
  uuid: string;
  sessionId: string;
  /** Epoch-ms; a row without one cannot be placed and is left unstamped. */
  timestamp: number | null;
  /** First response to a real (human) prompt. */
  isTurnStart: boolean;
  /** Row comes from a subagent transcript of this session. */
  isSubagent: boolean;
}

export interface BackendAssignment {
  /**
   * Non-default label per message uuid. A message absent from the map ran on
   * the login backend (or could not be placed: see `unplacedMessages`).
   */
  labels: Map<string, string>;
  /** How each placed message's segment was decided (every placed row of a session with a main row). */
  rowBasis: Map<string, SegmentBasis>;
  /** Segments labelled with a non-default backend. */
  markedSegments: number;
  /** Segments positively on the login backend (a `default` slot). */
  defaultSegments: number;
  /**
   * Segments with no slot although the session had marks by then: the hook
   * did not run for that prompt. Excludes `preMarkSegments`.
   */
  unmarkedSegments: number;
  /**
   * Segments with no slot that start before the session's first mark:
   * history from before the hooks were installed, not a hook failure. Their
   * basis is `unmarked` like any other segment without a slot.
   */
  preMarkSegments: number;
  /** Messages with no timestamp. */
  unplacedMessages: number;
  /** Every segment in session/start order, for diagnostics and the store. */
  segments: BackendSegment[];
}

export type SegmentBasis = "marked" | "default" | "unmarked";

export interface BackendSegment {
  sessionId: string;
  /** Timestamp of the segment's first row (its first response). */
  start: number;
  /** Non-default label, or null (login backend, or unknown when `unmarked`). */
  label: string | null;
  basis: SegmentBasis;
}

export interface AssignBackendsOptions {
  toleranceMs?: number;
}

interface Slot {
  ts: number;
  label: string;
}

function byTsThenUuid(a: BackendMessage, b: BackendMessage): number {
  return (a.timestamp! - b.timestamp!) || (a.uuid < b.uuid ? -1 : a.uuid > b.uuid ? 1 : 0);
}

/** Rule 2: one session's marks → prompt slots, ascending by time. */
export function promptSlots(marks: readonly BackendMark[]): Slot[] {
  const byTs = new Map<number, Map<string, number>>();
  for (const m of marks) {
    const counts = byTs.get(m.timestamp) ?? new Map<string, number>();
    counts.set(m.label, (counts.get(m.label) ?? 0) + 1);
    byTs.set(m.timestamp, counts);
  }
  const slots: Slot[] = [];
  for (const ts of [...byTs.keys()].sort((a, b) => a - b)) {
    const counts = byTs.get(ts)!;
    let n = 0;
    let label = DEFAULT_BACKEND_LABEL;
    for (const [l, c] of counts) {
      n = Math.max(n, c);
      if (l !== DEFAULT_BACKEND_LABEL && (label === DEFAULT_BACKEND_LABEL || l > label)) label = l;
    }
    for (let i = 0; i < n; i++) slots.push({ ts, label });
  }
  return slots;
}

export function assignBackends(
  messages: readonly BackendMessage[],
  marks: readonly BackendMark[],
  opts: AssignBackendsOptions = {},
): BackendAssignment {
  const tol = opts.toleranceMs ?? DEFAULT_BACKEND_TOLERANCE_MS;
  // Built up locally and returned; nothing the caller passed in is mutated.
  const result: BackendAssignment = {
    labels: new Map(),
    rowBasis: new Map(),
    markedSegments: 0,
    defaultSegments: 0,
    unmarkedSegments: 0,
    preMarkSegments: 0,
    unplacedMessages: 0,
    segments: [],
  };

  const marksBySession = new Map<string, BackendMark[]>();
  for (const m of marks) {
    const list = marksBySession.get(m.sessionId);
    if (list) list.push(m);
    else marksBySession.set(m.sessionId, [m]);
  }

  const bySession = new Map<string, BackendMessage[]>();
  for (const msg of messages) {
    if (msg.timestamp === null || !Number.isFinite(msg.timestamp)) {
      result.unplacedMessages++;
      continue;
    }
    const list = bySession.get(msg.sessionId);
    if (list) list.push(msg);
    else bySession.set(msg.sessionId, [msg]);
  }

  for (const [sessionId, rows] of bySession) {
    const sorted = [...rows].sort(byTsThenUuid);
    const slots = promptSlots(marksBySession.get(sessionId) ?? []);
    const used = new Array<boolean>(slots.length).fill(false);

    const segOffset = result.segments.length; // this session's first entry in `segments`

    // Rule 1: segment starts.
    const main = sorted.filter((m) => !m.isSubagent);
    if (main.length === 0) continue; // only subagent rows: no turn to anchor them
    const starts: number[] = [];
    if (!main[0]!.isTurnStart) starts.push(main[0]!.timestamp!);
    for (const m of main) {
      if (m.isTurnStart && starts[starts.length - 1] !== m.timestamp) starts.push(m.timestamp!);
    }

    // Rule 3: window bounds. Both ends are non-decreasing in k. The lower
    // bound comes from MAIN rows only: a background subagent keeps writing
    // after its turn ends, so a subagent row can postdate the next prompt and
    // would push the window past that prompt's mark.
    const los: number[] = [];
    {
      let i = 0;
      for (let k = 0; k < starts.length; k++) {
        while (i < main.length && main[i]!.timestamp! < starts[k]!) i++;
        los.push(k > 0 && i > 0 ? main[i - 1]!.timestamp! - tol : -Infinity);
      }
    }

    // Rule 3: matching, forwards. Of the free slots in segment k's window,
    // those below the NEXT window's lower bound can serve no later segment
    // (lower bounds ascend): if there are any, take the latest of them (the
    // earlier ones are abandoned prompts); otherwise take the earliest free
    // slot, leaving later ones to later segments. Either choice keeps the
    // matching maximum (earliest-deadline greedy; a slot no one else can use
    // is free to take).
    const matched: (Slot | null)[] = new Array<Slot | null>(starts.length).fill(null);
    let lo = 0; // first slot index that may still be free and in range
    for (let k = 0; k < starts.length; k++) {
      const nextLo = k + 1 < starts.length ? los[k + 1]! : Infinity;
      let earliest = -1;
      let latestDead = -1;
      for (let j = lo; j < slots.length && slots[j]!.ts <= starts[k]!; j++) {
        if (used[j] || slots[j]!.ts < los[k]!) continue;
        if (earliest < 0) earliest = j;
        if (slots[j]!.ts < nextLo) latestDead = j;
      }
      const pick = latestDead >= 0 ? latestDead : earliest;
      if (pick >= 0) {
        used[pick] = true;
        matched[k] = slots[pick]!;
      }
      while (lo < slots.length && (used[lo] || slots[lo]!.ts < nextLo)) lo++;
    }

    // Rule 4 (inheritance), then labels and counts, forwards.
    const segLabels: (string | null)[] = [];
    let prevSlot: Slot | null = null;
    for (let k = 0; k < starts.length; k++) {
      const start = starts[k]!;
      let slot = matched[k] ?? null;
      if (slot === null && prevSlot !== null && start - prevSlot.ts <= tol) slot = prevSlot;

      const label = slot === null || slot.label === DEFAULT_BACKEND_LABEL ? null : slot.label;
      const basis: SegmentBasis = slot === null ? "unmarked" : label === null ? "default" : "marked";
      segLabels.push(label);
      result.segments.push({ sessionId, start, label, basis });
      if (basis === "marked") result.markedSegments++;
      else if (basis === "default") result.defaultSegments++;
      else if (slots.length === 0 || start < slots[0]!.ts) result.preMarkSegments++;
      else result.unmarkedSegments++;
      prevSlot = slot;
    }

    // Rule 5: stamp rows. Rows before the first segment start (subagent rows
    // only, by construction) belong to no segment and stay unlabelled.
    let k = -1;
    for (const m of sorted) {
      while (k + 1 < starts.length && m.timestamp! >= starts[k + 1]!) k++;
      if (k < 0) continue;
      const label = segLabels[k];
      if (label != null) result.labels.set(m.uuid, label);
      result.rowBasis.set(m.uuid, result.segments[segOffset + k]!.basis);
    }
  }
  return result;
}
