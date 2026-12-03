/**
 * Price the usage ESTIMATE of a turn on a non-login backend.
 *
 * Such a backend may report no usage at all (all-zero `usage`), so the only
 * figure available is the character-based estimate (schema V30). It is priced
 * with the backend's configured rates (`backends.<label>.rates`) after mapping
 * a backend-only model id through `modelAliases`; with no configured rate the
 * first-party list rate is used and the result says so.
 *
 * Always an estimate and a lower bound: never add it to a measured cost.
 */
import { estimateCost } from "@claude-stats/core/pricing";
import type { BackendConfig } from "../config.js";

/** Where the rate behind an estimate came from. */
export type BackendRateBasis = "configured" | "list-fallback" | "unpriced";

export interface BackendCostEstimate {
  cost: number;
  currency: string;
  rateBasis: BackendRateBasis;
  /** The model id the rate was looked up for (after aliasing). */
  pricedAs: string;
}

export function resolveBackendModel(model: string, cfg?: BackendConfig): string {
  return cfg?.modelAliases?.[model] ?? model;
}

export function estimateBackendCost(
  model: string,
  estInputTokens: number,
  estOutputTokens: number,
  cfg?: BackendConfig,
): BackendCostEstimate {
  const pricedAs = resolveBackendModel(model, cfg);
  const overrides = cfg?.rates ? { first_party: cfg.rates } : undefined;
  const r = estimateCost(pricedAs, Math.max(0, estInputTokens), Math.max(0, estOutputTokens), 0, 0, overrides);
  if (!r.known) return { cost: 0, currency: cfg?.currency ?? "USD", rateBasis: "unpriced", pricedAs };
  if (r.rateBasis === "configured") return { cost: r.cost, currency: cfg?.currency ?? "USD", rateBasis: "configured", pricedAs };
  // First-party list rates are USD whatever the backend bills in.
  return { cost: r.cost, currency: "USD", rateBasis: "list-fallback", pricedAs };
}
