/**
 * Gateway support P3: the character-based usage ESTIMATE (schema V30), the
 * `backends` config section, and pricing an estimate with a backend's rates.
 * Labels are placeholders (`gw`); ids and model names are synthetic.
 */
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { parseSessionFile, contentChars, CHARS_PER_TOKEN } from "@claude-stats/core/parser/session";
import { Store, SCHEMA_VERSION } from "../store/index.js";
import { validateBackendsConfig, backendConfigs } from "../config.js";
import { estimateBackendCost, resolveBackendModel } from "../backend/cost.js";

const cleanup: string[] = [];
function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "cs-estimate-"));
  cleanup.push(d);
  return d;
}
afterEach(() => {
  for (const d of cleanup.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const SID = "6f0e8a52-3333-4c55-9a3e-2f7d1c0e8a11";
const FABLE = "claude-fable-5-2";

function line(o: Record<string, unknown>): string {
  return JSON.stringify({ sessionId: SID, cwd: "/home/example/proj", version: "2.1.300", ...o });
}
/** A gateway-shaped assistant entry: every usage count is zero. */
function assistant(uuid: string, ts: string, content: unknown[], id = "msg_0123456789abcdef01234567"): string {
  return line({
    type: "assistant", uuid, timestamp: ts,
    message: { id, model: FABLE, role: "assistant", content, stop_reason: "end_turn",
      usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
  });
}

describe("contentChars", () => {
  it("counts text, thinking, tool input JSON and nested tool results; images count 0", () => {
    expect(contentChars("abcd")).toBe(4);
    expect(contentChars([{ type: "text", text: "12345" }])).toBe(5);
    expect(contentChars([{ type: "thinking", thinking: "123" }])).toBe(3);
    expect(contentChars([{ type: "tool_use", name: "Read", input: { a: 1 } }])).toBe('{"a":1}'.length);
    expect(contentChars([{ type: "tool_result", content: [{ type: "text", text: "xy" }] }])).toBe(2);
    expect(contentChars([{ type: "tool_result", content: "xyz" }])).toBe(3);
    expect(contentChars([{ type: "image", source: { data: "A".repeat(1000) } }])).toBe(0);
  });
  it("never throws on malformed shapes", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(contentChars(undefined)).toBe(0);
    expect(contentChars(42)).toBe(0);
    expect(contentChars([null, 7, "s", { type: "tool_use", input: cyclic }])).toBe(0);
  });
});

describe("parser estimate", () => {
  it("charges pending user + tool-result chars to the next assistant row only, output per row", async () => {
    const dir = tmpDir();
    const file = path.join(dir, `${SID}.jsonl`);
    const prompt = "p".repeat(40); // 10 tokens
    const reply = "r".repeat(9); // ceil(9/4) = 3
    const result = "t".repeat(17); // ceil(17/4) = 5 on the next response
    fs.writeFileSync(file, [
      line({ type: "user", uuid: "u1", timestamp: "2026-12-03T12:00:00.000Z", message: { role: "user", content: prompt } }),
      assistant("a1", "2026-12-03T12:00:01.000Z", [{ type: "text", text: reply }], "msg_aaaaaaaaaaaaaaaaaaaaaaaa"),
      // Second content block of the same response: no new input.
      assistant("a1b", "2026-12-03T12:00:01.500Z", [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "/x" } }], "msg_aaaaaaaaaaaaaaaaaaaaaaaa"),
      line({ type: "user", uuid: "u2", timestamp: "2026-12-03T12:00:02.000Z",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: result }] } }),
      assistant("a2", "2026-12-03T12:00:03.000Z", [{ type: "text", text: "" }], "msg_bbbbbbbbbbbbbbbbbbbbbbbb"),
    ].join("\n") + "\n");

    const parsed = await parseSessionFile(file, "/home/example/proj");
    const byUuid = new Map(parsed.messages.map((m) => [m.uuid, m]));
    expect(byUuid.get("a1")).toMatchObject({ estInputTokens: 10, estOutputTokens: 3 });
    expect(byUuid.get("a1b")).toMatchObject({
      estInputTokens: 0,
      estOutputTokens: Math.ceil('{"file_path":"/x"}'.length / CHARS_PER_TOKEN),
    });
    expect(byUuid.get("a2")).toMatchObject({ estInputTokens: 5, estOutputTokens: 0 });
    // Measured usage stays zero: the estimate never leaks into it.
    for (const m of parsed.messages) expect(m.inputTokens + m.outputTokens).toBe(0);
  });
});

describe("schema V30", () => {
  it("adds the estimate columns and upsert keeps the larger figure", async () => {
    expect(SCHEMA_VERSION).toBe(30);
    const dir = tmpDir();
    const dbPath = path.join(dir, "stats.db");
    const store = new Store(dbPath);
    try {
      const base = {
        uuid: "m1", sessionId: SID, timestamp: Date.parse("2026-12-03T12:00:00Z"), claudeVersion: "2.1.300",
        model: FABLE, stopReason: "end_turn", inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0,
        cacheReadTokens: 0, tools: [], filePaths: [], thinkingBlocks: 0, serviceTier: null, inferenceGeo: null,
        ephemeral5mCacheTokens: 0, ephemeral1hCacheTokens: 0, promptText: null, toolErrorCount: 0,
        isTurnStart: true, webSearchRequests: 0, webFetchRequests: 0, isThrottled: false,
      };
      store.upsertMessages([{ ...base, estInputTokens: 10, estOutputTokens: 3 }]);
      // A re-parse from a later offset sees fewer pending chars: keep the larger.
      store.upsertMessages([{ ...base, estInputTokens: 2, estOutputTokens: 7 }]);
      // A row parsed before V30 (no estimate) never clears one.
      store.upsertMessages([{ ...base }]);
    } finally {
      store.close();
    }
    const db = new DatabaseSync(dbPath);
    try {
      expect(db.prepare("SELECT est_input_tokens AS i, est_output_tokens AS o FROM messages WHERE uuid = 'm1'").get())
        .toEqual({ i: 10, o: 7 });
    } finally {
      db.close();
    }
  });
});

describe("backends config", () => {
  const rate = { inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.4, cacheWritePerMillion: 5 };

  it("keeps valid entries and drops invalid ones without repairing them", () => {
    const out = validateBackendsConfig({
      gw: { currency: "USD", modelAliases: { "gw-fable": FABLE, "bad alias": FABLE }, rates: { [FABLE]: rate } },
      default: { currency: "USD" }, // the login backend: never configurable
      "Bad Label": { currency: "USD" },
      other: { currency: "usd", rates: { [FABLE]: { inputPerMillion: -1 } } },
      nul: null,
    });
    expect(Object.keys(out).sort()).toEqual(["gw", "other"]);
    expect(out.gw!.currency).toBe("USD");
    expect(out.gw!.modelAliases).toEqual({ "gw-fable": FABLE });
    expect(out.gw!.rates?.[FABLE]?.inputPerMillion).toBe(4);
    expect(out.other).toEqual({});
  });

  it("is safe against prototype keys and non-object input", () => {
    expect(validateBackendsConfig(null)).toEqual({});
    expect(validateBackendsConfig("gw")).toEqual({});
    const out = validateBackendsConfig(JSON.parse('{"__proto__": {"currency": "USD"}}'));
    expect(Object.keys(out)).toEqual([]);
    expect(({} as Record<string, unknown>).currency).toBeUndefined();
  });

  it("backendConfigs validates what loadConfig returned verbatim", () => {
    expect(backendConfigs({ backends: { gw: { currency: "EURO" } } } as never)).toEqual({ gw: {} });
    expect(backendConfigs({} as never)).toEqual({});
  });
});

describe("estimateBackendCost", () => {
  // Through the validator, as a real config reaches the helper.
  const rates = validateBackendsConfig({
    gw: { rates: { [FABLE]: { inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.4, cacheWritePerMillion: 5 } } },
  }).gw!.rates!;

  it("prices with the configured rate after aliasing, in the configured currency", () => {
    const cfg = { currency: "EUR", modelAliases: { "gw-fable": FABLE }, rates };
    expect(resolveBackendModel("gw-fable", cfg)).toBe(FABLE);
    const r = estimateBackendCost("gw-fable", 1_000_000, 100_000, cfg);
    expect(r).toEqual({ cost: 4 + 2, currency: "EUR", rateBasis: "configured", pricedAs: FABLE });
  });

  it("falls back to the first-party list rate in USD and says so", () => {
    const r = estimateBackendCost(FABLE, 1_000_000, 0, { currency: "EUR" });
    expect(r.rateBasis).toBe("list-fallback");
    expect(r.currency).toBe("USD");
    expect(r.cost).toBeGreaterThan(0);
  });

  it("reports an unknown model as unpriced at zero, never as free usage", () => {
    const r = estimateBackendCost("gw-mystery-model", 1_000_000, 1_000_000, undefined);
    expect(r).toMatchObject({ cost: 0, rateBasis: "unpriced", pricedAs: "gw-mystery-model" });
  });

  it("clamps negative token counts to zero", () => {
    expect(estimateBackendCost(FABLE, -5, -5, { rates }).cost).toBe(0);
  });
});
