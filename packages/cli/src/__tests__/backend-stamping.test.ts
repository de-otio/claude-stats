/**
 * Gateway support P2: schema V29, incremental marks-file reading, stamping of
 * `messages.backend`, `repair backends`, and the collect wiring.
 * Labels are placeholders (`gw`); ids are synthetic.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as pathsMod from "@claude-stats/core/paths";
import type { MessageRecord, SessionRecord } from "@claude-stats/core/types";

import { Store, SCHEMA_VERSION } from "../store/index.js";
import { ingestBackendMarks, stampBackends } from "../backend/index.js";
import { repairBackends } from "../repair/backends.js";
import { collect } from "../aggregator/index.js";

// ── fixtures ─────────────────────────────────────────────────────────────────

const cleanup: string[] = [];
const stores: Store[] = [];
function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "cs-backend-"));
  cleanup.push(d);
  return d;
}
function openStore(dir = tmpDir()): Store {
  const s = new Store(path.join(dir, "stats.db"));
  stores.push(s);
  return s;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const s of stores.splice(0)) {
    try { s.close(); } catch { /* closed */ }
  }
  for (const d of cleanup.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const T0 = Date.parse("2026-12-03T12:00:00Z");
const MAIN = "6f0e8a52-1111-4c55-9a3e-2f7d1c0e8a11";
const OTHER = "6f0e8a52-2222-4c55-9a3e-2f7d1c0e8a11";

function session(id: string, over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    sessionId: id, projectPath: "/home/example/proj", sourceFile: `/home/example/${id}.jsonl`,
    firstTimestamp: T0, lastTimestamp: T0 + 100_000, claudeVersion: "2.1.300", entrypoint: "cli",
    gitBranch: null, permissionMode: null, isInteractive: true, promptCount: 0, assistantMessageCount: 1,
    inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, webSearchRequests: 0,
    webFetchRequests: 0, toolUseCounts: [], models: [], repoUrl: null, accountUuid: null,
    organizationUuid: null, subscriptionType: null, thinkingBlocks: 0, parentSessionId: null,
    isSubagent: false, sourceDeleted: false, throttleEvents: 0, activeDurationMs: null,
    medianResponseTimeMs: null, ...over,
  };
}
function message(uuid: string, sessionId: string, ts: number, isTurnStart = false): MessageRecord {
  return {
    uuid, sessionId, timestamp: ts, claudeVersion: "2.1.300", model: "claude-x", stopReason: "end_turn",
    inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, tools: [], filePaths: [],
    thinkingBlocks: 0, serviceTier: null, inferenceGeo: null, ephemeral5mCacheTokens: 0,
    ephemeral1hCacheTokens: 0, promptText: null, toolErrorCount: 0, isTurnStart, webSearchRequests: 0,
    webFetchRequests: 0, isThrottled: false,
  };
}
function markLine(sessionId: string, ts: number, backend: string): string {
  return JSON.stringify({ session_id: sessionId, cwd: "/home/example/proj", timestamp: new Date(Math.floor(ts / 1000) * 1000).toISOString().replace(".000", ""), backend });
}
function backendOf(store: Store, uuid: string): string | null {
  return (store.getBackendStampRows(store.rootSessionId(uuid.startsWith("sub") ? "agent-sub" : MAIN))
    .find((r) => r.uuid === uuid)?.backend) ?? null;
}

/**
 * Seat turn 1, gateway turns 2 (with a subagent) after a restart, seat turn 3.
 * Returns the marks-file text.
 */
function seedSwitchSession(store: Store): string {
  store.upsertSession(session(MAIN));
  store.upsertSession(session("agent-sub", { isSubagent: true, parentSessionId: MAIN }));
  store.upsertMessages([
    message("t1a", MAIN, T0 + 2_000, true),
    message("t1b", MAIN, T0 + 5_000),
    message("t2a", MAIN, T0 + 40_000, true),
    message("sub1", "agent-sub", T0 + 41_000), // subagent row inside turn 2
    message("t2b", MAIN, T0 + 50_000),
    message("t3a", MAIN, T0 + 90_000, true),
  ]);
  return [
    markLine(MAIN, T0 + 1_000, "default"),
    markLine(MAIN, T0 + 39_000, "default"), markLine(MAIN, T0 + 39_000, "gw"),
    markLine(MAIN, T0 + 89_000, "default"),
  ].join("\n") + "\n";
}

// ── schema ───────────────────────────────────────────────────────────────────

describe("V29 schema", () => {
  it("adds messages.backend and the two marks tables, and stamps the version", () => {
    const dir = tmpDir();
    openStore(dir).close();
    const db = new DatabaseSync(path.join(dir, "stats.db"));
    try {
      const cols = (db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>).map((c) => c.name);
      expect(cols).toContain("backend");
      const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((t) => t.name);
      expect(tables).toEqual(expect.arrayContaining(["backend_marks", "backend_marks_state"]));
      expect(SCHEMA_VERSION).toBe(29);
    } finally {
      db.close();
    }
  });

  it("a re-collect (messages upsert) never clears a stamp", () => {
    const store = openStore();
    const text = seedSwitchSession(store);
    const dir = tmpDir();
    const file = path.join(dir, "marks.jsonl");
    fs.writeFileSync(file, text);
    ingestBackendMarks(store, { filePath: file });
    stampBackends(store, [MAIN]);
    store.upsertMessages([message("t2a", MAIN, T0 + 40_000, true)]);
    expect(backendOf(store, "t2a")).toBe("gw");
  });
});

// ── reading ──────────────────────────────────────────────────────────────────

describe("ingestBackendMarks", () => {
  it("does nothing when the file is absent", () => {
    const store = openStore();
    const r = ingestBackendMarks(store, { filePath: path.join(tmpDir(), "none.jsonl") });
    expect(r).toMatchObject({ present: false, read: 0, reset: false });
  });

  it("reads incrementally, leaves a partial line for later, and counts rejects", () => {
    const store = openStore();
    const file = path.join(tmpDir(), "marks.jsonl");
    fs.writeFileSync(file, markLine(MAIN, T0, "default") + "\nnot json\n" + markLine(MAIN, T0 + 5000, "gw").slice(0, 20));
    let r = ingestBackendMarks(store, { filePath: file });
    expect(r).toMatchObject({ read: 1, rejected: 1 });
    fs.writeFileSync(file, markLine(MAIN, T0, "default") + "\nnot json\n" + markLine(MAIN, T0 + 5000, "gw") + "\n");
    r = ingestBackendMarks(store, { filePath: file });
    expect(r).toMatchObject({ read: 1, rejected: 0, reset: false });
    expect(ingestBackendMarks(store, { filePath: file }).read).toBe(0); // nothing new
    expect(store.getBackendMarks(MAIN).map((m) => m.label)).toEqual(["default", "gw"]);
  });

  it("keeps two prompts in one second as two marks", () => {
    const store = openStore();
    const file = path.join(tmpDir(), "marks.jsonl");
    fs.writeFileSync(file, [markLine(MAIN, T0, "default"), markLine(MAIN, T0 + 300, "default")].join("\n") + "\n");
    ingestBackendMarks(store, { filePath: file });
    expect(store.getBackendMarks(MAIN)).toHaveLength(2);
  });

  it("a truncated or replaced file is re-read from byte 0 and replaces the stored marks", () => {
    const store = openStore();
    const file = path.join(tmpDir(), "marks.jsonl");
    fs.writeFileSync(file, [markLine(MAIN, T0, "gw"), markLine(MAIN, T0 + 9000, "gw")].join("\n") + "\n");
    ingestBackendMarks(store, { filePath: file });
    fs.writeFileSync(file, markLine(OTHER, T0, "default") + "\n"); // shorter: truncated/rotated
    const r = ingestBackendMarks(store, { filePath: file });
    expect(r).toMatchObject({ reset: true, read: 1 });
    expect(store.getBackendMarks(MAIN)).toHaveLength(0);
    // Same length, different head: replaced, not appended.
    fs.writeFileSync(file, markLine(MAIN, T0, "default") + "\n");
    expect(ingestBackendMarks(store, { filePath: file }).reset).toBe(true);
    expect(store.getBackendMarks(OTHER)).toHaveLength(0);
  });

  it("never stores cwd", () => {
    const dir = tmpDir();
    const store = openStore(dir);
    const file = path.join(dir, "marks.jsonl");
    fs.writeFileSync(file, markLine(MAIN, T0, "gw") + "\n");
    ingestBackendMarks(store, { filePath: file });
    store.close();
    const raw = fs.readFileSync(path.join(path.dirname(file), "stats.db")).toString("latin1");
    expect(raw).not.toContain("/home/example/proj");
  });
});

// ── stamping ─────────────────────────────────────────────────────────────────

describe("stampBackends", () => {
  it("stamps gateway, default and subagent rows; a second run changes nothing", () => {
    const store = openStore();
    const file = path.join(tmpDir(), "marks.jsonl");
    fs.writeFileSync(file, seedSwitchSession(store));
    ingestBackendMarks(store, { filePath: file });

    const r = stampBackends(store, ["agent-sub"]); // any id in the tree reaches the root
    expect(r).toMatchObject({ sessions: 1, markedSegments: 1, defaultSegments: 2, unmarkedSegments: 0 });
    expect(r.messagesChanged).toBe(6);
    expect(["t1a", "t1b"].map((u) => backendOf(store, u))).toEqual(["default", "default"]);
    expect(["t2a", "sub1", "t2b"].map((u) => backendOf(store, u))).toEqual(["gw", "gw", "gw"]);
    expect(backendOf(store, "t3a")).toBe("default");

    expect(stampBackends(store, [MAIN]).messagesChanged).toBe(0);
  });

  it("a turn without a mark is NULL, not 'default'", () => {
    const store = openStore();
    store.upsertSession(session(MAIN));
    store.upsertMessages([message("t1a", MAIN, T0 + 2_000, true), message("t2a", MAIN, T0 + 60_000, true)]);
    const file = path.join(tmpDir(), "marks.jsonl");
    fs.writeFileSync(file, markLine(MAIN, T0 + 1_000, "default") + "\n"); // turn 2's hook did not fire
    ingestBackendMarks(store, { filePath: file });
    const r = stampBackends(store, [MAIN]);
    expect(r.unmarkedSegments).toBe(1);
    expect(backendOf(store, "t1a")).toBe("default");
    expect(backendOf(store, "t2a")).toBeNull();
  });
});

// ── repair ───────────────────────────────────────────────────────────────────

describe("repairBackends", () => {
  it("dry run reports exactly what the real run then changes, and writes nothing", () => {
    const store = openStore();
    const file = path.join(tmpDir(), "marks.jsonl");
    fs.writeFileSync(file, seedSwitchSession(store));

    const dry = repairBackends(store, { filePath: file, dryRun: true });
    expect(dry).toMatchObject({ dryRun: true, filePresent: true, marksRead: 4, sessions: 1, messagesChanged: 6 });
    expect(store.sessionIdsWithBackendMarks()).toEqual([]);
    expect(backendOf(store, "t2a")).toBeNull();

    const real = repairBackends(store, { filePath: file });
    expect(real).toMatchObject({ dryRun: false, marksRead: 4, sessions: 1, messagesChanged: 6, markedTurns: 1 });
    expect(backendOf(store, "t2a")).toBe("gw");
    expect(repairBackends(store, { filePath: file }).messagesChanged).toBe(0); // idempotent
  });

  it("clears stamps of a session whose marks are gone from the file", () => {
    const store = openStore();
    const file = path.join(tmpDir(), "marks.jsonl");
    fs.writeFileSync(file, seedSwitchSession(store));
    repairBackends(store, { filePath: file });
    fs.writeFileSync(file, markLine(OTHER, T0, "default") + "\n");
    const r = repairBackends(store, { filePath: file });
    expect(r.messagesChanged).toBe(6);
    expect(backendOf(store, "t2a")).toBeNull();
  });

  it("an absent file keeps the stored marks and restamps from them", () => {
    const store = openStore();
    const file = path.join(tmpDir(), "marks.jsonl");
    fs.writeFileSync(file, seedSwitchSession(store));
    repairBackends(store, { filePath: file });
    fs.rmSync(file);
    const r = repairBackends(store, { filePath: file });
    expect(r).toMatchObject({ filePresent: false, messagesChanged: 0 });
    expect(backendOf(store, "t2a")).toBe("gw");
  });
});

// ── collect wiring ───────────────────────────────────────────────────────────

describe("collect", () => {
  let projectsDir: string;
  let marksFile: string;
  beforeEach(() => {
    projectsDir = tmpDir();
    marksFile = path.join(tmpDir(), "backend-marks.jsonl");
    const original = pathsMod.paths;
    vi.spyOn(pathsMod, "paths", "get").mockReturnValue({ ...original, projectsDir, backendMarksFile: marksFile });
  });

  function line(o: Record<string, unknown>): string {
    return JSON.stringify({ sessionId: MAIN, version: "2.1.300", cwd: "/home/example/proj", ...o });
  }
  function user(ts: number): string {
    return line({ type: "user", timestamp: new Date(ts).toISOString(), uuid: `u-${ts}`, message: { role: "user", content: [{ type: "text", text: "hi" }] } });
  }
  function assistant(ts: number): string {
    return line({
      type: "assistant", timestamp: new Date(ts).toISOString(), uuid: `a-${ts}`,
      message: { id: `msg_${ts}`, model: "claude-x", stop_reason: "end_turn", content: [], usage: { input_tokens: 0, output_tokens: 0 } },
    });
  }

  it("stamps a collected session from the marks file, and a later prompt on the next collect", async () => {
    const store = openStore();
    const dir = path.join(projectsDir, "-home-example-proj");
    fs.mkdirSync(dir);
    const file = path.join(dir, `${MAIN}.jsonl`);
    fs.writeFileSync(file, [user(T0 + 1_000), assistant(T0 + 3_000)].join("\n") + "\n");
    fs.writeFileSync(marksFile, markLine(MAIN, T0 + 1_000, "default") + "\n");

    const r1 = await collect(store, {}, () => T0 + 10_000);
    expect(r1.backendMarksRead).toBe(1);
    expect(backendOf(store, `a-${T0 + 3_000}`)).toBe("default");

    // Gateway turn after a restart: marks first (hook), then the transcript grows.
    fs.appendFileSync(marksFile, [markLine(MAIN, T0 + 60_000, "default"), markLine(MAIN, T0 + 60_000, "gw")].join("\n") + "\n");
    fs.appendFileSync(file, [user(T0 + 60_000), assistant(T0 + 62_000)].join("\n") + "\n");
    const r2 = await collect(store, {}, () => T0 + 70_000);
    expect(r2.backendMarksRead).toBe(2);
    expect(r2.messagesBackendStamped).toBe(1);
    expect(backendOf(store, `a-${T0 + 62_000}`)).toBe("gw");
    expect(backendOf(store, `a-${T0 + 3_000}`)).toBe("default");
  });

  it("with no marks file, stamps nothing", async () => {
    const store = openStore();
    const dir = path.join(projectsDir, "-home-example-proj");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, `${MAIN}.jsonl`), [user(T0 + 1_000), assistant(T0 + 3_000)].join("\n") + "\n");
    const r = await collect(store, {}, () => T0 + 10_000);
    expect(r).toMatchObject({ backendMarksRead: 0, messagesBackendStamped: 0 });
    expect(backendOf(store, `a-${T0 + 3_000}`)).toBeNull();
  });
});
