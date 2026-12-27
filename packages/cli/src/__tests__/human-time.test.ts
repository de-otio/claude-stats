/**
 * `human-gap-v1`: extraction from transcript entries, the event file, and the
 * rule. Everything is synthetic; repo names are invented.
 */
import { describe, it, expect } from "vitest";
import fc from "fast-check";
import {
  buildHumanEvents,
  computeHumanTime,
  createHumanTimeExtractor,
  hasMixedLabels,
  parseHumanEventFile,
  toHumanEventFile,
  type HumanEvent,
  type HumanEventSource,
  type HumanTimeOptions,
  type HumanTimeReport,
  type RepoLookup,
} from "@claude-stats/core/humanTime";
import { parseFolderLabels, type FolderLabels } from "@claude-stats/core/humanTimeLabels";
import { touchedDirs } from "@claude-stats/core/parser/touchedFiles";
import type { RawSessionEntry } from "@claude-stats/core/types";

const MIN = 60_000;
const T0 = Date.parse("2026-03-10T09:00:00Z");
const OPTS: HumanTimeOptions = { since: "2026-03-10", until: "2026-03-10", capMinutes: 10, tz: "UTC", owners: [] };

const REPOS: Record<string, string> = {
  "/w/alpha": "acme/alpha",
  "/w/beta": "acme/beta",
  "/w/secret": "zeta-client/secret",
};
const lookup = (dir: string): RepoLookup => {
  const root = Object.keys(REPOS).find((r) => dir === r || dir.startsWith(`${r}/`));
  return { repo: root ? REPOS[root]! : null, folder: root ? dir.slice(root.length + 1) : "", lost: dir.startsWith("/gone") };
};

type Raw = Record<string, unknown>;
const iso = (min: number): string => new Date(T0 + min * MIN).toISOString();

const user = (uuid: string, min: number, extra: Raw = {}): Raw => ({
  type: "user",
  uuid,
  sessionId: "s1",
  timestamp: iso(min),
  cwd: "/w/alpha",
  origin: { kind: "human" },
  message: { role: "user", content: `PRIVATE-TEXT ${uuid}` },
  ...extra,
});
let call = 0;
/** A file-writing tool call and its result. */
const edit = (min: number, file: string, opts: { failed?: boolean; tool?: string; session?: string } = {}): Raw[] => {
  const id = `call${call++}`;
  const key = opts.tool === "NotebookEdit" ? "notebook_path" : "file_path";
  const base = { sessionId: opts.session ?? "s1", timestamp: iso(min), cwd: "/w/alpha" };
  return [
    { ...base, type: "assistant", message: { content: [{ type: "tool_use", id, name: opts.tool ?? "Edit", input: { [key]: file } }] } },
    { ...base, type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: opts.failed === true }] } },
  ];
};

interface File { sessionId: string; isSubagent: boolean; entries: Raw[] }
const file = (entries: Raw[], sessionId = "s1", isSubagent = false): File => ({ entries, sessionId, isSubagent });

function source(files: File[], labels?: FolderLabels, computer = "c1", exportedAt = T0): HumanEventSource {
  const x = createHumanTimeExtractor();
  for (const f of files) {
    const add = x.file(f);
    for (const e of f.entries) add(e as RawSessionEntry);
  }
  return { computer, exportedAt, ...buildHumanEvents(x.evidence, lookup, labels) };
}
const report = (files: File[], opts: Partial<HumanTimeOptions> = {}, labels?: FolderLabels): HumanTimeReport =>
  computeHumanTime([source(files, labels)], { ...OPTS, ...opts });
const total = (r: HumanTimeReport): number =>
  [...r.rows, ...r.unassigned, r.excluded].reduce((sum, x) => sum + x.minutes, 0);
const count = (r: HumanTimeReport): number =>
  [...r.rows, ...r.unassigned, r.excluded].reduce((sum, x) => sum + x.messages, 0);

describe("which entries are messages a person sent", () => {
  const base = [user("a", 0), user("b", 4)];
  const expected = report([file(base)]);

  it("credits the gap, and the cap for the first message", () => {
    expect(expected.rows).toEqual([
      { date: "2026-03-10", repo: "acme/alpha", minutes: 14, messages: 2, messagesByBasis: { files: 0, session: 0, folder: 2 } },
    ]);
  });

  it.each<[string, Raw]>([
    ["task notification", user("x", 2, { origin: { kind: "task-notification" } })],
    ["message from another session", user("x", 2, { origin: { kind: "peer" }, isMeta: true })],
    ["message from another session without isMeta", user("x", 2, { origin: { kind: "peer" } })],
    ["plugin message", user("x", 2, { origin: { kind: "plugin", asUser: true } })],
    ["automatic continuation", user("x", 2, { origin: { kind: "auto-continuation" } })],
    ["kind this version does not know", user("x", 2, { origin: { kind: "from-the-future" } })],
    ["meta entry", user("x", 2, { isMeta: true })],
    ["sidechain entry", user("x", 2, { isSidechain: true })],
    ["compact summary", user("x", 2, { isCompactSummary: true, origin: undefined })],
    ["tool result", user("x", 2, { message: { content: [{ type: "tool_result", tool_use_id: "none" }] } })],
    ["command output", user("x", 2, { origin: undefined, message: { content: "<local-command-stdout>ok</local-command-stdout>" } })],
    ["shell output", user("x", 2, { origin: undefined, message: { content: "<bash-stdout>ok</bash-stdout>" } })],
    ["replay with the same uuid", user("a", 0)],
    ["replay with a new uuid", user("x", 0, { message: { content: "PRIVATE-TEXT a" } })],
    ["replay in a fork", user("a", 0, { sessionId: "s2" })],
    ["queued notification", { type: "attachment", uuid: "x", sessionId: "s1", timestamp: iso(2), attachment: { type: "queued_command", commandMode: "task-notification", origin: { kind: "task-notification" } } }],
    ["queued peer message", { type: "attachment", uuid: "x", sessionId: "s1", timestamp: iso(2), attachment: { type: "queued_command", commandMode: "prompt", isMeta: true, origin: { kind: "peer" } } }],
  ])("a %s changes nothing", (_name, extra) => {
    expect(report([file([...base, extra])])).toEqual(expected);
  });

  it("ignores everything a subagent file calls a user message", () => {
    expect(report([file(base), file([user("x", 2), user("y", 3, { origin: undefined })], "s1", true)])).toEqual(expected);
  });

  it("counts a message sent while Claude works, once, also if it returns as a user entry", () => {
    const queued = {
      type: "attachment", uuid: "q", sessionId: "s1", timestamp: iso(6), cwd: "/w/beta",
      attachment: { type: "queued_command", commandMode: "prompt", origin: { kind: "human" }, prompt: "PRIVATE-TEXT q", source_uuid: "q-src" },
    };
    const once = report([file([...base, queued])]);
    expect(once.rows.map((r) => [r.repo, r.minutes])).toEqual([["acme/alpha", 14], ["acme/beta", 2]]);
    expect(count(report([file([...base, queued, user("q-src", 7)])]))).toBe(3);
  });

  it("reports messages without a stated origin as unclassified and gives them no time", () => {
    const r = report([file([
      ...base,
      user("u1", 1, { origin: undefined, message: { content: "<command-name>/x</command-name>" } }),
      user("u2", 2, { origin: { kind: "unclassified" } }),
      user("u2", 2, { origin: { kind: "unclassified" } }),
      { type: "attachment", uuid: "u3", sessionId: "s1", timestamp: iso(3), attachment: { type: "queued_command", commandMode: "prompt", prompt: "x" } },
      user("other-day", 60 * 24, { origin: undefined }),
    ])]);
    expect(r.coverage.unclassifiedMessages).toBe(3);
    expect(r.rows).toEqual(expected.rows);
  });
});

describe("which repo gets the time", () => {
  const minutesByRepo = (entries: Raw[], more: File[] = []): Record<string, number> =>
    Object.fromEntries(report([file(entries), ...more]).rows.map((r) => [r.repo, r.minutes]));

  it("prefers changed files over the folder, in equal parts, counting the message once", () => {
    const r = report([file([user("a", 0), ...edit(1, "/w/beta/x.ts"), ...edit(2, "/w/alpha/y.ts"), ...edit(3, "/w/alpha/z.ts")])]);
    expect(r.rows).toEqual([
      { date: "2026-03-10", repo: "acme/alpha", minutes: 5, messages: 1, messagesByBasis: { files: 1, session: 0, folder: 0 } },
      { date: "2026-03-10", repo: "acme/beta", minutes: 5, messages: 0, messagesByBasis: { files: 0, session: 0, folder: 0 } },
    ]);
  });

  it.each(["Edit", "Write", "MultiEdit", "NotebookEdit"])("recognises %s", (tool) => {
    expect(minutesByRepo([user("a", 0), ...edit(1, "/w/beta/x", { tool })])).toEqual({ "acme/beta": 10 });
  });

  it("recognises files a shell command changed", () => {
    const shell = { type: "user", sessionId: "s1", timestamp: iso(1), cwd: "/w/alpha",
      message: { content: [{ type: "tool_result", tool_use_id: "b" }] },
      toolUseResult: { bashEditDiff: { files: [], changedFiles: ["/w/beta/x"] } } };
    expect(minutesByRepo([user("a", 0), shell])).toEqual({ "acme/beta": 10 });
  });

  it("ignores a failed edit and a file outside any repo", () => {
    expect(minutesByRepo([user("a", 0), ...edit(1, "/w/beta/x", { failed: true }), ...edit(1, "/tmp/x")])).toEqual({ "acme/alpha": 10 });
  });

  it("ends a turn at the same session's next message, not at another session's", () => {
    const other = file([user("o", 2, { sessionId: "s2" })], "s2");
    const entries = [user("a", 0), ...edit(3, "/w/beta/x"), user("b", 5), ...edit(6, "/w/secret/x")];
    // a: cap 10 to beta. o: 2 to alpha. b: 3 to secret.
    expect(minutesByRepo(entries, [other])).toEqual({ "acme/beta": 10, "acme/alpha": 2, "zeta-client/secret": 3 });
  });

  it("credits a subagent's edits to the message that was current in the parent session", () => {
    expect(minutesByRepo([user("a", 0)], [file(edit(1, "/w/beta/x", { session: "ignored" }), "s1", true)])).toEqual({ "acme/beta": 10 });
  });

  it("uses each message's own folder, then unassigned", () => {
    const r = report([file([user("a", 0), user("b", 4, { cwd: "/w/beta" }), user("c", 7, { cwd: "/tmp" })])]);
    expect(r.rows.map((x) => [x.repo, x.minutes])).toEqual([["acme/alpha", 10], ["acme/beta", 4]]);
    expect(r.unassigned).toEqual([{ date: "2026-03-10", minutes: 3, messages: 1 }]);
  });

  it("reports messages whose folder is gone", () => {
    const r = report([file([user("a", 0), ...edit(1, "/gone/wt/x"), user("b", 4, { cwd: "/gone/wt" }), user("c", 5)])]);
    expect(r.coverage.lostFolderMessages).toBe(2);
  });
});

describe("days and range", () => {
  it("uses the message's date in the time zone", () => {
    const late = [user("a", 0, { timestamp: "2026-03-10T23:30:00Z" })];
    expect(report([file(late)], { tz: "UTC" }).rows).toHaveLength(1);
    expect(report([file(late)], { tz: "Europe/Paris" }).rows).toHaveLength(0);
    expect(report([file(late)], { tz: "Europe/Paris", until: "2026-03-11" }).rows[0]!.date).toBe("2026-03-11");
  });

  it("looks back before the first day, so the range start does not change a day", () => {
    const files = [file([
      user("a", 0, { timestamp: "2026-03-09T23:58:00Z" }),
      user("b", 0, { timestamp: "2026-03-10T00:01:00Z" }),
    ])];
    expect(total(report(files))).toBe(3);
    expect(report(files, { since: "2026-03-09" }).rows.find((r) => r.date === "2026-03-10")!.minutes).toBe(3);
  });

  it("shows the reported time under other caps, without the excluded part", () => {
    const r = report([file([user("a", 0), user("b", 60), user("c", 120, { cwd: "/w/secret" })])], { owners: ["acme"] });
    expect(r.sensitivity).toEqual([{ capMinutes: 5, minutes: 10 }, { capMinutes: 15, minutes: 30 }]);
  });
});

describe("owners", () => {
  const files = [file([
    user("a", 0), ...edit(1, "/w/alpha/x"), ...edit(1, "/w/secret/x"),
    user("b", 4, { cwd: "/w/secret/deep" }),
  ])];

  it("shows other owners only as a sum, ignoring the case of --owner", () => {
    const r = report(files, { owners: ["ACME"] });
    expect(r.rows.map((x) => [x.repo, x.minutes, x.messages])).toEqual([["acme/alpha", 5, 1]]);
    expect(r.excluded).toEqual({ minutes: 9, messages: 1 });
  });

  it("does not take a group on another host for a GitHub owner", () => {
    const events: HumanEvent[] = [{ id: "a", at: T0, targets: [{ repo: "git.example.com/acme/x" }], otherTargets: 0, basis: "folder", lost: false }];
    const r = computeHumanTime([{ computer: "c", exportedAt: T0, events, labelsHash: null, unclassifiedAt: [] }], { ...OPTS, owners: ["acme"] });
    expect(r.rows).toEqual([]);
    expect(r.excluded.messages).toBe(1);
  });

  it("neither report nor event file holds an excluded name, message text or a path", () => {
    const report1 = JSON.stringify(report(files, { owners: ["acme"] }));
    const exported = JSON.stringify(toHumanEventFile(source(files), ["acme"]));
    for (const out of [report1, exported]) {
      expect(out).toContain("acme/alpha");
      for (const secret of ["zeta-client", "secret", "PRIVATE-TEXT", "/w/", "s1"]) expect(out).not.toContain(secret);
    }
  });

  it("merges two spellings of one repo", () => {
    const at = (min: number, repo: string): HumanEvent => ({ id: repo, at: T0 + min * MIN, targets: [{ repo }], otherTargets: 0, basis: "folder", lost: false });
    const r = computeHumanTime([{ computer: "c", exportedAt: T0, labelsHash: null, unclassifiedAt: [], events: [at(0, "Acme/alpha"), at(1, "acme/alpha")] }], OPTS);
    expect(r.rows.map((x) => [x.repo, x.minutes])).toEqual([["Acme/alpha", 11]]);
  });
});

describe("folder labels", () => {
  const labelFile = (...labels: Array<[path: string, label: string, repo?: string]>): FolderLabels =>
    parseFolderLabels({ schema: 1, labels: labels.map(([path, label, repo = "acme/alpha"]) => ({ repo, path, label })) });
  const widget = labelFile(["topics/widget", "widget"]);
  const rowsOf = (entries: Raw[], labels: FolderLabels): unknown[] =>
    report([file(entries)], {}, labels).rows.map((r) => [r.repo, r.label ?? null, r.minutes, r.messages]);

  it.each([
    ["/w/alpha/topics/widget/x.md", "widget"],
    ["/w/alpha/topics/widget/deep/er/x.md", "widget"],
    ["/w/alpha/topics/widget-old/x.md", null],
    ["/w/alpha/topics/x.md", null],
    ["/w/alpha/other/topics/widget/x.md", null],
    ["/w/alpha/x.md", null],
  ])("%s -> %s", (changed, label) => {
    expect(rowsOf([user("a", 0), ...edit(1, changed)], widget)).toEqual([["acme/alpha", label, 10, 1]]);
  });

  it("the longest folder wins, whatever the order in the file", () => {
    const outer: [string, string] = ["topics", "all"];
    const inner: [string, string] = ["topics/widget/", "widget"];
    for (const labels of [labelFile(outer, inner), labelFile(inner, outer)]) {
      expect(rowsOf([user("a", 0), ...edit(1, "/w/alpha/topics/widget/x")], labels)).toEqual([["acme/alpha", "widget", 10, 1]]);
      expect(rowsOf([user("a", 0), ...edit(1, "/w/alpha/topics/y/x")], labels)).toEqual([["acme/alpha", "all", 10, 1]]);
    }
  });

  it("shares a turn equally between repo and label targets, not files", () => {
    const entries = [
      user("a", 0, { timestamp: iso(0) }),
      ...edit(1, "/w/alpha/topics/widget/x"), ...edit(1, "/w/alpha/topics/widget/y"), ...edit(1, "/w/alpha/z"),
      ...edit(1, "/w/beta/topics/widget/x"),
    ];
    const r = report([file(entries)], { capMinutes: 9 }, widget);
    expect(r.rows.map((x) => [x.repo, x.label ?? null, x.minutes, x.messages])).toEqual([
      ["acme/alpha", null, 3, 1], ["acme/alpha", "widget", 3, 0], ["acme/beta", null, 3, 0],
    ]);
    expect(r.rows[0]).not.toHaveProperty("label");
  });

  it("two folders with one label are one target", () => {
    const labels = labelFile(["a", "widget"], ["b", "widget"]);
    expect(rowsOf([user("a", 0), ...edit(1, "/w/alpha/a/x"), ...edit(1, "/w/alpha/b/x")], labels)).toEqual([["acme/alpha", "widget", 10, 1]]);
  });

  it("applies to the message's folder when no file decides", () => {
    expect(rowsOf([user("a", 0, { cwd: "/w/alpha/topics/widget" })], widget)).toEqual([["acme/alpha", "widget", 10, 1]]);
  });

  it("ignores the case of the repo, as GitHub does", () => {
    expect(rowsOf([user("a", 0, { cwd: "/w/alpha/t" })], labelFile(["t", "widget", "Acme/Alpha"]))).toEqual([["acme/alpha", "widget", 10, 1]]);
  });

  it("neither report nor export holds a path, or a label of an excluded repo", () => {
    const labels = labelFile(["topics/widget", "gizmo"], ["hidden", "client-part", "zeta-client/secret"]);
    const files = [file([user("a", 0), ...edit(1, "/w/alpha/topics/widget/x"), ...edit(1, "/w/secret/hidden/x")])];
    const exported = toHumanEventFile(source(files, labels), ["acme"]);
    expect(exported.events[0]).toMatchObject({ targets: [{ repo: "acme/alpha", label: "gizmo" }], otherTargets: 1 });
    for (const out of [JSON.stringify(exported), JSON.stringify(report(files, { owners: ["acme"] }, labels))]) {
      expect(out).toContain("gizmo");
      for (const secret of ["topics", "widget", "hidden", "client", "secret", "/w/"]) expect(out).not.toContain(secret);
    }
  });

  it("changes no total, whatever is labelled", () => {
    const dirs = ["", "topics", "topics/widget", "topics/widget-old", "x/y"];
    const arbEntries = fc.array(
      fc.record({ min: fc.integer({ min: 0, max: 300 }), cwd: fc.constantFrom(...dirs), edits: fc.array(fc.tuple(fc.constantFrom("alpha", "beta", "secret"), fc.constantFrom(...dirs)), { maxLength: 4 }) }),
      { minLength: 1, maxLength: 15 },
    );
    const arbLabels = fc.uniqueArray(fc.tuple(fc.constantFrom(...dirs.slice(1)), fc.constantFrom("one", "two")), { selector: ([d]) => d });
    fc.assert(fc.property(arbEntries, arbLabels, (items, labels) => {
      const files = items.map((x, i) => file([
        user(`m${i}`, x.min, { sessionId: `s${i}`, cwd: `/w/alpha/${x.cwd}`.replace(/\/$/, "") }),
        ...x.edits.flatMap(([r, d]) => edit(x.min, `/w/${r}/${d}/f`.replace("//", "/"), { session: `s${i}` })),
      ], `s${i}`));
      const plain = report(files);
      const labelled = report(files, {}, labelFile(...labels));
      expect(Math.abs(total(labelled) - total(plain))).toBeLessThanOrEqual(0.0005 * (labelled.rows.length + plain.rows.length) + 1e-6);
      expect(count(labelled)).toBe(count(plain));
      expect(labelled.sensitivity).toEqual(plain.sensitivity);
    }));
  });

  it("the hash depends on the entries, not on order, case of the repo or a final slash", () => {
    const a = labelFile(["t", "one"], ["u", "two"]);
    expect(labelFile(["u/", "two", "ACME/alpha"], ["t", "one"]).hash).toBe(a.hash);
    expect(labelFile(["t", "one"], ["u", "three"]).hash).not.toBe(a.hash);
    expect(labelFile().hash).toBeNull();
  });

  it("shows which label files are behind the messages in the range", () => {
    const one = source([file([user("a", 0)])], widget, "c1");
    const two = source([file([user("b", 5)])], undefined, "c2");
    const early = source([file([user("c", -60 * 24)])], undefined, "c2");
    const mixed = computeHumanTime([one, two], OPTS);
    expect(mixed.coverage.computers.map((c) => c.labelsHashes)).toEqual([[widget.hash], [null]]);
    expect(hasMixedLabels(mixed)).toBe(true);
    // Another day's messages do not matter here.
    expect(hasMixedLabels(computeHumanTime([one, early], OPTS))).toBe(false);
    // A newer export of the same messages replaces the unlabelled one.
    const again = source([file([user("b", 5)])], widget, "c2", T0 + 1);
    expect(hasMixedLabels(computeHumanTime([one, two, again], OPTS))).toBe(false);
  });

  describe("a message without file changes follows its session", () => {
    const two = labelFile(["topics/widget", "widget"], ["topics/gadget", "gadget"]);
    const W = "/w/alpha/topics/widget/x";
    const G = "/w/alpha/topics/gadget/x";
    /** `[basis, label or null for each target]` of each message, in time order. */
    const follow = (files: File[], labels = two): unknown[] =>
      source(files, labels).events.map((e) => [e.basis, ...e.targets.map((t) => (t.label ? `${t.repo}:${t.label}` : t.repo))]);

    it("takes the earlier topic until the next turn that changes files, else the later one", () => {
      expect(follow([file([
        user("a", 0), user("b", 1), ...edit(1, W), user("c", 2), user("d", 3), ...edit(3, G), user("e", 4),
      ])])).toEqual([
        ["session", "acme/alpha:widget"],
        ["files", "acme/alpha:widget"],
        ["session", "acme/alpha:widget"],
        ["files", "acme/alpha:gadget"],
        ["session", "acme/alpha:gadget"],
      ]);
    });

    it("does not look into other sessions", () => {
      const other = file([user("o", 1, { sessionId: "s2" }), ...edit(1, W, { session: "s2" })], "s2");
      expect(follow([file([user("a", 0), user("b", 2)]), other])).toEqual([
        ["folder", "acme/alpha"], ["files", "acme/alpha:widget"], ["folder", "acme/alpha"],
      ]);
    });

    it("uses only targets in the folder's repo, and looks no further than the nearest turn", () => {
      const both = [user("a", 0), ...edit(0, W), ...edit(0, "/w/beta/x"), user("b", 1)];
      expect(follow([file(both)])[1]).toEqual(["session", "acme/alpha:widget"]);
      const elsewhere = [user("a", 0), ...edit(0, W), user("b", 1), ...edit(1, "/w/beta/x"), user("c", 2), user("d", 3), ...edit(3, G)];
      expect(follow([file(elsewhere)])[2]).toEqual(["folder", "acme/alpha"]);
    });

    it("shares the time when that turn had several targets in the repo", () => {
      const r = report([file([user("a", 0), ...edit(0, W), ...edit(0, G), user("b", 6)])], {}, two);
      expect(r.rows.map((x) => [x.label, x.minutes, x.messagesByBasis])).toEqual([
        ["gadget", 8, { files: 1, session: 1, folder: 0 }],
        ["widget", 8, { files: 0, session: 0, folder: 0 }],
      ]);
    });

    it("says folder when the session gives the same answer, so nothing changes without labels", () => {
      const files = [file([user("a", 0), ...edit(0, W), user("b", 1), user("c", 2, { cwd: "/w/alpha/topics/widget" })])];
      expect(follow(files)[2]).toEqual(["folder", "acme/alpha:widget"]);
      expect(source(files).events.map((e) => e.basis)).toEqual(["files", "folder", "folder"]);
    });

    it("leaves a message outside any repo unassigned", () => {
      expect(follow([file([user("a", 0), ...edit(0, W), user("b", 1, { cwd: "/tmp" })])])[1]).toEqual(["none"]);
    });

    it("survives export without a path", () => {
      const sent = toHumanEventFile(source([file([user("a", 0), ...edit(0, W), user("b", 1)])], labelFile(["topics/widget", "gizmo"])), ["acme"]);
      expect(parseHumanEventFile(JSON.parse(JSON.stringify(sent))).events[1]).toMatchObject({ basis: "session", targets: [{ repo: "acme/alpha", label: "gizmo" }] });
      expect(JSON.stringify(sent)).not.toMatch(/topics|widget/);
    });

    it("a newer export without labels replaces an older labelled one", () => {
      const files = [file([user("a", 0), ...edit(0, W), user("b", 1)])];
      const r = computeHumanTime([source(files, two, "c1", T0), source(files, undefined, "c1", T0 + 1)], OPTS);
      expect(r.rows.map((x) => [x.repo, x.label])).toEqual([["acme/alpha", undefined]]);
    });

    it("never moves time to another repo", () => {
      const arb = fc.array(fc.record({
        gap: fc.integer({ min: 0, max: 20 }), session: fc.constantFrom("s1", "s2"), cwd: fc.constantFrom("/w/alpha", "/w/beta", "/tmp"),
        edited: fc.option(fc.constantFrom(W, G, "/w/alpha/y", "/w/beta/topics/widget/x"), { nil: null }),
      }), { minLength: 1, maxLength: 25 });
      fc.assert(fc.property(arb, (items) => {
        let min = 0;
        const files = items.map((x, i) => {
          min += x.gap + 0.01; // a change belongs to its own message only
          return file([user(`m${i}`, min, { sessionId: x.session, cwd: x.cwd }), ...(x.edited ? edit(min, x.edited, { session: x.session }) : [])], x.session);
        });
        const minutes = (r: HumanTimeReport): Map<string, number> => {
          const m = new Map<string, number>();
          for (const row of r.rows) m.set(row.repo, (m.get(row.repo) ?? 0) + row.minutes);
          return m;
        };
        const plain = report(files);
        const labelled = report(files, {}, two);
        const before = minutes(plain);
        // One file per turn: labels cannot shift time between repos either.
        for (const [repo, m] of minutes(labelled)) expect(Math.abs(m - before.get(repo)!)).toBeLessThan(0.01);
        expect(minutes(labelled).size).toBe(before.size);
        expect(count(labelled)).toBe(count(plain));
        expect(labelled.unassigned).toEqual(plain.unassigned);
      }));
    });
  });

  const entry = { repo: "acme/alpha", path: "topics/widget", label: "widget" };
  it.each<[string, unknown]>([
    ["no object", null],
    ["another schema", { schema: 2, labels: [] }],
    ["no list", { schema: 1 }],
    ["a repo without owner", { schema: 1, labels: [{ ...entry, repo: "alpha" }] }],
    ["no label", { schema: 1, labels: [{ repo: entry.repo, path: entry.path }] }],
    ["a blank label", { schema: 1, labels: [{ ...entry, label: " " }] }],
    ["a line break in a label", { schema: 1, labels: [{ ...entry, label: "a\nb" }] }],
    ["a repeated folder", { schema: 1, labels: [entry, { ...entry, repo: "ACME/alpha", path: "topics/widget/", label: "x" }] }],
    ...["", "/", "/topics", "..", "topics/../x", "./topics", "topics//x", "C:/topics", "topics\\widget"].map(
      (path): [string, unknown] => [`path "${path}"`, { schema: 1, labels: [{ ...entry, path }] }],
    ),
  ])("refuses a label file with %s", (_name, data) => {
    expect(() => parseFolderLabels(data)).toThrow(/not a usable label file/);
  });
});

describe("several computers", () => {
  const event = (id: string, min: number, extra: Partial<HumanEvent> = {}): HumanEvent =>
    ({ id, at: T0 + min * MIN, targets: [{ repo: "acme/alpha" }], otherTargets: 0, basis: "folder", lost: false, ...extra });
  const src = (computer: string, events: HumanEvent[], exportedAt = T0): HumanEventSource =>
    ({ computer, exportedAt, events, labelsHash: null, unclassifiedAt: [] });

  it("does not count parallel time twice", () => {
    const one = src("c1", [event("a", 0), event("b", 8)]);
    const two = src("c2", [event("c", 4), event("d", 12)]);
    expect(total(computeHumanTime([one, two], OPTS))).toBe(22);
    expect(total(computeHumanTime([one], OPTS)) + total(computeHumanTime([two], OPTS))).toBe(36);
  });

  it("keeps the best sighting of a repeated message, in any order", () => {
    const early = src("c1", [event("a", 0)], T0);
    const later = src("c1", [event("a", 0, { targets: [{ repo: "acme/beta" }], basis: "files" })], T0 + 1);
    const gone = src("c1", [event("a", 0, { targets: [], basis: "none", lost: true })], T0 + 2);
    for (const order of [[early, later, gone], [gone, later, early], [later, gone, early]]) {
      const r = computeHumanTime(order, OPTS);
      expect(r.rows.map((x) => [x.repo, x.minutes])).toEqual([["acme/beta", 10]]);
      expect(r.coverage.lostFolderMessages).toBe(0);
      expect(r.coverage.computers).toHaveLength(1);
    }
    // Equally informative: the newer export has seen more of the turn.
    const newest = src("c1", [event("a", 0, { targets: [{ repo: "acme/alpha" }, { repo: "acme/beta" }], basis: "files" })], T0 + 3);
    expect(computeHumanTime([newest, later], OPTS).rows).toHaveLength(2);
  });

  it("shows how current each computer's events are", () => {
    const r = computeHumanTime([src("c2", [], T0 + MIN), src("c1", [event("a", 0), event("b", 5)])], OPTS);
    expect(r.coverage.computers).toEqual([
      { computer: "c1", exportedAt: iso(0), firstMessageAt: iso(0), lastMessageAt: iso(5), labelsHashes: [null] },
      { computer: "c2", exportedAt: iso(1), firstMessageAt: null, lastMessageAt: null, labelsHashes: [] },
    ]);
  });

  it.each<[string, (f: Raw) => void]>([
    ["another kind", (f) => (f["kind"] = "x")],
    ["a later schema", (f) => (f["schema"] = 2)],
    ["another method", (f) => (f["method"] = "human-gap-v2")],
    ["no computer", (f) => (f["computer"] = "")],
    ["a bad export time", (f) => (f["exportedAt"] = "soon")],
    ["a bad event time", (f) => ((f["events"] as Raw[])[0]!["at"] = "soon")],
    ["a numeric event time", (f) => ((f["events"] as Raw[])[0]!["at"] = 5)],
    ["a negative count", (f) => ((f["events"] as Raw[])[0]!["otherTargets"] = -1)],
    ["a basis without a repo", (f) => ((f["events"] as Raw[])[0]!["targets"] = [])],
    ["an unknown basis", (f) => ((f["events"] as Raw[])[0]!["basis"] = "x")],
    ["a target that is only a name", (f) => ((f["events"] as Raw[])[0]!["targets"] = ["acme/alpha"])],
    ["an empty label", (f) => ((f["events"] as Raw[])[0]!["targets"] = [{ repo: "acme/alpha", label: "" }])],
    ["a bad label hash", (f) => (f["labelsHash"] = "x")],
    ["a missing list", (f) => delete f["unclassifiedAt"]],
  ])("refuses an event file with %s", (_name, damage) => {
    const good = JSON.parse(JSON.stringify(toHumanEventFile(src("c1", [event("a", 0)]), ["acme"]))) as Raw;
    expect(() => parseHumanEventFile(good)).not.toThrow();
    damage(good);
    expect(() => parseHumanEventFile(good)).toThrow(/not a usable/);
  });
});

describe("properties", () => {
  const arbEvents = fc.array(
    fc.record({
      gap: fc.integer({ min: 0, max: 40 * MIN }),
      targets: fc.uniqueArray(
        fc.record({ repo: fc.constantFrom("acme/alpha", "acme/beta", "zeta/one", "h.example/acme/x"), label: fc.constantFrom("", "widget", "gadget") }),
        { maxLength: 4, selector: (t) => `${t.repo} ${t.label}` },
      ).map((ts) => ts.map(({ repo, label }) => (label ? { repo, label } : { repo }))),
      files: fc.boolean(),
      computer: fc.constantFrom("c1", "c2", "c3"),
    }),
    { minLength: 1, maxLength: 40 },
  ).map((items) => {
    let at = T0;
    return items.map((x, i) => {
      at += x.gap;
      const event: HumanEvent = {
        id: `e${i}`, at, targets: x.targets, otherTargets: 0, lost: false,
        basis: x.targets.length === 0 ? "none" : x.files ? "files" : "folder",
      };
      return { event, computer: x.computer };
    });
  });
  type Item = { event: HumanEvent; computer: string };
  const all: HumanTimeOptions = { ...OPTS, until: "2026-04-30" };
  const single = (items: Item[]): HumanEventSource[] =>
    [{ computer: "c1", exportedAt: T0, events: items.map((i) => i.event), labelsHash: null, unclassifiedAt: [] }];
  const split = (items: Item[]): HumanEventSource[] =>
    ["c3", "c1", "c2"].map((computer) => ({
      computer, exportedAt: T0, labelsHash: null, unclassifiedAt: [], events: items.filter((i) => i.computer === computer).map((i) => i.event),
    }));
  /** Rounding: at most half of 0.001 minutes for each number added. */
  const slack = (r: HumanTimeReport): number => 0.0005 * (r.rows.length + r.unassigned.length + 1) + 1e-6;

  it("the parts add up to the credited gaps, within messages x cap", () => {
    fc.assert(fc.property(arbEvents, fc.constantFrom(1, 7.5, 10), fc.constantFrom([], ["acme"]), (items, capMinutes, owners) => {
      const r = computeHumanTime(single(items), { ...all, capMinutes, owners });
      const cap = capMinutes * MIN;
      const expected = items.reduce((sum, { event }, i) => sum + (i === 0 ? cap : Math.min(cap, event.at - items[i - 1]!.event.at)), 0) / MIN;
      expect(Math.abs(total(r) - expected)).toBeLessThanOrEqual(slack(r));
      expect(total(r)).toBeLessThanOrEqual(items.length * capMinutes + slack(r));
      expect(count(r)).toBe(items.length);
    }));
  });

  it("spreading messages over computers changes no number", () => {
    fc.assert(fc.property(arbEvents, (items) => {
      const strip = (r: HumanTimeReport): unknown => ({ ...r, coverage: { ...r.coverage, computers: null } });
      expect(strip(computeHumanTime(split(items), all))).toEqual(strip(computeHumanTime(single(items), all)));
    }));
  });

  it("withholding names at export gives the same report as excluding them here", () => {
    fc.assert(fc.property(arbEvents, (items) => {
      const opts = { ...all, owners: ["acme"] };
      const sent = split(items).map((s) => parseHumanEventFile(JSON.parse(JSON.stringify(toHumanEventFile(s, ["acme"])))));
      expect(computeHumanTime(sent, opts)).toEqual(computeHumanTime(split(items), opts));
    }));
  });

  it("moving one session's messages into parallel sessions changes no total", () => {
    fc.assert(fc.property(fc.array(fc.tuple(fc.integer({ min: 0, max: 600 }), fc.constantFrom("s1", "s2", "s3")), { minLength: 1, maxLength: 30 }), (msgs) => {
      const together = file(msgs.map(([min], i) => user(`m${i}`, min)));
      const apart = ["s1", "s2", "s3"].map((id) =>
        file(msgs.flatMap(([min, s], i) => (s === id ? [user(`m${i}`, min, { sessionId: id })] : [])), id));
      expect(total(report(apart))).toBeCloseTo(total(report([together])), 6);
    }));
  });
});

describe("touchedDirs", () => {
  it("lists the cwd and folders of written files, resolving relative paths", () => {
    const [assistant] = edit(0, "sub/x.ts");
    expect(touchedDirs(assistant as RawSessionEntry)).toEqual(["/w/alpha", "/w/alpha/sub"]);
  });
  it("tolerates malformed entries", () => {
    for (const e of [{}, { cwd: 5 }, { type: "assistant", message: { content: [null, { type: "tool_use", name: "constructor", input: {} }] } }, { type: "user", toolUseResult: { bashEditDiff: { files: [null], changedFiles: [3] } } }]) {
      expect(touchedDirs(e as unknown as RawSessionEntry)).toEqual([]);
    }
  });
});
