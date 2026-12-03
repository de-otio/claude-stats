/**
 * `byBackend`: the window split by the backend each turn went to (schema V29
 * stamps), with a usage ESTIMATE for non-login backends (schema V30).
 *
 * A non-login backend may report all-zero usage, so its turns add nothing to
 * the measured headline. This disclosure says how many turns went there and
 * what they cost by estimate. The estimate is never added to the headline: it
 * is a lower bound in a currency of its own, priced from configured rates.
 *
 * Output is counts, labels the user configured, model ids and money; no
 * session ids, paths or prompt text.
 */
import { estimateCost } from "@claude-stats/core/pricing";
import { DEFAULT_BACKEND_LABEL } from "@claude-stats/core/parser/backendMarks";
import { groupCostOpts, type BackendTotalRow, type MessageFilter, type Store } from "../store/index.js";
import type { BackendConfig } from "../config.js";
import { estimateBackendCost, type BackendRateBasis } from "../backend/cost.js";

/** Fixed sentence; a closed string, not localised, not interpolated. */
export const BACKEND_ESTIMATE_NOTE =
  "Turns on a non-login backend that reported no usage are costed by a character-count estimate " +
  "(about 4 characters per token). It is a lower bound: context resent with every request is not " +
  "counted. It is not part of any headline total.";

export interface BackendEstimate {
  inputTokens: number;
  outputTokens: number;
  /** One entry per currency; configured rates may differ from list (USD) rates. */
  costs: { currency: string; cost: number }[];
  /** Worst basis across the backend's models: unpriced > list-fallback > configured. */
  rateBasis: BackendRateBasis;
  /** Models with no rate at all (configured or list); their estimate is 0. */
  unpricedModels: string[];
  lowerBound: true;
}

export interface BackendBreakdownRow {
  /** A configured label, `"default"` (login backend), or null (not assessed: no marks for the session). */
  backend: string | null;
  turns: number;
  responses: number;
  /** Cost of the measured usage, priced as the headline prices it. Included in the headline. */
  measuredCost: number;
  /** Present for non-login backends only. */
  estimate: BackendEstimate | null;
}

export interface BackendBreakdown {
  backends: BackendBreakdownRow[];
  note: string;
}

const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;
const BASIS_RANK: Record<BackendRateBasis, number> = { configured: 0, "list-fallback": 1, unpriced: 2 };

/**
 * Fold groups into the breakdown. `null` when no row in the window carries a
 * stamp (no marks file, or a window before any): the split would be one
 * "not assessed" bucket, which says nothing.
 */
export function buildBackendBreakdown(
  groups: readonly BackendTotalRow[],
  backends: Readonly<Record<string, BackendConfig>> = {},
): BackendBreakdown | null {
  if (!groups.some((g) => g.backend !== null)) return null;

  interface Acc {
    turns: number;
    responses: number;
    measured: number;
    estIn: number;
    estOut: number;
    costs: Map<string, number>;
    basis: BackendRateBasis;
    unpriced: Set<string>;
  }
  const byKey = new Map<string | null, Acc>();
  for (const g of groups) {
    let a = byKey.get(g.backend);
    if (!a) {
      a = { turns: 0, responses: 0, measured: 0, estIn: 0, estOut: 0, costs: new Map(), basis: "configured", unpriced: new Set() };
      byKey.set(g.backend, a);
    }
    a.turns += g.turns;
    a.responses += g.row_count;
    a.measured += estimateCost(
      g.model ?? "",
      g.input_tokens,
      g.output_tokens,
      g.cache_read_tokens,
      g.cache_creation_tokens,
      undefined,
      { ephemeral5mCacheTokens: g.ephemeral_5m_cache_tokens, ephemeral1hCacheTokens: g.ephemeral_1h_cache_tokens },
      groupCostOpts(g),
    ).cost;
    if (g.backend !== null && g.backend !== DEFAULT_BACKEND_LABEL) {
      a.estIn += g.est_input_tokens;
      a.estOut += g.est_output_tokens;
      if (g.est_input_tokens + g.est_output_tokens > 0) {
        const e = estimateBackendCost(g.model ?? "", g.est_input_tokens, g.est_output_tokens, backends[g.backend]);
        a.costs.set(e.currency, (a.costs.get(e.currency) ?? 0) + e.cost);
        if (BASIS_RANK[e.rateBasis] > BASIS_RANK[a.basis]) a.basis = e.rateBasis;
        if (e.rateBasis === "unpriced") a.unpriced.add(e.pricedAs);
      }
    }
  }

  const rows: BackendBreakdownRow[] = [];
  for (const [backend, a] of byKey) {
    const isOther = backend !== null && backend !== DEFAULT_BACKEND_LABEL;
    rows.push({
      backend,
      turns: a.turns,
      responses: a.responses,
      measuredCost: round6(a.measured),
      estimate: isOther
        ? {
            inputTokens: a.estIn,
            outputTokens: a.estOut,
            costs: [...a.costs]
              .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
              .map(([currency, cost]) => ({ currency, cost: round6(cost) })),
            rateBasis: a.basis,
            unpricedModels: [...a.unpriced].sort(),
            lowerBound: true,
          }
        : null,
    });
  }
  // Login backend first, then labels alphabetically, then not-assessed last.
  const order = (b: string | null): string => (b === DEFAULT_BACKEND_LABEL ? "0" : b === null ? "2" : `1${b}`);
  rows.sort((x, y) => (order(x.backend) < order(y.backend) ? -1 : 1));
  return { backends: rows, note: BACKEND_ESTIMATE_NOTE };
}

/** Read + fold for a filtered window. */
export function backendBreakdownFor(
  store: Store,
  filters: MessageFilter = {},
  backends: Readonly<Record<string, BackendConfig>> = {},
): BackendBreakdown | null {
  return buildBackendBreakdown(store.getBackendTotals(filters), backends);
}
