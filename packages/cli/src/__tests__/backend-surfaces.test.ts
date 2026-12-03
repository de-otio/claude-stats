/**
 * Gateway support P4: `byBackend` (get_stats / report), backend health
 * (get_status / status), through a real store. Labels are placeholders (`gw`);
 * ids and models are synthetic.
 */
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { MessageRecord, SessionRecord } from "@claude-stats/core/types";
import { estimateCost } from "@claude-stats/core/pricing";

import { Store } from "../store/index.js";
import { buildBackendBreakdown, backendBreakdownFor, BACKEND_ESTIMATE_NOTE } from "../dashboard/backend-breakdown.js";
import { buildDashboard } from "../dashboard/index.js";
import { renderBackendEstimateLines, renderBackendHealthLines } from "../reporter/index.js";
import { validateBackendsConfig } from "../config.js";

const cleanup: string[] = [];
const stores: Store[] = [];
function openStore(): Store {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "cs-backend-surf-"));
  cleanup.push(d);
  const s = new Store(path.join(d, "stats.db"));
  stores.push(s);
  return s;
}
afterEach(() => {
  for (const s of stores.splice(0)) {
    try { s.close(); } catch { /* closed */ }
  }
  for (const d of cleanup.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const T0 = Date.parse("2026-12-03T12:00:00Z");
const SID = "6f0e8a52-4444-4c55-9a3e-2f7d1c0e8a11";
const FABLE = "claude-fable-5-2";
const tr = (key: string, o?: Record<string, unknown>): string => (o ? `${key} ${JSON.stringify(o)}` : key);

function session(id: string): SessionRecord {
  return {
    sessionId: id, projectPath: "/home/example/proj", sourceFile: `/home/example/${id}.jsonl`,
    firstTimestamp: T0, lastTimestamp: T0 + 100_000, claudeVersion: "2.1.300", entrypoint: "cli",
    gitBranch: null, permissionMode: null, isInteractive: true, promptCount: 0, assistantMessageCount: 1,
    inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, webSearchRequests: 0,
    webFetchRequests: 0, toolUseCounts: [], models: [], repoUrl: null, accountUuid: null,
    organizationUuid: null, subscriptionType: null, thinkingBlocks: 0, parentSessionId: null,
    isSubagent: false, sourceDeleted: false, throttleEvents: 0, activeDurationMs: null,
    medianResponseTimeMs: null,
  };
}
function msg(uuid: string, ts: number, over: Partial<MessageRecord> = {}): MessageRecord {
  return {
    uuid, sessionId: SID, timestamp: ts, claudeVersion: "2.1.300", model: FABLE, stopReason: "end_turn",
    inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, tools: [], filePaths: [],
    thinkingBlocks: 0, serviceTier: null, inferenceGeo: null, ephemeral5mCacheTokens: 0,
    ephemeral1hCacheTokens: 0, promptText: null, toolErrorCount: 0, isTurnStart: false, webSearchRequests: 0,
    webFetchRequests: 0, isThrottled: false, ...over,
  };
}

/** A login turn with measured usage and a gateway turn with zero usage and an estimate. */
function seed(store: Store, opts: { stamp?: boolean; requestRefOnGateway?: boolean } = {}): void {
  store.upsertSession(session(SID));
  store.upsertMessages([
    msg("seat", T0 + 1_000, { isTurnStart: true, inputTokens: 1_000_000, outputTokens: 0, messageId: "msg_aaaaaaaaaaaaaaaaaaaaaaaa", requestRef: "req_seat0001" }),
    msg("gw1", T0 + 60_000, { isTurnStart: true, estInputTokens: 1_000_000, estOutputTokens: 100_000, messageId: "msg_bbbbbbbbbbbbbbbbbbbbbbbb", ...(opts.requestRefOnGateway ? { requestRef: "req_gw000001" } : {}) }),
  ]);
  if (opts.stamp !== false) {
    store.applyBackendStamps([{ uuid: "seat", backend: "default" }, { uuid: "gw1", backend: "gw" }]);
    store.addBackendMarks([
      { sessionId: SID, timestamp: T0, label: "default" },
      { sessionId: SID, timestamp: T0 + 59_000, label: "gw" },
    ]);
  }
}

const gwRates = validateBackendsConfig({
  gw: { currency: "EUR", rates: { [FABLE]: { inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.4, cacheWritePerMillion: 5 } } },
});

describe("buildBackendBreakdown / backendBreakdownFor", () => {
  it("is null when no row in the window carries a stamp", () => {
    const store = openStore();
    seed(store, { stamp: false });
    expect(backendBreakdownFor(store, {}, gwRates)).toBeNull();
    expect(buildBackendBreakdown([])).toBeNull();
  });

  it("splits turns by backend, prices the estimate with configured rates, keeps measured cost separate", () => {
    const store = openStore();
    seed(store);
    const b = backendBreakdownFor(store, {}, gwRates)!;
    expect(b.note).toBe(BACKEND_ESTIMATE_NOTE);
    expect(b.backends.map((r) => r.backend)).toEqual(["default", "gw"]);
    const [login, gw] = b.backends;
    const seatCost = estimateCost(FABLE, 1_000_000, 0, 0, 0).cost;
    expect(login).toMatchObject({ turns: 1, responses: 1, estimate: null });
    expect(login!.measuredCost).toBeCloseTo(seatCost, 6);
    expect(gw).toMatchObject({ turns: 1, responses: 1, measuredCost: 0 });
    expect(gw!.estimate).toEqual({
      inputTokens: 1_000_000, outputTokens: 100_000,
      costs: [{ currency: "EUR", cost: 6 }], rateBasis: "configured", unpricedModels: [], lowerBound: true,
    });
  });

  it("falls back to list rates in USD when the backend has no configured rate", () => {
    const store = openStore();
    seed(store);
    const gw = backendBreakdownFor(store, {}, {})!.backends.find((r) => r.backend === "gw")!;
    expect(gw.estimate!.rateBasis).toBe("list-fallback");
    expect(gw.estimate!.costs.map((c) => c.currency)).toEqual(["USD"]);
  });

  it("the estimate never reaches the headline: dashboard cost equals the login turn's measured cost", () => {
    const store = openStore();
    seed(store);
    const data = buildDashboard(store, { period: "all", backends: gwRates });
    const seatCost = estimateCost(FABLE, 1_000_000, 0, 0, 0).cost;
    expect(data.summary.estimatedCost).toBeCloseTo(Math.round(seatCost * 100) / 100, 2);
    expect(data.summary.byBackend?.backends.map((r) => r.backend)).toEqual(["default", "gw"]);
  });

  it("sums the estimate over every row of a response, not just the usage carrier", () => {
    const groups = [
      { backend: "gw", model: FABLE, long_context: 0, us_geo: 0, speed_class: null, row_count: 1, turns: 1,
        input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0,
        ephemeral_5m_cache_tokens: 0, ephemeral_1h_cache_tokens: 0, est_input_tokens: 500_000, est_output_tokens: 0 },
      { backend: "gw", model: FABLE, long_context: 1, us_geo: 0, speed_class: null, row_count: 0, turns: 0,
        input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0,
        ephemeral_5m_cache_tokens: 0, ephemeral_1h_cache_tokens: 0, est_input_tokens: 500_000, est_output_tokens: 0 },
    ];
    const gw = buildBackendBreakdown(groups, gwRates)!.backends[0]!;
    expect(gw.estimate!.inputTokens).toBe(1_000_000);
    expect(gw.estimate!.costs).toEqual([{ currency: "EUR", cost: 4 }]);
  });

  it("reports an unpriced model by id with a zero estimate, never as free usage", () => {
    const groups = [
      { backend: "gw", model: "gw-mystery", long_context: 0, us_geo: 0, speed_class: null, row_count: 1, turns: 1,
        input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0,
        ephemeral_5m_cache_tokens: 0, ephemeral_1h_cache_tokens: 0, est_input_tokens: 10, est_output_tokens: 10 },
    ];
    const gw = buildBackendBreakdown(groups)!.backends[0]!;
    expect(gw.estimate).toMatchObject({ rateBasis: "unpriced", unpricedModels: ["gw-mystery"], costs: [{ currency: "USD", cost: 0 }] });
    expect(renderBackendEstimateLines(buildBackendBreakdown(groups), tr)[0]).toContain("cli:report.backendRateUnpriced");
  });
});

describe("getBackendHealth", () => {
  it("counts marks and turns by stamp", () => {
    const store = openStore();
    seed(store);
    expect(store.getBackendHealth()).toEqual({
      marksStored: 2, sessionsWithMarks: 1, lastMarkAt: T0 + 59_000,
      turns: { login: 1, other: 1, unmarked: 0, beforeMarks: 0 }, unassessedZeroUsageResponses: 0,
    });
  });

  it("flags zero-usage responses with no request id and no stamp; a request id clears the flag", () => {
    const a = openStore();
    seed(a, { stamp: false });
    expect(a.getBackendHealth()).toMatchObject({ marksStored: 0, unassessedZeroUsageResponses: 1 });
    const b = openStore();
    seed(b, { stamp: false, requestRefOnGateway: true });
    expect(b.getBackendHealth().unassessedZeroUsageResponses).toBe(0);
  });

  it("counts an unstamped prompt in a marked session as unmarked", () => {
    const store = openStore();
    seed(store);
    store.applyBackendStamps([{ uuid: "gw1", backend: null }]);
    expect(store.getBackendHealth().turns).toEqual({ login: 1, other: 0, unmarked: 1, beforeMarks: 0 });
  });

  it("counts an unstamped prompt before the session's first mark as pre-hook history, not unmarked", () => {
    const store = openStore();
    seed(store);
    store.upsertMessages([msg("old", T0 - 3_600_000, { isTurnStart: true, messageId: "msg_cccccccccccccccccccccccc", requestRef: "req_old00001", inputTokens: 5 })]);
    expect(store.getBackendHealth().turns).toEqual({ login: 1, other: 1, unmarked: 0, beforeMarks: 1 });
  });
});

describe("rendered lines", () => {
  it("status prints nothing for a single-backend user and both lines when a hook looks missing", () => {
    const quiet = { marksStored: 0, sessionsWithMarks: 0, lastMarkAt: null, turns: { login: 0, other: 0, unmarked: 0, beforeMarks: 0 }, unassessedZeroUsageResponses: 0 };
    expect(renderBackendHealthLines(quiet, tr)).toEqual([]);
    expect(renderBackendHealthLines(undefined, tr)).toEqual([]);
    const lines = renderBackendHealthLines({ ...quiet, unassessedZeroUsageResponses: 3 }, tr);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('cli:status.backendsUnassessed {"count":3}');
    const hist = renderBackendHealthLines({ ...quiet, marksStored: 5, turns: { login: 5, other: 0, unmarked: 0, beforeMarks: 7 } }, tr);
    expect(hist[1]).toContain('cli:status.backendsBeforeMarks {"count":7}');
  });

  it("report prints one line per non-login backend in its own currency, and none for the login backend", () => {
    const store = openStore();
    seed(store);
    const lines = renderBackendEstimateLines(backendBreakdownFor(store, {}, gwRates), tr);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('"backend":"gw"');
    expect(lines[0]).toContain('"cost":"6.00 EUR"');
    expect(lines[0]).toContain("cli:report.backendRateConfigured");
    expect(renderBackendEstimateLines(null, tr)).toEqual([]);
  });
});
