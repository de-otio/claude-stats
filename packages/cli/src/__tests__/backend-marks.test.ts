/**
 * Backend marks (gateway support P1): the marks-file parser and the pure
 * turn-to-backend assignment. Labels in fixtures are placeholders (`gw`).
 */
import { describe, it, expect } from "vitest";
import fc from "fast-check";
import {
  parseBackendMarkLine,
  parseBackendMarks,
  validBackendLabel,
  MAX_MARK_LINE_CHARS,
  type BackendMark,
} from "@claude-stats/core/parser/backendMarks";
import {
  assignBackends,
  DEFAULT_BACKEND_TOLERANCE_MS,
  type BackendMessage,
} from "@claude-stats/core/backend";

const SID = "0b6c9a52-4f1e-4c55-9a3e-2f7d1c0e8a11";

function line(o: Record<string, unknown>): string {
  return JSON.stringify(o);
}
const good = { session_id: SID, cwd: "/home/x/project", timestamp: "2026-12-03T12:19:46Z", backend: "gw" };

// ─── parser ──────────────────────────────────────────────────────────────────

describe("parseBackendMarkLine", () => {
  it("reads session, epoch-ms timestamp and label, and drops cwd", () => {
    const m = parseBackendMarkLine(line(good));
    expect(m).toEqual({ sessionId: SID, timestamp: Date.parse("2026-12-03T12:19:46Z"), label: "gw" });
    expect(JSON.stringify(m)).not.toContain("/home/x");
  });

  it("accepts fractional seconds and offsets", () => {
    expect(parseBackendMarkLine(line({ ...good, timestamp: "2026-12-03T13:19:46.250+01:00" }))?.timestamp)
      .toBe(Date.parse("2026-12-03T12:19:46.250Z"));
  });

  it.each([
    ["label uppercase", { ...good, backend: "GW" }],
    ["label with slash", { ...good, backend: "a/b" }],
    ["label leading dash", { ...good, backend: "-gw" }],
    ["label too long", { ...good, backend: "a".repeat(33) }],
    ["label missing", { session_id: SID, timestamp: good.timestamp }],
    ["session id with dot", { ...good, session_id: "a.b" }],
    ["session id missing", { timestamp: good.timestamp, backend: "gw" }],
    ["numeric timestamp", { ...good, timestamp: 1764764386000 }],
    ["date-only timestamp", { ...good, timestamp: "2026-12-03" }],
    ["timestamp without zone", { ...good, timestamp: "2026-12-03T12:19:46" }],
    ["impossible date", { ...good, timestamp: "2026-13-45T99:99:99Z" }],
  ])("rejects %s", (_name, rec) => {
    expect(parseBackendMarkLine(line(rec as Record<string, unknown>))).toBeNull();
  });

  it("rejects non-JSON, non-objects and oversized lines", () => {
    expect(parseBackendMarkLine("{not json")).toBeNull();
    expect(parseBackendMarkLine("[1,2]")).toBeNull();
    expect(parseBackendMarkLine("null")).toBeNull();
    expect(parseBackendMarkLine(line({ ...good, pad: "x".repeat(MAX_MARK_LINE_CHARS) }))).toBeNull();
  });

  it("validBackendLabel accepts the documented class only", () => {
    expect(validBackendLabel("default")).toBe("default");
    expect(validBackendLabel("gw-2")).toBe("gw-2");
    expect(validBackendLabel("a".repeat(32))).not.toBeNull();
    expect(validBackendLabel("")).toBeNull();
    expect(validBackendLabel("=cmd")).toBeNull();
    expect(validBackendLabel(7)).toBeNull();
  });
});

describe("parseBackendMarks", () => {
  it("parses complete lines, skips blanks, counts rejects, handles CRLF", () => {
    const text = [line(good), "", "garbage", line({ ...good, backend: "default" }) + "\r", ""].join("\n");
    const r = parseBackendMarks(text);
    expect(r.marks.map((m) => m.label)).toEqual(["gw", "default"]);
    expect(r.rejected).toBe(1);
    expect(r.consumedChars).toBe(text.length);
  });

  it("leaves a trailing partial line for the next read", () => {
    const first = line(good) + "\n";
    const partial = '{"session_id":"' + SID + '","times';
    const r = parseBackendMarks(first + partial);
    expect(r.marks).toHaveLength(1);
    expect(r.rejected).toBe(0);
    expect(r.consumedChars).toBe(first.length);
    // Resuming at consumedChars with the completed line reads exactly one more.
    const rest = parseBackendMarks((first + line(good) + "\n").slice(r.consumedChars));
    expect(rest.marks).toHaveLength(1);
  });

  it("returns nothing for text without a newline", () => {
    expect(parseBackendMarks(line(good))).toEqual({ marks: [], rejected: 0, consumedChars: 0 });
  });
});

// ─── assignment: examples ────────────────────────────────────────────────────

const T0 = Date.parse("2026-12-03T12:00:00Z");
let uid = 0;
function msg(ts: number | null, isTurnStart = false, isSubagent = false, sessionId = SID): BackendMessage {
  return { uuid: `m${++uid}`, sessionId, timestamp: ts, isTurnStart, isSubagent };
}
function mark(ts: number, label: string, sessionId = SID): BackendMark {
  return { sessionId, timestamp: Math.floor(ts / 1000) * 1000, label };
}

describe("assignBackends", () => {
  it("no marks ⇒ nothing labelled, every segment pre-hook (basis unmarked, not counted as a failure)", () => {
    const ms = [msg(T0 + 1000, true), msg(T0 + 2000), msg(T0 + 9000, true)];
    const r = assignBackends(ms, []);
    expect(r.labels.size).toBe(0);
    expect(r.unmarkedSegments).toBe(0);
    expect(r.preMarkSegments).toBe(2);
    expect(r.segments.every((s) => s.basis === "unmarked")).toBe(true);
  });

  it("default → gw → default switch labels only the middle turns", () => {
    // turn 1 seat, turns 2-3 gateway (restart before 2), turn 4 seat (restart before 4)
    const t1 = [msg(T0 + 1500, true), msg(T0 + 4000)];
    const t2 = [msg(T0 + 20_500, true), msg(T0 + 22_000)];
    const t3 = [msg(T0 + 30_500, true)];
    const t4 = [msg(T0 + 60_700, true), msg(T0 + 61_000)];
    const marks = [
      mark(T0 + 1200, "default"),
      mark(T0 + 20_100, "default"), mark(T0 + 20_100, "gw"),
      mark(T0 + 30_200, "default"), mark(T0 + 30_200, "gw"),
      mark(T0 + 60_300, "default"),
    ];
    const r = assignBackends([...t1, ...t2, ...t3, ...t4], marks);
    const gw = new Set([...t2, ...t3].map((m) => m.uuid));
    for (const m of [...t1, ...t2, ...t3, ...t4]) {
      expect(r.labels.get(m.uuid)).toBe(gw.has(m.uuid) ? "gw" : undefined);
    }
    expect(r).toMatchObject({ markedSegments: 2, defaultSegments: 2, unmarkedSegments: 0 });
  });

  it("a floored mark up to the tolerance before the previous turn's last row still counts", () => {
    const prevLast = T0 + 10_900;
    const ms = [msg(T0 + 5000, true), msg(prevLast), msg(T0 + 12_000, true)];
    const r = assignBackends(ms, [mark(prevLast, "gw")]); // floors to T0+10_000
    expect(r.labels.get(ms[2]!.uuid)).toBe("gw");
  });

  it("window bounds: inside at the start row, outside below the tolerance", () => {
    const prevLast = T0 + 10_000;
    const start = T0 + 20_000;
    const ms = [msg(T0 + 5000, true), msg(prevLast), msg(start, true)];
    const at = (ts: number) =>
      assignBackends(ms, [{ sessionId: SID, timestamp: ts, label: "gw" }]).labels.get(ms[2]!.uuid);
    expect(at(start)).toBe("gw");
    expect(at(start + 1)).toBeUndefined();
    expect(at(prevLast - DEFAULT_BACKEND_TOLERANCE_MS)).toBe("gw");
    expect(at(prevLast - DEFAULT_BACKEND_TOLERANCE_MS - 1)).toBeUndefined();
  });

  it("subagent rows take their enclosing turn's label and never start a segment", () => {
    const main1 = msg(T0 + 1000, true);
    const sub1 = msg(T0 + 2000, true, true); // subagent's own first response
    const sub2 = msg(T0 + 3000, false, true);
    const main2 = msg(T0 + 40_000, true);
    const r = assignBackends([main1, sub1, sub2, main2], [mark(T0 + 500, "gw"), mark(T0 + 39_000, "default")]);
    expect(r.labels.get(sub1.uuid)).toBe("gw");
    expect(r.labels.get(sub2.uuid)).toBe("gw");
    expect(r.labels.get(main2.uuid)).toBeUndefined();
    expect(r.markedSegments + r.defaultSegments + r.unmarkedSegments).toBe(2);
  });

  it("an abandoned seat prompt before a restart does not label the gateway turn", () => {
    const t1 = msg(T0 + 1000, true);
    const t2 = msg(T0 + 40_000, true);
    const marks = [
      mark(T0 + 500, "default"),
      mark(T0 + 5_000, "default"), // prompt interrupted before any response
      mark(T0 + 30_000, "default"), mark(T0 + 30_000, "gw"), // after restart under the wrapper
    ];
    const r = assignBackends([t1, t2], marks);
    expect(r.labels.get(t2.uuid)).toBe("gw");
    expect(r.labels.has(t1.uuid)).toBe(false);
  });

  // Shrunk counterexamples from the property runs, kept as regressions.
  it("regression: two prompts in one second each get their own slot", () => {
    const ms = [msg(T0 + 2, true), msg(T0 + 4, true)];
    const r = assignBackends(ms, [mark(T0 + 1, "default"), mark(T0 + 3, "default")]);
    expect(r).toMatchObject({ defaultSegments: 2, unmarkedSegments: 0 });
  });

  it("regression: a slot floored under the previous response stays with its own turn", () => {
    const ms = [msg(T0 + 2001, true), msg(T0 + 4001, true)];
    const r = assignBackends(ms, [mark(T0 + 1, "default"), mark(T0 + 2002, "gw"), mark(T0 + 2002, "default")]);
    expect(r.labels.has(ms[0]!.uuid)).toBe(false);
    expect(r.labels.get(ms[1]!.uuid)).toBe("gw");
    expect(r.unmarkedSegments).toBe(0);
  });

  it("regression: after a restart, a turn whose hook failed never takes the previous process's slot", () => {
    const t1 = msg(T0 + 2, true); // gateway, marked
    const t2 = msg(T0 + 3004, true); // seat after restart, hook failed
    const t3 = msg(T0 + 3006, true); // seat, marked
    const r = assignBackends([t1, t2, t3], [mark(T0 + 1, "gw"), mark(T0 + 1, "default"), mark(T0 + 3005, "default")]);
    expect(r.labels.get(t1.uuid)).toBe("gw");
    expect(r.labels.has(t2.uuid)).toBe(false);
    expect(r.labels.has(t3.uuid)).toBe(false);
  });

  it("a background subagent writing past the next prompt does not hide that prompt's mark (regression)", () => {
    // Shape of a real miss: previous main row, prompt mark floored to the
    // second, a background subagent row 1.1 s before the next first response.
    const prev = msg(T0 + 24_921, false);
    const first = msg(T0 + 2_164, true);
    const bg = msg(T0 + 51_098, false, true);
    const next = msg(T0 + 52_044, true);
    const r = assignBackends([first, prev, bg, next], [mark(T0 + 2_000, "gw"), mark(T0 + 49_000, "gw")]);
    expect(r.labels.get(next.uuid)).toBe("gw");
    expect(r.unmarkedSegments).toBe(0);
  });

  it("turns before a session's first mark are pre-hook history, not unmarked", () => {
    const old = msg(T0 + 1_000, true);
    const later = msg(T0 + 600_000, true);
    const r = assignBackends([old, later], [mark(T0 + 599_000, "default")]);
    expect(r.preMarkSegments).toBe(1);
    expect(r.unmarkedSegments).toBe(0);
    expect(r.defaultSegments).toBe(1);
    expect(r.segments.map((s) => s.basis)).toEqual(["unmarked", "default"]);
  });

  it("rows without a timestamp are counted and left unstamped", () => {
    const ms = [msg(T0 + 1000, true), msg(null)];
    const r = assignBackends(ms, [mark(T0 + 500, "gw")]);
    expect(r.unplacedMessages).toBe(1);
    expect(r.labels.has(ms[1]!.uuid)).toBe(false);
  });

  it("two different non-default labels in one window: latest wins, then label order", () => {
    const ms = [msg(T0 + 10_000, true)];
    expect(assignBackends(ms, [mark(T0 + 1000, "aa"), mark(T0 + 5000, "bb")]).labels.get(ms[0]!.uuid)).toBe("bb");
    expect(assignBackends(ms, [mark(T0 + 5000, "bb"), mark(T0 + 5000, "aa")]).labels.get(ms[0]!.uuid)).toBe("bb");
  });
});

// ─── assignment: properties ──────────────────────────────────────────────────

/**
 * Generative model of a real session: turns run back to back; each turn's
 * prompt lands strictly between the previous turn's last row and its first
 * response; a backend switch costs a process restart (≥ 3 s); the global hook
 * always writes `default` and the wrapper hook adds the gateway label; marks
 * are floored to whole seconds. Some hooks fail (no mark at all).
 */
const turnArb = fc.record({
  gw: fc.boolean(),
  // Short durations are weighted up on purpose: turns and gaps shorter than
  // the tolerance are where neighbouring windows meet.
  gapMs: fc.oneof(fc.integer({ min: 1, max: 1500 }), fc.integer({ min: 1, max: 60_000 })), // last row → prompt
  thinkMs: fc.oneof(fc.integer({ min: 1, max: 1500 }), fc.integer({ min: 1, max: 30_000 })), // prompt → first response
  rowGaps: fc.array(fc.oneof(fc.integer({ min: 0, max: 800 }), fc.integer({ min: 0, max: 20_000 })), { maxLength: 4 }),
  subRows: fc.array(fc.integer({ min: 0, max: 20_000 }), { maxLength: 2 }),
  // A background subagent still writing after the turn's last main row, on
  // into the next prompt (offsets from that last main row).
  bgRows: fc.array(fc.oneof(fc.integer({ min: 0, max: 3000 }), fc.integer({ min: 0, max: 60_000 })), { maxLength: 3 }),
  hookFails: fc.boolean(),
});

type Turn = typeof turnArb extends fc.Arbitrary<infer T> ? T : never;

function buildSession(turns: Turn[], sessionId: string) {
  const rows: BackendMessage[] = [];
  const marks: BackendMark[] = [];
  // truth: the backend that really served the row; marked: its turn's hook ran.
  const expected = new Map<string, { truth: string | null; marked: boolean }>();
  let last = T0; // last row of any kind
  let lastMain = T0; // last main-session row: the next prompt follows it
  let prevGw: boolean | null = null;
  let n = 0;
  for (const t of turns) {
    // A backend switch restarts the process, which ends background subagents
    // first; without one, the next prompt may land while they still run.
    const restart = prevGw !== null && prevGw !== t.gw ? 3000 : 0;
    const prompt = (restart > 0 ? last : lastMain) + restart + t.gapMs;
    const start = prompt + t.thinkMs;
    if (!t.hookFails) {
      marks.push({ sessionId, timestamp: Math.floor(prompt / 1000) * 1000, label: "default" });
      if (t.gw) marks.push({ sessionId, timestamp: Math.floor(prompt / 1000) * 1000, label: "gw" });
    }
    const truth = t.gw ? "gw" : null;
    const add = (ts: number, turnStart: boolean, sub: boolean) => {
      const m: BackendMessage = { uuid: `${sessionId}-${n++}`, sessionId, timestamp: ts, isTurnStart: turnStart, isSubagent: sub };
      rows.push(m);
      expected.set(m.uuid, { truth, marked: !t.hookFails });
      last = Math.max(last, ts);
      if (!sub) lastMain = Math.max(lastMain, ts);
    };
    add(start, true, false);
    let ts = start;
    for (const g of t.rowGaps) add((ts += g), false, false);
    for (const g of t.subRows) add(start + g, g === 0 ? false : true, true);
    const mainEnd = lastMain;
    for (const g of t.bgRows) add(mainEnd + g, false, true);
    prevGw = t.gw;
  }
  return { rows, marks, expected };
}

describe("assignBackends properties", () => {
  it("every segment reported marked/default is right; only hook failures can leave one unmarked", () => {
    fc.assert(
      fc.property(fc.array(turnArb, { minLength: 1, maxLength: 12 }), (turns) => {
        const { rows, marks, expected } = buildSession(turns, SID);
        const r = assignBackends(rows, marks);
        expect(r.segments).toHaveLength(turns.length);
        const firstRows = rows.filter((m) => m.isTurnStart && !m.isSubagent);
        r.segments.forEach((seg, k) => {
          const { truth } = expected.get(firstRows[k]!.uuid)!;
          if (seg.basis !== "unmarked") expect(seg.label).toBe(truth);
        });
        // Rows follow their segment.
        for (const m of rows) {
          const seg = [...r.segments].reverse().find((s) => s.start <= m.timestamp!)!;
          expect(r.labels.get(m.uuid) ?? null).toBe(seg.label);
        }
        const failures = turns.filter((t) => t.hookFails).length;
        expect(r.unmarkedSegments).toBeLessThanOrEqual(failures);
      }),
      { numRuns: 2000 },
    );
  });

  it("with every hook firing, every turn is labelled exactly", () => {
    fc.assert(
      fc.property(fc.array(turnArb, { minLength: 1, maxLength: 12 }), (turns0) => {
        const turns = turns0.map((t) => ({ ...t, hookFails: false }));
        const { rows, marks, expected } = buildSession(turns, SID);
        const r = assignBackends(rows, marks);
        expect(r.unmarkedSegments).toBe(0);
        for (const m of rows) expect(r.labels.get(m.uuid) ?? null).toBe(expected.get(m.uuid)!.truth);
      }),
      { numRuns: 2000 },
    );
  });

  it("marks of one session never label another session's rows", () => {
    fc.assert(
      fc.property(fc.array(turnArb, { minLength: 1, maxLength: 8 }), (turns) => {
        const a = buildSession(turns, "sess-a");
        const b = buildSession(turns.map((t) => ({ ...t, gw: false })), "sess-b");
        const r = assignBackends([...a.rows, ...b.rows], [...a.marks, ...b.marks]);
        for (const m of b.rows) expect(r.labels.has(m.uuid)).toBe(false);
      }),
    );
  });

  it("only default marks (or none) ⇒ nothing labelled", () => {
    fc.assert(
      fc.property(fc.array(turnArb, { minLength: 1, maxLength: 8 }), (turns) => {
        const { rows, marks } = buildSession(turns, SID);
        const r = assignBackends(rows, marks.filter((m) => m.label === "default"));
        expect(r.labels.size).toBe(0);
      }),
    );
  });

  it("is independent of input order and does not mutate its inputs", () => {
    fc.assert(
      fc.property(
        fc.array(turnArb, { minLength: 1, maxLength: 8 }),
        fc.integer(),
        (turns, seed) => {
          const { rows, marks } = buildSession(turns, SID);
          const shuffle = <T,>(xs: T[]) => {
            const out = [...xs];
            let s = seed >>> 0;
            for (let i = out.length - 1; i > 0; i--) {
              s = (s * 1664525 + 1013904223) >>> 0;
              const j = s % (i + 1);
              [out[i], out[j]] = [out[j]!, out[i]!];
            }
            return out;
          };
          const rowsCopy = JSON.stringify(rows);
          const a = assignBackends(rows, marks);
          const b = assignBackends(shuffle(rows), shuffle(marks));
          expect([...b.labels].sort()).toEqual([...a.labels].sort());
          expect(JSON.stringify(rows)).toBe(rowsCopy);
        },
      ),
    );
  });
});
