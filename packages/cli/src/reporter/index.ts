/**
 * Reporter — formats and prints usage summaries.
 * Timestamps are stored as UTC; timezone conversion happens here at report time.
 * See doc/analysis/02-collection-strategy.md — Timezone Handling.
 */
import { backendBreakdownFor, type BackendBreakdown } from "../dashboard/backend-breakdown.js";
import { foldTotalsByModel, groupCostOpts, rowCostOpts, type Store, type SessionRow, type MessageRow, type StatusInfo, type BackendHealth, type SpendingReport } from "../store/index.js";
import type { SearchResult } from "../history/index.js";
import type { DailyDigest, DailyDigestItem } from "../recap/index.js";
import type { CostPerTaskReport } from "../cost-per-task/index.js";
import { MIN_OBSERVABLE_FOR_MODEL_RATE } from "../cost-per-task/index.js";
import { estimateCost, formatCost, isLongContextRequest } from "@claude-stats/core/pricing";
import { formatMoney, formatPercent, confidenceCaveat } from "@claude-stats/core/insight";
import { attributeToolCosts, groupByMcpServer, detectAnomalies } from "../spending.js";
import { t } from "../i18n.js";
import {
  costBasisFor,
  costBasisLabel,
  countCostBasisRows,
  collectPricingDrift,
  hasPricingDrift,
  renderPricingDriftLines,
  summarizeCostBasis,
  unpricedCaveat,
  type PricingDriftReport,
} from "./cost-basis.js";
import { renderItem } from "../recap/templates.js";
import { dayWindowInTz } from "../recap/index.js";
import { getTicketCostReport } from "../ticketing/index.js";

export type Preset = "day" | "week" | "month" | "all";

export interface DateRangeOpts {
  period?: Preset;
  since?: string;
  until?: string;
}

export interface ReportOptions extends DateRangeOpts {
  projectPath?: string;
  repoUrl?: string;
  accountUuid?: string;
  entrypoint?: string;
  tag?: string;
  /**
   * Ticket key. Two consumers, one meaning: `printTicketReport`
   * (`report --ticket PROJ-123`), and — since the domain views' local filters —
   * `buildDashboard`, which narrows both halves of the store filter to sessions
   * attributed to this key.
   */
  ticket?: string;
  /**
   * Fine task class (schema V21) to narrow to, e.g. `"debug"`. Like `ticket`,
   * applied to BOTH halves of the store filter; unclassified sessions match
   * nothing, which is deliberate — folding them into a class would fabricate
   * attribution (see `taskClassPredicate` in store/index.ts).
   */
  taskClass?: string;
  timezone?: string;
  includeCI?: boolean;
  /** Include sessions whose source JSONL was rotated away (source_deleted=1).
   *  Undefined lets buildDashboard apply its default (true — see the `rows`
   *  query), so cost/session aggregates reconcile with the message-scoped
   *  headline. Explicit callers still win. */
  includeDeleted?: boolean;
  /** Monthly plan fee in USD for ROI calculations (0 = disabled). */
  planFee?: number;
  /** Plan type string (e.g. "pro", "max_5x") used as fallback when telemetry subscription_type is absent. */
  planType?: string;
  /** Per-account subscription fees (keyed by account_uuid) for fee attribution. */
  accountFees?: import("../config.js").Config["accountFees"];
  /** Validated `backends` config (see `backendConfigs`), for the `byBackend` estimate. */
  backends?: Readonly<Record<string, import("../config.js").BackendConfig>>;
}

export function formatEntrypoint(ep: string): string {
  if (ep === "claude") return "cli";
  if (ep === "claude-vscode") return "vscode";
  return ep;
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(0)}K`;
  return String(n);
}

export function formatDuration(ms: number): string {
  const totalMinutes = Math.floor(ms / 60_000);
  if (totalMinutes < 1) return "< 1m";
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes}m`;
  return `${hours}h ${String(minutes).padStart(2, "0")}m`;
}

export function formatBytes(n: number): string {
  if (n >= 1_073_741_824) return `${(n / 1_073_741_824).toFixed(1)} GB`;
  if (n >= 1_048_576) return `${(n / 1_048_576).toFixed(1)} MB`;
  if (n >= 1_024) return `${(n / 1_024).toFixed(0)} KB`;
  return `${n} B`;
}

/**
 * Returns the UTC epoch ms for midnight at the start of the given calendar date
 * (year/month/day) in the specified IANA timezone.
 *
 * Uses a reference point at UTC noon to derive the timezone's UTC offset on
 * that date (handles DST and sub-hour offsets like IST +5:30).
 */
function tzMidnight(year: number, month: number, day: number, tz: string): number {
  // noon UTC on that calendar date — safely within the day for any timezone
  const refUtc = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  // Represent that UTC moment as a local wall-clock time in the target tz
  const localStr = refUtc.toLocaleString("en-US", {
    timeZone: tz,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hour12: false,
  });
  // Parse "MM/DD/YYYY, HH:MM:SS" back as if it were UTC to get the offset
  const [datePart, timePart] = localStr.split(", ");
  const [mo, da, yr] = datePart!.split("/").map(Number);
  const [hr, mn, sc] = timePart!.split(":").map(Number);
  const localAsUtc = Date.UTC(yr!, mo! - 1, da!, hr!, mn!, sc!);
  const offsetMs = refUtc.getTime() - localAsUtc; // positive = tz ahead of UTC
  return Date.UTC(year, month - 1, day, 0, 0, 0) + offsetMs;
}

export function periodStart(period: string | undefined, tz: string): number {
  const now = new Date();
  const dateFmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const [year, month, day] = dateFmt.format(now).split("-").map(Number) as [number, number, number];

  if (period === "day") {
    return tzMidnight(year, month, day, tz);
  }
  if (period === "week") {
    // Day of week (0=Sun) in the target timezone
    const dowFmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" });
    const dow = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(dowFmt.format(now));
    // Subtract dow days to reach Sunday; format in tz to get the correct calendar date
    const sunday = new Date(now.getTime() - dow * 86_400_000);
    const [wy, wm, wd] = dateFmt.format(sunday).split("-").map(Number) as [number, number, number];
    return tzMidnight(wy, wm, wd, tz);
  }
  if (period === "month") {
    return tzMidnight(year, month, 1, tz);
  }
  return 0;
}

/**
 * Resolve a {@link DateRangeOpts} (either a preset `period` or an explicit
 * `since`/`until` pair) into a concrete `[since, until]` epoch-ms window.
 *
 * - `since`/`until` (both required together) take precedence over `period`.
 *   Each is a `YYYY-MM-DD` date string, inclusive, interpreted in `tz`.
 * - A future `until` is clamped to `Date.now()`, not rejected.
 * - Malformed dates (e.g. `2026-02-30`, which `Date`-based arithmetic
 *   silently normalizes to a different calendar date) are rejected via a
 *   round-trip check against each date's own calendar-day start.
 */
export function periodRange(opts: DateRangeOpts, tz: string): { since: number; until: number } {
  if (opts.since || opts.until) {
    if (!opts.since || !opts.until) {
      throw new RangeError("since and until must be provided together");
    }
    if (!isRoundTripYmd(opts.since, tz)) {
      throw new RangeError(`since (${opts.since}) is not a valid calendar date`);
    }
    if (!isRoundTripYmd(opts.until, tz)) {
      throw new RangeError(`until (${opts.until}) is not a valid calendar date`);
    }
    const start = dayWindowInTz(opts.since, tz).startMs;
    const end = dayWindowInTz(opts.until, tz).endMs;
    if (start >= end) {
      throw new RangeError(`since (${opts.since}) must be before until (${opts.until})`);
    }
    return { since: start, until: Math.min(end, Date.now()) };
  }
  const since = periodStart(opts.period, tz);
  return { since, until: Date.now() };
}

/**
 * True if `dateYmd` (a `YYYY-MM-DD` string) round-trips through
 * {@link dayWindowInTz}'s calendar-day-start computation — i.e. formatting
 * that day's start back into `YYYY-MM-DD` in `tz` yields the same string.
 * Catches malformed dates like `2026-02-30`, which JS `Date` arithmetic
 * silently normalizes (to `2026-03-02`) rather than rejecting.
 */
function isRoundTripYmd(dateYmd: string, tz: string): boolean {
  const { startMs } = dayWindowInTz(dateYmd, tz);
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return fmt.format(new Date(startMs)) === dateYmd;
}

type Totals = { sessions: number; input: number; output: number; prompts: number };

/**
 * The cost-basis disclosure line under a cost total. Prints nothing for a
 * clean window — `costBasisLabel` returns null then — so the line only ever
 * appears when there is something to disclose.
 */
function printCostBasisLine(label: string | null): void {
  if (label === null) return;
  console.log(`${t("cli:costBasis.label").padEnd(9)}: ${label}`);
}

function makeTotals(): Totals {
  return { sessions: 0, input: 0, output: 0, prompts: 0 };
}

function addRow(totals: Totals, row: SessionRow): void {
  totals.sessions++;
  totals.input += row.input_tokens;
  totals.output += row.output_tokens;
  totals.prompts += row.prompt_count;
}

function printTable(
  title: string,
  entries: Array<[string, Totals]>,
  labelWidth: number = 40
): void {
  console.log(`\n\u2500\u2500\u2500 ${title} \u2500\u2500\u2500\n`);
  const header = `${"".padEnd(labelWidth)}  ${t("cli:report.tableHeaderSess").padStart(5)}  ${t("common:metrics.prompts").padStart(7)}  ${t("common:metrics.input").padStart(8)}  ${t("common:metrics.output").padStart(8)}`;
  console.log(header);
  console.log("\u2500".repeat(header.length));
  for (const [label, tot] of entries) {
    const name = label.length > labelWidth ? "\u2026" + label.slice(-(labelWidth - 1)) : label;
    console.log(
      `${name.padEnd(labelWidth)}  ${String(tot.sessions).padStart(5)}  ${String(tot.prompts).padStart(7)}  ${formatTokens(tot.input).padStart(8)}  ${formatTokens(tot.output).padStart(8)}`
    );
  }
}

// ── Temporal Trends ─────────────────────────────────────────────────────────

export interface TrendBucket {
  label: string;      // "Mon Mar 3", "Feb 24 – Mar 2", "Feb 2026"
  startMs: number;
  endMs: number;
}

/**
 * Pick a bucket granularity from a range's width, for ranges where the
 * granularity isn't dictated by a fixed preset (custom ranges, and the
 * `"all"` / `"custom"` period paths).
 * - ≤ 9 days   → daily buckets
 * - ≤ 62 days  → weekly buckets
 * - otherwise  → monthly buckets
 */
function pickGranularity(rangeStart: number, rangeEnd: number): "day" | "week" | "month" {
  const days = (rangeEnd - rangeStart) / 86_400_000;
  if (days <= 9) return "day";
  if (days <= 62) return "week";
  return "month";
}

/**
 * Build time buckets for trend display.
 * - week  → 7 daily buckets
 * - month → weekly buckets (Mon–Sun weeks, 4-5 rows)
 * - day   → daily buckets (single day)
 * - other (e.g. "all", "custom") → granularity picked from range width via
 *   {@link pickGranularity}
 */
export function buildBuckets(period: string, tz: string, rangeStart: number, rangeEnd: number): TrendBucket[] {
  const buckets: TrendBucket[] = [];
  const granularity = period === "week"
    ? "day"
    : period === "month"
      ? "week"
      : period === "day"
        ? "day"
        : pickGranularity(rangeStart, rangeEnd);

  if (granularity === "day") {
    // Daily buckets covering the full range (7 for the "week" preset; for
    // "day"/custom/"all" ranges the bucket count follows the range width).
    const dayFmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      weekday: "short",
      month: "short",
      day: "numeric",
    });
    const dayCount = period === "week" ? 7 : Math.max(1, Math.ceil((rangeEnd - rangeStart) / 86_400_000));
    let cursor = rangeStart;
    for (let i = 0; i < dayCount; i++) {
      const dayStart = cursor;
      const dayEnd = dayStart + 24 * 60 * 60 * 1000;
      buckets.push({
        label: dayFmt.format(new Date(dayStart)),
        startMs: dayStart,
        endMs: dayEnd,
      });
      cursor = dayEnd;
    }
  } else if (granularity === "week") {
    // Weekly buckets (Mon–Sun), covering the full month
    const dateFmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      month: "short",
      day: "numeric",
    });
    // Find the Monday on or before rangeStart
    let cursor = rangeStart;
    // Walk through in week increments
    while (cursor < rangeEnd) {
      const weekStart = cursor;
      const weekEnd = Math.min(weekStart + 7 * 24 * 60 * 60 * 1000, rangeEnd);
      const lastDay = weekEnd - 24 * 60 * 60 * 1000; // last day in the week
      const label = `${dateFmt.format(new Date(weekStart))} \u2013 ${dateFmt.format(new Date(lastDay))}`;
      buckets.push({ label, startMs: weekStart, endMs: weekEnd });
      cursor = weekEnd;
    }
  } else {
    // "all" → monthly buckets
    const monthFmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      month: "short",
      year: "numeric",
    });
    // Parse rangeStart into year/month in the target timezone
    const startParts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" })
      .format(new Date(rangeStart)).split("-").map(Number);
    const endParts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" })
      .format(new Date(rangeEnd - 1)).split("-").map(Number);

    let year = startParts[0]!;
    let month = startParts[1]!;
    const endYear = endParts[0]!;
    const endMonth = endParts[1]!;

    while (year < endYear || (year === endYear && month <= endMonth)) {
      const monthStart = new Date(`${year}-${String(month).padStart(2, "0")}-01T00:00:00Z`).getTime();
      const nextMonth = month === 12 ? 1 : month + 1;
      const nextYear = month === 12 ? year + 1 : year;
      const monthEnd = new Date(`${nextYear}-${String(nextMonth).padStart(2, "0")}-01T00:00:00Z`).getTime();
      buckets.push({
        label: monthFmt.format(new Date(monthStart)),
        startMs: monthStart,
        endMs: monthEnd,
      });
      year = nextYear;
      month = nextMonth;
    }
  }

  return buckets;
}

export function printTrend(store: Store, opts: ReportOptions = {}): void {
  const tz = opts.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const isCustomRange = Boolean(opts.since && opts.until);
  // A custom since/until range has no fixed preset bucket shape — buildBuckets
  // falls through to pickGranularity(range width) for any period other than
  // the fixed "week"/"month"/"day" presets, so "custom" routes it there.
  const period = isCustomRange ? "custom" : (opts.period ?? "month");
  const { since, until } = periodRange({ period: opts.period ?? "month", since: opts.since, until: opts.until }, tz);

  const rows = store.getSessions({
    projectPath: opts.projectPath,
    repoUrl: opts.repoUrl,
    accountUuid: opts.accountUuid,
    entrypoint: opts.entrypoint,
    tag: opts.tag,
    since: since > 0 ? since : undefined,
    // Only bound `until` for an explicit custom range — a preset's `until`
    // is Date.now() computed moments ago and is a strict upper bound in the
    // store query, so threading it unconditionally would flakily exclude a
    // session inserted in the same millisecond. Presets stay unbounded/"now"
    // exactly as before.
    until: isCustomRange ? until : undefined,
    includeCI: opts.includeCI ?? false,
  });

  if (rows.length === 0) {
    console.log(t("cli:report.noSessions"));
    return;
  }

  const rangeStart = since > 0 ? since : Math.min(...rows.map(r => r.first_timestamp ?? Infinity));
  const rangeEnd = until;

  const buckets = buildBuckets(period, tz, rangeStart, rangeEnd);

  // Initialize totals per bucket
  const bucketTotals = new Map<TrendBucket, Totals>();
  for (const b of buckets) {
    bucketTotals.set(b, makeTotals());
  }

  // Assign sessions to buckets
  for (const row of rows) {
    const ts = row.first_timestamp;
    if (ts == null) continue;
    const bucket = buckets.find(b => ts >= b.startMs && ts < b.endMs);
    if (bucket) {
      addRow(bucketTotals.get(bucket)!, row);
    }
  }

  // Compute grand totals
  const grandTotal = makeTotals();
  for (const tot of bucketTotals.values()) {
    grandTotal.sessions += tot.sessions;
    grandTotal.input += tot.input;
    grandTotal.output += tot.output;
    grandTotal.prompts += tot.prompts;
  }

  // Determine label column header
  const columnLabel = period === "week"
    ? t("cli:report.trendColumnDay")
    : period === "month"
      ? t("cli:report.trendColumnWeek")
      : t("cli:report.trendColumnMonth");
  const periodLabel = isCustomRange
    ? `${opts.since} – ${opts.until}`
    : period === "week"
      ? t("cli:report.trendPeriodWeekly")
      : period === "month"
        ? t("cli:report.trendPeriodMonthly")
        : t("cli:report.trendPeriodAllTime");

  console.log(`\n\u2500\u2500\u2500 ${t("cli:report.titleTrend", { period: periodLabel, timezone: tz })} \u2500\u2500\u2500\n`);

  // Find max label width
  const labelWidth = Math.max(columnLabel.length, ...buckets.map(b => b.label.length), 5);

  const header = `${columnLabel.padEnd(labelWidth)}  ${t("common:metrics.sessions").padStart(8)}  ${t("common:metrics.prompts").padStart(7)}  ${t("common:metrics.input").padStart(8)}  ${t("common:metrics.output").padStart(8)}`;
  console.log(header);
  console.log("\u2500".repeat(header.length));

  for (const bucket of buckets) {
    const tot = bucketTotals.get(bucket)!;
    console.log(
      `${bucket.label.padEnd(labelWidth)}  ${String(tot.sessions).padStart(8)}  ${String(tot.prompts).padStart(7)}  ${formatTokens(tot.input).padStart(8)}  ${formatTokens(tot.output).padStart(8)}`
    );
  }

  console.log("\u2500".repeat(header.length));
  console.log(
    `${t("cli:report.tableTotal").padEnd(labelWidth)}  ${String(grandTotal.sessions).padStart(8)}  ${String(grandTotal.prompts).padStart(7)}  ${formatTokens(grandTotal.input).padStart(8)}  ${formatTokens(grandTotal.output).padStart(8)}`
  );
  console.log();
}

export function printSummary(store: Store, opts: ReportOptions = {}): void {
  const tz = opts.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const isCustomRange = Boolean(opts.since && opts.until);
  const { since, until } = periodRange({ period: opts.period, since: opts.since, until: opts.until }, tz);

  const rows = store.getSessions({
    projectPath: opts.projectPath,
    repoUrl: opts.repoUrl,
    accountUuid: opts.accountUuid,
    entrypoint: opts.entrypoint,
    tag: opts.tag,
    since: since > 0 ? since : undefined,
    // See printTrend's comment on the same guard: only bound `until` for an
    // explicit custom range, to avoid a same-millisecond race excluding a
    // just-inserted session under the preset "now" path.
    until: isCustomRange ? until : undefined,
    includeCI: opts.includeCI ?? false,
  });

  if (rows.length === 0) {
    console.log(t("cli:report.noSessionsFiltered"));
    return;
  }

  // Aggregate totals
  let totalPrompts = 0;
  let totalInput = 0;
  let totalOutput = 0;
  let totalCacheRead = 0;
  let totalCacheCreate = 0;
  let totalDurationMs = 0;
  const projectTotals = new Map<string, Totals>();
  const repoTotals = new Map<string, Totals>();
  const accountTotals = new Map<string, Totals>();
  const modelCounts = new Map<string, number>();
  const toolCounts = new Map<string, number>();
  const entrypointCounts = new Map<string, number>();

  for (const row of rows) {
    totalPrompts += row.prompt_count;
    totalInput += row.input_tokens;
    totalOutput += row.output_tokens;
    totalCacheRead += row.cache_read_tokens;
    totalCacheCreate += row.cache_creation_tokens;
    if (row.first_timestamp != null && row.last_timestamp != null) {
      totalDurationMs += row.last_timestamp - row.first_timestamp;
    }

    const pt = projectTotals.get(row.project_path) ?? makeTotals();
    addRow(pt, row);
    projectTotals.set(row.project_path, pt);

    const repoKey = row.repo_url ?? "(no remote)";
    const rt = repoTotals.get(repoKey) ?? makeTotals();
    addRow(rt, row);
    repoTotals.set(repoKey, rt);

    const acctKey = row.account_uuid
      ? `${row.account_uuid.slice(0, 8)}\u2026 (${row.subscription_type ?? "unknown"})`
      : "(no account data)";
    const at = accountTotals.get(acctKey) ?? makeTotals();
    addRow(at, row);
    accountTotals.set(acctKey, at);

    const ep = row.entrypoint ?? "unknown";
    entrypointCounts.set(ep, (entrypointCounts.get(ep) ?? 0) + 1);

    const models: string[] = JSON.parse(row.models) as string[];
    for (const m of models) modelCounts.set(m, (modelCounts.get(m) ?? 0) + 1);

    const tools: Array<{ name: string; count: number }> = JSON.parse(row.tool_use_counts) as Array<{ name: string; count: number }>;
    for (const tool of tools) toolCounts.set(tool.name, (toolCounts.get(tool.name) ?? 0) + tool.count);
  }

  const totalLogicalInput = totalInput + totalCacheCreate + totalCacheRead;
  const cacheEfficiency = totalLogicalInput > 0
    ? ((totalCacheRead / totalLogicalInput) * 100).toFixed(1)
    : "0.0";

  const periodLabel = opts.since && opts.until
    ? `${opts.since} \u2013 ${opts.until} (${tz})`
    : opts.period
      ? `${opts.period} (${tz})`
      : t("common:periods.allTime");

  console.log(`\n\u2500\u2500\u2500 ${t("cli:report.titleSummary", { period: periodLabel })} \u2500\u2500\u2500\n`);
  const durationSuffix = totalDurationMs > 0 ? ` (${formatDuration(totalDurationMs)} ${t("cli:report.tableTotal").toLowerCase()})` : "";
  console.log(`${t("cli:report.labelSessions").padEnd(9)}: ${rows.length}${durationSuffix}`);
  console.log(`${t("cli:report.labelPrompts").padEnd(9)}: ${totalPrompts}`);
  console.log(`${t("cli:report.labelInput").padEnd(9)}: ${formatTokens(totalInput)}`);
  console.log(`${t("cli:report.labelOutput").padEnd(9)}: ${formatTokens(totalOutput)}`);
  console.log(`${t("cli:report.labelCache").padEnd(9)}: ${t("cli:report.cacheDetail", { read: formatTokens(totalCacheRead), created: formatTokens(totalCacheCreate), efficiency: cacheEfficiency })}`);

  // Cost estimation from per-message model data
  const msgFilter = {
    projectPath: opts.projectPath,
    repoUrl: opts.repoUrl,
    since: since > 0 ? since : undefined,
    until: isCustomRange ? until : undefined,
  };
  const messageTotals = foldTotalsByModel(store.getMessageTotals(msgFilter));
  let totalCost = 0;
  let unknownTokens = 0;
  for (const mt of messageTotals) {
    const result = estimateCost(
      mt.model,
      mt.input_tokens,
      mt.output_tokens,
      mt.cache_read_tokens,
      mt.cache_creation_tokens,
      undefined,
      {
        ephemeral5mCacheTokens: mt.ephemeral_5m_cache_tokens,
        ephemeral1hCacheTokens: mt.ephemeral_1h_cache_tokens,
      },
      groupCostOpts(mt),
    );
    if (result.known) {
      totalCost += result.cost;
    } else {
      unknownTokens += mt.input_tokens + mt.output_tokens + mt.cache_read_tokens + mt.cache_creation_tokens;
    }
  }
  let costLine = `${t("cli:report.labelCost").padEnd(9)}: ${t("cli:report.costLine", { cost: formatCost(totalCost) })}`;
  if (unknownTokens > 0) {
    // WHICH ids went unpriced, not just how many tokens: since the pricing
    // module refuses point-release ids rather than inheriting a predecessor's
    // rates, an unpriced id is a fixable gap, and the reader needs its name.
    costLine += ` ${unpricedCaveat(collectPricingDrift(messageTotals), t, formatTokens) ?? t("cli:report.costUnknown", { tokens: formatTokens(unknownTokens) })}`;
  }
  console.log(costLine);
  printCostBasisLine(costBasisLabel(costBasisFor(store, msgFilter), t));
  // A total read from the hourly rollup prices fast-mode messages at the standard
  // rate (the rollup has no `speed` key); say how many, so the figure reads as a floor.
  const fastModeUnpriced = store.getFastModeUnpriced(msgFilter);
  if (fastModeUnpriced !== null) {
    console.log(`${t("cli:report.labelCost").padEnd(9)}: ${t("cli:report.fastModeUnpriced", { count: fastModeUnpriced })}`);
  }
  for (const line of renderBackendEstimateLines(backendBreakdownFor(store, msgFilter, opts.backends), t)) console.log(line);

  // Plan ROI — only shown when a plan fee is configured
  const planFee = opts.planFee ?? 0;
  if (planFee > 0) {
    const multiplier = totalCost / planFee;
    console.log(`${t("cli:report.labelPlanROI").padEnd(9)}: ${t("cli:report.planROI", { planFee: formatCost(planFee), multiplier: multiplier.toFixed(1) })}`);
    if (totalPrompts > 0) {
      console.log(`${"".padEnd(9)}: ${t("cli:report.planPerUnit", { costPerPrompt: formatCost(planFee / totalPrompts), costPerSession: formatCost(planFee / rows.length) })}`);
    }
  }

  // Velocity metrics — computed from sessions with active_duration_ms
  let totalActiveDurationMs = 0;
  let sessionsWithDuration = 0;
  for (const row of rows) {
    if (row.active_duration_ms != null && row.active_duration_ms > 0) {
      totalActiveDurationMs += row.active_duration_ms;
      sessionsWithDuration++;
    }
  }
  if (totalActiveDurationMs > 0 && totalPrompts > 0) {
    const totalActiveMin = totalActiveDurationMs / 60_000;
    const totalTokens = totalInput + totalOutput;
    const tokPerMin = Math.round(totalTokens / totalActiveMin);
    const promptsPerHour = ((totalPrompts / totalActiveDurationMs) * 3_600_000).toFixed(1);
    const outputPerPrompt = Math.round(totalOutput / totalPrompts);
    console.log(`${t("cli:report.labelVelocity").padEnd(9)}: ${t("cli:report.velocityDetail", { tokPerMin: formatTokens(tokPerMin), promptsPerHr: promptsPerHour, outputPerPrompt: formatTokens(outputPerPrompt) })}`);
  }

  // Throttle events across all sessions
  const totalThrottleEvents = rows.reduce((sum, r) => sum + (r.throttle_events ?? 0), 0);
  if (totalThrottleEvents > 0) {
    console.log(`${t("cli:report.labelThrottled").padEnd(9)}: ${t("cli:report.throttleDetail", { count: totalThrottleEvents })}`);
  }

  if (modelCounts.size > 0) {
    const models = Array.from(modelCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([m, c]) => `${m} (${c})`)
      .join(", ");
    console.log(`${t("cli:report.labelModels").padEnd(9)}: ${models}`);
  }

  if (entrypointCounts.size > 0) {
    const sources = Array.from(entrypointCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([ep, c]) => `${formatEntrypoint(ep)} (${c})`)
      .join(", ");
    console.log(`${t("cli:report.labelSource").padEnd(9)}: ${sources}`);
  }

  if (toolCounts.size > 0) {
    const topTools = Array.from(toolCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([toolName, c]) => `${toolName}:${c}`)
      .join("  ");
    console.log(`${t("cli:report.labelTopTools").padEnd(9)}: ${topTools}`);
  }

  const sessionIds = rows.map(r => r.session_id);
  const stopReasons = store.getStopReasonCounts(sessionIds);
  if (stopReasons.size > 0) {
    const stops = Array.from(stopReasons.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([reason, count]) => `${reason}:${count}`)
      .join("  ");
    console.log(`${t("cli:report.labelStops").padEnd(9)}: ${stops}`);
    const maxTokensCount = stopReasons.get("max_tokens") ?? 0;
    if (maxTokensCount > 0) {
      console.log(`  ${t("cli:report.maxTokensWarning", { count: maxTokensCount })}`);
    }
  }

  // Thinking blocks summary
  let totalThinkingBlocks = 0;
  let sessionsWithThinking = 0;
  for (const row of rows) {
    totalThinkingBlocks += row.thinking_blocks;
    if (row.thinking_blocks > 0) sessionsWithThinking++;
  }
  if (totalThinkingBlocks > 0) {
    const totalResponses = rows.reduce((sum, r) => sum + r.assistant_message_count, 0);
    const pct = totalResponses > 0
      ? ((sessionsWithThinking / rows.length) * 100).toFixed(0)
      : "0";
    console.log(`${t("cli:report.labelThinking").padEnd(9)}: ${t("cli:report.thinkingDetail", { blocks: totalThinkingBlocks, percent: pct })}`);
  }

  // By Account: shown when there are multiple accounts and no account filter is active
  if (!opts.accountUuid && accountTotals.size > 1) {
    const sorted = Array.from(accountTotals.entries()).sort((a, b) => b[1].input - a[1].input);
    printTable(t("cli:report.titleByAccount"), sorted, 50);
  }

  // By Repo: shown when there are multiple repos and no repo filter is active
  if (!opts.repoUrl && repoTotals.size > 1) {
    const sorted = Array.from(repoTotals.entries()).sort((a, b) => b[1].input - a[1].input);
    printTable(t("cli:report.titleByRepo"), sorted, 50);
  }

  // By Project: shown when there are multiple projects and no project filter is active
  if (!opts.projectPath && projectTotals.size > 1) {
    const sorted = Array.from(projectTotals.entries()).sort((a, b) => b[1].input - a[1].input);
    printTable(t("cli:report.titleByProject"), sorted, 40);
  }

  console.log();
}

// ── Token Spending Breakdown ──────────────────────────────────────────────

export interface SpendingOptions extends ReportOptions {
  top?: number;
  sort?: "cost" | "tokens" | "prompts";
  json?: boolean;
  model?: string;
}

export function printSpendingReport(store: Store, opts: SpendingOptions = {}): void {
  const tz = opts.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const isCustomRange = Boolean(opts.since && opts.until);
  const { since, until } = periodRange({ period: opts.period ?? "day", since: opts.since, until: opts.until }, tz);
  const top = opts.top ?? 5;

  const report = store.getSpendingReport({
    projectPath: opts.projectPath,
    repoUrl: opts.repoUrl,
    accountUuid: opts.accountUuid,
    since: since > 0 ? since : undefined,
    // See printTrend's comment on the same guard: only bound `until` for an
    // explicit custom range, to avoid a same-millisecond race excluding a
    // just-inserted session under the preset "now" path.
    until: isCustomRange ? until : undefined,
    limit: Math.max(top, 20), // fetch enough for tool/anomaly analysis
  });

  if (report.topSessions.length === 0) {
    console.log(t("cli:report.noSessionsFiltered"));
    return;
  }

  // JSON output mode
  if (opts.json) {
    const toolCosts = attributeToolCosts(report.topMessages);
    const mcpServers = groupByMcpServer(toolCosts);
    const anomalies = detectAnomalies(report.topMessages);
    console.log(JSON.stringify({
      ...report,
      toolCosts,
      mcpServers,
      anomalies: anomalies.map(a => ({
        uuid: a.message.uuid,
        model: a.message.model,
        totalTokens: a.totalTokens,
        timesAvg: Math.round(a.timesAvg * 10) / 10,
        promptPreview: a.message.prompt_text?.slice(0, 120) ?? null,
      })),
    }, null, 2));
    return;
  }

  const periodLabel = opts.since && opts.until
    ? `${opts.since} – ${opts.until}`
    : opts.period === "day" ? "Today" : opts.period ?? "day";
  const dateStr = new Date().toLocaleDateString("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
  console.log(`\n\u2500\u2500\u2500 ${t("cli:report.spendingTitle", { period: periodLabel, date: dateStr })} \u2500\u2500\u2500\n`);

  // 1. Total cost by model
  let grandTotal = 0;
  const modelCosts: Array<{ model: string; cost: number; input: number; output: number }> = [];
  for (const row of report.byModel) {
    if (opts.model && !row.model.startsWith(opts.model)) continue;
    const { cost } = estimateCost(row.model, row.input_tokens, row.output_tokens, row.cache_read_tokens, row.cache_creation_tokens, undefined, {
      ephemeral5mCacheTokens: row.ephemeral_5m_cache_tokens,
      ephemeral1hCacheTokens: row.ephemeral_1h_cache_tokens,
    }, groupCostOpts(row));
    grandTotal += cost;
    // byModel carries one row per (model, long-context tier); show one line per model.
    const existing = modelCosts.find((mc) => mc.model === row.model);
    if (existing) {
      existing.cost += cost;
      existing.input += row.input_tokens;
      existing.output += row.output_tokens;
    } else {
      modelCosts.push({ model: row.model, cost, input: row.input_tokens, output: row.output_tokens });
    }
  }
  modelCosts.sort((a, b) => b.cost - a.cost);

  const spendingCaveat = unpricedCaveat(collectPricingDrift(report.byModel), t, formatTokens);
  console.log(`${t("cli:report.spendingTotalCost")}: ${formatCost(grandTotal)}${spendingCaveat ? ` ${spendingCaveat}` : ""}`);
  if (report.fastModeUnpriced !== null) {
    console.log(`${t("cli:report.spendingTotalCost")}: ${t("cli:report.fastModeUnpriced", { count: report.fastModeUnpriced })}`);
  }
  printCostBasisLine(
    costBasisLabel(
      costBasisFor(store, {
        projectPath: opts.projectPath,
        repoUrl: opts.repoUrl,
        since: since > 0 ? since : undefined,
        until: isCustomRange ? until : undefined,
      }),
      t,
    ),
  );
  for (const mc of modelCosts) {
    const pct = grandTotal > 0 ? ((mc.cost / grandTotal) * 100).toFixed(1) : "0.0";
    const name = mc.model.replace(/^claude-/, "").replace(/-\d+$/, m => m);
    console.log(`  ${name.padEnd(14)} ${formatCost(mc.cost).padStart(8)} (${pct}%)  \u2014 ${formatTokens(mc.input)} input, ${formatTokens(mc.output)} output`);
  }

  // 2. Top sessions by cost
  console.log(`\n${t("cli:report.spendingTopSessions")}:`);
  const sessionMsgTotals = store.getMessageTotalsBySession(report.topSessions.map(s => s.session_id));
  const sessionCostMap = new Map<string, number>();
  for (const mt of sessionMsgTotals) {
    const { cost } = estimateCost(mt.model, mt.input_tokens, mt.output_tokens, mt.cache_read_tokens, mt.cache_creation_tokens, undefined, {
      ephemeral5mCacheTokens: mt.ephemeral_5m_cache_tokens,
      ephemeral1hCacheTokens: mt.ephemeral_1h_cache_tokens,
    }, groupCostOpts(mt));
    sessionCostMap.set(mt.session_id, (sessionCostMap.get(mt.session_id) ?? 0) + cost);
  }

  const sortedSessions = [...report.topSessions]
    .map(s => ({ session: s, cost: sessionCostMap.get(s.session_id) ?? 0 }))
    .sort((a, b) => {
      if (opts.sort === "tokens") return (b.session.input_tokens + b.session.output_tokens) - (a.session.input_tokens + a.session.output_tokens);
      if (opts.sort === "prompts") return b.session.prompt_count - a.session.prompt_count;
      return b.cost - a.cost;
    })
    .slice(0, top);

  for (let i = 0; i < sortedSessions.length; i++) {
    const { session: s, cost } = sortedSessions[i]!;
    const project = s.project_path.split("/").pop() ?? s.project_path;
    const dur = s.active_duration_ms ?? (s.last_timestamp && s.first_timestamp ? s.last_timestamp - s.first_timestamp : 0);
    const durStr = dur > 0 ? formatDuration(dur) : "";
    const models: string[] = JSON.parse(s.models) as string[];
    const modelShort = models[0]?.replace("claude-", "").replace(/-\d+-\d+$/, "") ?? "";
    console.log(`  #${i + 1}  ${formatCost(cost).padStart(7)}  ${project.padEnd(20).slice(0, 20)} (${s.prompt_count} prompts${durStr ? ", " + durStr : ""})  ${modelShort}`);
  }

  // 3. Top tools by cost
  const toolCosts = attributeToolCosts(report.topMessages);
  if (toolCosts.length > 0) {
    console.log(`\n${t("cli:report.spendingTopTools")}:`);
    for (const tc of toolCosts.slice(0, top)) {
      const label = tc.isMcp ? tc.tool : tc.tool;
      console.log(`  ${label.padEnd(30).slice(0, 30)} ${formatCost(tc.estimatedCost).padStart(7)} (${tc.invocationCount.toLocaleString()} calls)`);
    }
  }

  // 4. MCP server card
  const mcpServers = groupByMcpServer(toolCosts);
  if (mcpServers.length > 0) {
    console.log(`\n${t("cli:report.spendingMcpServers")}:`);
    for (const s of mcpServers) {
      console.log(`  ${s.server.padEnd(20).slice(0, 20)} ${formatCost(s.estimatedCost).padStart(7)}  (${s.totalCalls} calls, avg ${formatTokens(s.avgTokensPerCall)} tokens/call)`);
    }
  }

  // 5. Expensive prompts (anomalies)
  const anomalies = detectAnomalies(report.topMessages);
  if (anomalies.length > 0) {
    console.log(`\n${t("cli:report.spendingAnomalies")}:`);
    for (let i = 0; i < Math.min(anomalies.length, top); i++) {
      const a = anomalies[i]!;
      const preview = a.message.prompt_text?.slice(0, 60)?.replace(/\n/g, " ") ?? "(no prompt text)";
      const { cost } = estimateCost(
        a.message.model ?? "unknown",
        a.message.input_tokens, a.message.output_tokens,
        a.message.cache_read_tokens, a.message.cache_creation_tokens,
        undefined, undefined,
        rowCostOpts(a.message),
      );
      const modelShort = a.message.model?.replace("claude-", "") ?? "unknown";
      console.log(`  ${i + 1}. "${preview}${a.message.prompt_text && a.message.prompt_text.length > 60 ? "\u2026" : ""}"  \u2014 ${formatTokens(a.totalTokens)} tokens (${formatCost(cost)})  ${modelShort}`);
    }
  }

  // 6. Cache efficiency summary
  if (report.cacheEfficiency.length > 0) {
    let totalHits = 0, totalInput = 0;
    for (const ce of report.cacheEfficiency) {
      totalHits += ce.cache_hits;
      totalInput += ce.uncached_input;
    }
    const hitRate = (totalHits + totalInput) > 0
      ? ((totalHits / (totalHits + totalInput)) * 100).toFixed(1)
      : "0.0";
    // Estimate savings: cache reads are 10% of input cost, so saving is 90%
    let savedEstimate = 0;
    for (const ce of report.cacheEfficiency) {
      // Rough estimate: assume most common model for cache savings
      savedEstimate += (ce.cache_hits / 1_000_000) * 4.50; // avg saving of $4.50/M vs full input
    }
    console.log(`\n${t("cli:report.spendingCacheEfficiency")}: ${hitRate}% hit rate${savedEstimate > 0.01 ? ` (saved ~${formatCost(savedEstimate)})` : ""}`);
  }

  // 7. Subagent overhead
  if (report.subagentCosts.length > 0) {
    let totalSubagentTokens = 0, totalAgents = 0;
    for (const sc of report.subagentCosts) {
      totalSubagentTokens += sc.subagent_tokens;
      totalAgents += sc.subagent_count;
    }
    if (totalAgents > 0) {
      console.log(`${t("cli:report.spendingSubagents")}: ${formatTokens(totalSubagentTokens)} tokens across ${totalAgents} spawned agents`);
    }
  }

  console.log();
}

// ── Cost per successful task ─────────────────────────────────────────────────

export interface CostPerTaskPrintOptions {
  /** Emit the raw report as JSON instead of the formatted view. */
  json?: boolean;
  /**
   * Below this `observable / total` ratio, the success rate rests on too thin a
   * slice to trust: lead with `mean_cost_per_attempt` (which needs no outcome)
   * and warn. See doc/analysis/cost-per-successful-task/03-outcome-model.md §3.6.
   */
  coverageFloor?: number;
}

const DEFAULT_COVERAGE_FLOOR = 0.2;

function fmtPct(x: number): string {
  return `${(x * 100).toFixed(0)}%`;
}

/** Trim the `claude-` prefix and a trailing `-YYYYMMDD` date stamp for display. */
function shortModel(model: string): string {
  return model.replace(/^claude-/, "").replace(/-\d{8}$/, "");
}

/**
 * Print the cost-per-successful-task report. Pure formatting over an already
 * built {@link CostPerTaskReport} (the CLI command builds it via
 * `buildCostPerTaskReport`), mirroring `printDailyRecap`'s digest-in shape so
 * the heavy async build stays out of this function and out of coverage.
 */
export function printCostPerTask(
  report: CostPerTaskReport,
  out: NodeJS.WritableStream = process.stdout,
  opts: CostPerTaskPrintOptions = {},
): void {
  if (opts.json) {
    out.write(JSON.stringify(report, null, 2) + "\n");
    return;
  }

  const write = (line: string) => out.write(line + "\n");
  const floor = opts.coverageFloor ?? DEFAULT_COVERAGE_FLOOR;
  const na = t("cli:report.costPerTaskNa");

  write("");
  write(`─── ${t("cli:report.costPerTaskTitle", { period: report.period })} ───`);
  write("");

  if (report.tasksTotal === 0) {
    write(t("cli:report.costPerTaskNoTasks"));
    write("");
    return;
  }

  // Headline — below the coverage floor, lead loudly with the exact half.
  if (report.coverage < floor) {
    write(`⚠ ${t("cli:report.costPerTaskLowCoverageWarn", { coverage: fmtPct(report.coverage) })}`);
    write("");
    const mean = report.meanCostPerAttempt !== null ? formatCost(report.meanCostPerAttempt) : na;
    write(`${t("cli:report.costPerTaskMeanLead")}: ${mean}  (${report.observable} ${t("cli:report.costPerTaskObservableNoun")})`);
    if (report.costPerSuccessfulTask !== null) {
      write(`${t("cli:report.costPerTaskHeadline")}: ${formatCost(report.costPerSuccessfulTask)}  (${t("cli:report.costPerTaskUnreliable")})`);
    }
  } else {
    const headline = report.costPerSuccessfulTask !== null ? formatCost(report.costPerSuccessfulTask) : na;
    write(`${t("cli:report.costPerTaskHeadline")}: ${headline}`);
    if (report.meanCostPerAttempt !== null && report.successRate !== null) {
      write(`  = ${t("cli:report.costPerTaskDecomp", {
        mean: formatCost(report.meanCostPerAttempt),
        rate: fmtPct(report.successRate),
      })}`);
    }
  }
  write("");

  // Coverage / labelling line — tells the reader which tier the number rests on.
  write(
    `${t("cli:report.costPerTaskTasks")}: ` +
    `${report.tasksTotal} ${t("cli:report.costPerTaskTotalNoun")} · ` +
    `${report.observable} ${t("cli:report.costPerTaskObservableNoun")} (${fmtPct(report.coverage)} ${t("cli:report.costPerTaskCoverageNoun")}) · ` +
    `${report.labelledCount} ${t("cli:report.costPerTaskLabelledNoun")}`,
  );

  // Four-state outcome breakdown.
  write(
    `${t("cli:report.costPerTaskOutcomes")}: ` +
    `${report.successCount} ${t("cli:report.costPerTaskSuccess")} · ` +
    `${report.failedCount} ${t("cli:report.costPerTaskFailed")} · ` +
    `${report.inFlightCount} ${t("cli:report.costPerTaskInFlight")} · ` +
    `${report.unobservableCount} ${t("cli:report.costPerTaskUnobservable")}`,
  );

  // Per-model table (dominant-model assignment for the rate).
  if (report.byModel.length > 0) {
    write("");
    write(`${t("cli:report.costPerTaskByModel")}:`);
    for (const m of report.byModel) {
      const name = shortModel(m.model).padEnd(16).slice(0, 16);
      const cps = (m.costPerSuccessfulTask !== null
        ? `${formatCost(m.costPerSuccessfulTask)}/${t("cli:report.costPerTaskSuccessShort")}`
        : na).padStart(14);
      const rate = (m.successRate !== null
        ? `${fmtPct(m.successRate)} ${t("cli:report.costPerTaskSuccessShort")}`
        : t("cli:report.costPerTaskInsufficient", { min: MIN_OBSERVABLE_FOR_MODEL_RATE })).padEnd(18);
      write(`  ${name} ${cps}   ${rate} ${String(m.tasksObservable).padStart(4)} ${t("cli:report.costPerTaskObsShort")}   ${formatCost(m.costObservable).padStart(9)}`);
    }
  }

  // Per-(model, effort) table. Cells under the minimum sample print the same
  // "n/a (<N obs)" the per-model rows do, never a figure; `no effort` is its own row.
  if (report.byModelEffort && report.byModelEffort.cells.length > 0) {
    write("");
    write(`${t("cli:report.costPerTaskByModelEffort")}:`);
    for (const c of report.byModelEffort.cells) {
      const name = shortModel(c.model).padEnd(16).slice(0, 16);
      const effort = (c.effort ?? t("cli:report.costPerTaskNoEffort")).padEnd(10).slice(0, 10);
      const cps = (c.costPerSuccessfulTask !== null
        ? `${formatCost(c.costPerSuccessfulTask)}/${t("cli:report.costPerTaskSuccessShort")}`
        : na).padStart(14);
      const rate = (c.status === "ok" && c.successRate !== null
        ? `${fmtPct(c.successRate)} ${t("cli:report.costPerTaskSuccessShort")}`
        : t("cli:report.costPerTaskInsufficient", { min: report.byModelEffort.minObservable })).padEnd(18);
      write(`  ${name} ${effort} ${cps}   ${rate} ${String(c.tasksObservable).padStart(4)} ${t("cli:report.costPerTaskObsShort")}   ${formatCost(c.costByCellExact).padStart(9)}`);
    }
    write(t("cli:report.costPerTaskEffortCoverage", { share: fmtPct(report.byModelEffort.effortTaggedShare) }));
  }

  // ── Efficiency frontier (value-per-cost Phase 1) ──
  // Shown when the report carries an efficiency block with non-trivial data.
  // Human text for Lever.kind is rendered here from the enum (never in the
  // payload). Only the top 3 levers are printed (sorted by estSavingUsd desc).
  const eff = report.efficiency;
  if (eff && (eff.byArchetype.some((a) => !a.abstained) || eff.levers.length > 0)) {
    write("");
    write(`─── ${t("dashboard:costEfficiency.title")} ───`);
    if (eff.realisedCost <= 0) {
      // No archetype has a proven cheaper alternative — show the honest note
      // rather than a misleading all-zero comparison (review H1 / caption fix).
      write(`  ${t("dashboard:costEfficiency.insufficient")}`);
    } else {
      write(
        `  ${t("dashboard:costEfficiency.realised")} ${formatCost(eff.realisedCost).padStart(9)}` +
        `   ${t("dashboard:costEfficiency.frontier")} ${formatCost(eff.frontierCost).padStart(9)}` +
        `   ${t("dashboard:costEfficiency.recoverable")} ${formatCost(eff.recoverableWaste).padStart(9)}`,
      );
      if (eff.levers.length > 0) {
        write("");
        const topLevers = [...eff.levers]
          .sort((a, b) => (b.estSavingUsd ?? 0) - (a.estSavingUsd ?? 0))
          .slice(0, 3);
        for (const lv of topLevers) {
          const saving = lv.estSavingUsd != null ? `  (~${formatCost(lv.estSavingUsd)})` : "";
          write(`  > ${t(`dashboard:costEfficiency.leverKind.${lv.kind}`)}${saving}`);
        }
      }
    }
    write(`  ${t("dashboard:costEfficiency.basisNote")}`);
  }
  write("");
}

/**
 * `report --ticket PROJ-123` — cost/tokens/sessions/confidence for ONE ticket
 * key, plus the period's coverage line (02 §2.6).
 *
 * Every figure is rendered through the shared formatters
 * (`@claude-stats/core/insight`) — never a locally-formatted number, so this
 * output can never drift from the dashboard/pack/MCP tool rendering the same
 * underlying report (F6's anti-drift contract).
 */
export function printTicketReport(store: Store, opts: ReportOptions = {}, out: NodeJS.WritableStream = process.stdout): void {
  const write = (line: string) => out.write(line + "\n");
  const ticketKey = (opts.ticket ?? "").trim().toUpperCase();
  const tz = opts.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const isCustomRange = Boolean(opts.since && opts.until);
  const { since, until } = periodRange({ period: opts.period, since: opts.since, until: opts.until }, tz);

  const periodLabel = opts.since && opts.until
    ? `${opts.since} – ${opts.until} (${tz})`
    : opts.period
      ? `${opts.period} (${tz})`
      : t("common:periods.allTime");

  const report = getTicketCostReport(store, {
    since: since > 0 ? since : undefined,
    until: isCustomRange ? until : undefined,
    projectPath: opts.projectPath,
    repoUrl: opts.repoUrl,
    accountUuid: opts.accountUuid,
    includeCI: opts.includeCI,
  });

  write("");
  write(`─── ${t("cli:report.ticketTitle", { key: ticketKey, period: periodLabel })} ───`);
  write("");

  const row = report.tickets.find((tk) => tk.ticketKey === ticketKey);
  if (!row) {
    write(t("cli:report.ticketNotFound", { key: ticketKey }));
    write("");
    return;
  }

  write(`${t("cli:report.labelCost").padEnd(9)}: ${formatMoney(row.cost)}  (${confidenceLabel(row.confidence)})`);
  // Basis over exactly the rows this ticket's cost was summed from — the
  // `ticket` filter is the same predicate `getTicketCostReport` prices by.
  const basisLabel = costBasisLabel(
    costBasisFor(store, {
      since: since > 0 ? since : undefined,
      until: isCustomRange ? until : undefined,
      projectPath: opts.projectPath,
      repoUrl: opts.repoUrl,
      accountUuid: opts.accountUuid,
      includeCI: opts.includeCI,
      ticket: ticketKey,
    }),
    t,
  );
  if (basisLabel) write(`${t("cli:costBasis.label").padEnd(9)}: ${basisLabel}`);
  write(`${t("cli:report.labelSessions").padEnd(9)}: ${row.sessionCount}`);
  write(`${t("cli:report.ticketTokensLabel").padEnd(9)}: ${formatTokens(row.inputTokens)} in / ${formatTokens(row.outputTokens)} out`);
  write(`${t("cli:report.ticketSourcesLabel").padEnd(9)}: ${row.sources.join(", ")}`);
  write("");

  write(`─── ${t("cli:report.ticketCoverageTitle")} ───`);
  if (report.coverage.totalCost > 0) {
    write(
      t("cli:report.ticketCoverageLine", {
        attributed: formatMoney(report.coverage.attributedCost),
        total: formatMoney(report.coverage.totalCost),
        ratio: formatPercent(report.coverage.ratio),
      }),
    );
    const caveat = confidenceCaveat(t, report.coverage);
    if (caveat) write(caveat);
    if (report.coverage.ambiguousSessions > 0) {
      write(t("cli:report.ticketAmbiguousNote", { count: report.coverage.ambiguousSessions }));
    }
  } else {
    write(t("cli:report.ticketCoverageNone"));
  }
  write("");
}

function confidenceLabel(c: string): string {
  return t(`cli:report.confidence${c.charAt(0).toUpperCase()}${c.slice(1)}`);
}

function highlightMatch(text: string, query: string): string {
  const idx = text.toLowerCase().indexOf(query.toLowerCase());
  if (idx === -1) return text;
  return (
    text.slice(0, idx) +
    "\x1b[1m" +
    text.slice(idx, idx + query.length) +
    "\x1b[22m" +
    text.slice(idx + query.length)
  );
}

function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen - 1) + "\u2026";
}

export function printSearchResults(results: SearchResult[], query: string): void {
  if (results.length === 0) {
    console.log(t("cli:report.noSessionMatch", { sessionId: query }));
    return;
  }

  console.log(`\n\u2500\u2500\u2500 ${t("cli:report.titleSearch", { query })} \u2500\u2500\u2500\n`);

  for (const r of results) {
    const date = new Date(r.entry.timestamp);
    const ts = date.toISOString().slice(0, 16).replace("T", " ");
    const proj = truncate(r.entry.project, 35);
    const sid = r.entry.sessionId.slice(0, 6);
    const displayText = truncate(r.entry.display, 200);
    const highlighted = highlightMatch(displayText, query);

    console.log(`  ${ts}  ${proj.padEnd(35)}  ${sid}\u2026`);
    console.log(`    ${highlighted}`);
    console.log();
  }

  console.log(t("cli:report.resultsFound", { count: results.length }));
}

export function printSessionList(store: Store, opts: ReportOptions = {}): void {
  const tz = opts.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const isCustomRange = Boolean(opts.since && opts.until);
  const { since, until } = periodRange({ period: opts.period, since: opts.since, until: opts.until }, tz);

  const rows = store.getSessions({
    projectPath: opts.projectPath,
    repoUrl: opts.repoUrl,
    accountUuid: opts.accountUuid,
    entrypoint: opts.entrypoint,
    tag: opts.tag,
    since: since > 0 ? since : undefined,
    // See printTrend's comment on the same guard: only bound `until` for an
    // explicit custom range, to avoid a same-millisecond race excluding a
    // just-inserted session under the preset "now" path.
    until: isCustomRange ? until : undefined,
    includeCI: opts.includeCI ?? false,
  });

  if (rows.length === 0) {
    console.log(t("cli:report.noSessionsFiltered"));
    return;
  }

  const periodLabel = opts.since && opts.until
    ? `${opts.since} \u2013 ${opts.until} (${tz})`
    : opts.period ? `${opts.period} (${tz})` : t("common:periods.allTime");
  console.log(`\n\u2500\u2500\u2500 ${t("cli:report.titleSessions", { period: periodLabel })} \u2500\u2500\u2500\n`);

  // Fetch per-session message totals for cost estimation
  const messageTotalsBySession = store.getMessageTotalsBySession(rows.map(r => r.session_id));
  const sessionCostMap = new Map<string, number>();
  for (const mt of messageTotalsBySession) {
    const prev = sessionCostMap.get(mt.session_id) ?? 0;
    const { cost } = estimateCost(mt.model, mt.input_tokens, mt.output_tokens, mt.cache_read_tokens, mt.cache_creation_tokens, undefined, {
      ephemeral5mCacheTokens: mt.ephemeral_5m_cache_tokens,
      ephemeral1hCacheTokens: mt.ephemeral_1h_cache_tokens,
    }, groupCostOpts(mt));
    sessionCostMap.set(mt.session_id, prev + cost);
  }

  const planFee = opts.planFee ?? 0;
  const showCost = sessionCostMap.size > 0;

  const header = showCost
    ? `${t("common:tableHeaders.session").padEnd(10)}  ${t("common:tableHeaders.started").padEnd(19)}  ${t("common:metrics.duration").padStart(8)}  ${t("common:metrics.prompts").padStart(7)}  ${t("common:metrics.input").padStart(8)}  ${t("common:metrics.output").padStart(8)}  ${t("common:metrics.cost").padStart(8)}  ${t("common:tableHeaders.model").padEnd(20)}`
    : `${t("common:tableHeaders.session").padEnd(10)}  ${t("common:tableHeaders.started").padEnd(19)}  ${t("common:metrics.duration").padStart(8)}  ${t("common:metrics.prompts").padStart(7)}  ${t("common:metrics.input").padStart(8)}  ${t("common:metrics.output").padStart(8)}  ${t("common:tableHeaders.model").padEnd(20)}`;
  console.log(header);
  console.log("\u2500".repeat(header.length));

  let totalPrompts = 0;
  let totalInput = 0;
  let totalOutput = 0;
  let totalCost = 0;

  for (const row of rows) {
    const sid = row.session_id.slice(0, 6) + "\u2026";
    const started = row.first_timestamp
      ? new Date(row.first_timestamp).toISOString().slice(0, 16).replace("T", " ")
      : t("cli:report.unknownTime");
    const durationMs = (row.first_timestamp != null && row.last_timestamp != null)
      ? row.last_timestamp - row.first_timestamp
      : 0;
    const duration = formatDuration(durationMs);
    const models: string[] = JSON.parse(row.models) as string[];
    const modelStr = models.length > 0 ? models[0]! : "";
    const sessionCost = sessionCostMap.get(row.session_id) ?? 0;

    totalPrompts += row.prompt_count;
    totalInput += row.input_tokens;
    totalOutput += row.output_tokens;
    totalCost += sessionCost;

    if (showCost) {
      const costStr = sessionCost > 0 ? formatCost(sessionCost) : "";
      console.log(
        `${sid.padEnd(10)}  ${started.padEnd(19)}  ${duration.padStart(8)}  ${String(row.prompt_count).padStart(7)}  ${formatTokens(row.input_tokens).padStart(8)}  ${formatTokens(row.output_tokens).padStart(8)}  ${costStr.padStart(8)}  ${modelStr.padEnd(20)}`
      );
    } else {
      console.log(
        `${sid.padEnd(10)}  ${started.padEnd(19)}  ${duration.padStart(8)}  ${String(row.prompt_count).padStart(7)}  ${formatTokens(row.input_tokens).padStart(8)}  ${formatTokens(row.output_tokens).padStart(8)}  ${modelStr.padEnd(20)}`
      );
    }
  }

  console.log("\u2500".repeat(header.length));
  if (showCost) {
    const totalLine = `${t("cli:report.sessionSummary", { count: rows.length }).padEnd(10 + 2 + 19 + 2 + 8)}  ${String(totalPrompts).padStart(7)}  ${formatTokens(totalInput).padStart(8)}  ${formatTokens(totalOutput).padStart(8)}  ${formatCost(totalCost).padStart(8)}`;
    console.log(totalLine);
    if (planFee > 0 && totalCost > 0) {
      console.log(`  ${t("cli:report.planValueUsed", { planFee: formatCost(planFee), percent: (totalCost / planFee * 100).toFixed(1) })}`);
    }
    // The per-session totals above were priced from `messageTotalsBySession`,
    // so that is the read the unpriced caveat has to be drawn from.
    const caveat = unpricedCaveat(collectPricingDrift(messageTotalsBySession), t, formatTokens);
    if (caveat) console.log(`  ${caveat}`);
    // Basis over exactly the listed sessions: every row of each is priced
    // into its cost column, whatever the period bound was.
    let basisCounts = { preDedupeRows: 0, perResponseRows: 0 };
    for (const row of rows) {
      const c = countCostBasisRows(store.getSessionMessages(row.session_id));
      basisCounts = {
        preDedupeRows: basisCounts.preDedupeRows + c.preDedupeRows,
        perResponseRows: basisCounts.perResponseRows + c.perResponseRows,
      };
    }
    const basisLabel = costBasisLabel(summarizeCostBasis(basisCounts), t);
    if (basisLabel) console.log(`  ${basisLabel}`);
  } else {
    console.log(
      `${t("cli:report.sessionSummary", { count: rows.length }).padEnd(10 + 2 + 19 + 2 + 8)}  ${String(totalPrompts).padStart(7)}  ${formatTokens(totalInput).padStart(8)}  ${formatTokens(totalOutput).padStart(8)}`
    );
  }
  console.log();
}

export function printSessionDetail(store: Store, sessionId: string, opts: ReportOptions = {}): void {
  const session = store.findSession(sessionId);
  if (!session) {
    console.log(t("cli:report.noSessionMatch", { sessionId }));
    return;
  }

  const messages = store.getSessionMessages(session.session_id);

  console.log(`\n\u2500\u2500\u2500 ${t("cli:report.titleSessionDetail", { sessionId: session.session_id.slice(0, 6) })} \u2500\u2500\u2500\n`);
  console.log(`${t("cli:report.labelProject").padEnd(9)}: ${session.project_path}`);
  if (session.git_branch) console.log(`${t("cli:report.labelBranch").padEnd(9)}: ${session.git_branch}`);
  if (session.first_timestamp) {
    console.log(`${t("cli:report.labelStarted").padEnd(9)}: ${new Date(session.first_timestamp).toISOString().slice(0, 19).replace("T", " ")}`);
  }
  if (session.first_timestamp != null && session.last_timestamp != null) {
    console.log(`${t("cli:report.labelDuration").padEnd(9)}: ${formatDuration(session.last_timestamp - session.first_timestamp)}`);
  }
  if (session.claude_version) console.log(`${t("cli:report.labelVersion").padEnd(9)}: ${session.claude_version}`);

  if (messages.length === 0) {
    console.log(`\n${t("cli:report.noMessages")}`);
    console.log();
    return;
  }

  console.log();
  const header = `${"#".padStart(3)}  ${t("common:tableHeaders.time").padEnd(5)}  ${t("common:tableHeaders.model").padEnd(16)}  ${t("common:metrics.input").padStart(8)}  ${t("common:metrics.output").padStart(8)}  ${t("common:metrics.cache").padStart(8)}  ${t("common:tableHeaders.stop").padEnd(12)}  ${t("common:tableHeaders.tools")}`;
  console.log(header);
  console.log("\u2500".repeat(header.length + 10));

  let totalInput = 0;
  let totalOutput = 0;
  let totalCache = 0;

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    const num = String(i + 1).padStart(3);
    const time = msg.timestamp
      ? new Date(msg.timestamp).toISOString().slice(11, 16)
      : "     ";
    const model = msg.model ? msg.model.replace("claude-", "").slice(0, 16) : "";
    const cache = msg.cache_read_tokens + msg.cache_creation_tokens;
    const stop = msg.stop_reason ?? "";
    const tools: string[] = JSON.parse(msg.tools) as string[];
    const toolStr = tools.join(", ");

    totalInput += msg.input_tokens;
    totalOutput += msg.output_tokens;
    totalCache += cache;

    console.log(
      `${num}  ${time.padEnd(5)}  ${model.padEnd(16)}  ${formatTokens(msg.input_tokens).padStart(8)}  ${formatTokens(msg.output_tokens).padStart(8)}  ${formatTokens(cache).padStart(8)}  ${stop.padEnd(12)}  ${toolStr}`
    );
  }

  console.log("\u2500".repeat(header.length + 10));
  console.log(
    `${"".padStart(3)}  ${"".padEnd(5)}  ${t("cli:report.tableTotals").padEnd(16)}  ${formatTokens(totalInput).padStart(8)}  ${formatTokens(totalOutput).padStart(8)}  ${formatTokens(totalCache).padStart(8)}`
  );
  const basis = summarizeCostBasis(countCostBasisRows(messages));
  if (basis.basis === "pre-dedupe") {
    console.log(`  ${t("cli:costBasis.sessionPreDedupe")}`);
  } else if (basis.basis === "mixed") {
    console.log(`  ${t("cli:costBasis.sessionMixed", { rows: basis.preDedupeRows, total: basis.preDedupeRows + basis.perResponseRows })}`);
  }
  console.log();
}

/**
 * Session-level cost-basis summary for one session's rows \u2014 the shape the
 * MCP `get_session_detail` payload and the CLI detail view share. Exported
 * so the MCP handler and this reporter cannot disagree about it.
 */
export function sessionCostBasis(messages: readonly MessageRow[]) {
  return summarizeCostBasis(countCostBasisRows(messages));
}

/**
 * The two health facts `status` and `diagnose` add to the store's own
 * `StatusInfo`: how much of the database is still counted the old way, and
 * which model ids the rate table refuses. Both are read over ALL history \u2014
 * the question a status check answers is "is my database trustworthy", not
 * "is this week's".
 */
export interface StatusHealth {
  costBasis: ReturnType<typeof summarizeCostBasis>;
  pricingDrift: PricingDriftReport;
  /** Backend-marks health; absent in fixtures that predate it. */
  backends?: BackendHealth;
}

export function readStatusHealth(store: Store): StatusHealth {
  return {
    costBasis: costBasisFor(store),
    pricingDrift: collectPricingDrift(foldTotalsByModel(store.getMessageTotals())),
    backends: store.getBackendHealth(),
  };
}

export function printStatus(info: StatusInfo, health?: StatusHealth): void {
  console.log(`\n\u2500\u2500\u2500 ${t("cli:report.titleStatus")} \u2500\u2500\u2500\n`);
  console.log(`${t("cli:status.databaseSize").padEnd(16)}: ${formatBytes(info.dbSize)}`);
  console.log(`${t("cli:status.sessions").padEnd(16)}: ${info.sessionCount}`);
  console.log(`${t("cli:status.messages").padEnd(16)}: ${info.messageCount}`);
  console.log(`${t("cli:status.quarantined").padEnd(16)}: ${info.quarantineCount} ${t("cli:status.unparseableLines")}`);
  console.log(
    `${t("cli:status.lastCollected").padEnd(16)}: ${info.lastCollected ? new Date(info.lastCollected).toLocaleString() : t("cli:status.never")}`
  );
  if (health) {
    const cb = health.costBasis;
    console.log(
      `${t("cli:status.costBasis").padEnd(16)}: ${
        cb.preDedupeRows === 0
          ? t("cli:status.costBasisClean")
          : t("cli:status.costBasisDetail", { perResponse: cb.perResponseRows, preDedupe: cb.preDedupeRows })
      }`,
    );
    const label = costBasisLabel(cb, t);
    if (label) console.log(`${"".padEnd(16)}  ${label}`);
    const drift = health.pricingDrift;
    console.log(
      `${t("cli:pricingDrift.statusLabel").padEnd(16)}: ${
        hasPricingDrift(drift) ? drift.unpricedModels.map((m) => m.model).join(", ") : t("cli:pricingDrift.none")
      }`,
    );
    for (const line of renderPricingDriftLines(drift, t)) console.log(`${"".padEnd(16)}  ${line}`);
    for (const line of renderBackendHealthLines(health.backends, t)) console.log(line);
  }
  console.log();
}

const BACKEND_BASIS_KEY = {
  configured: "cli:report.backendRateConfigured",
  "list-fallback": "cli:report.backendRateListFallback",
  unpriced: "cli:report.backendRateUnpriced",
} as const;

/**
 * Report lines for non-login backends: turns and the lower-bound estimate,
 * one line each, never folded into the cost line above.
 */
export function renderBackendEstimateLines(
  b: BackendBreakdown | null,
  tr: (key: string, opts?: Record<string, unknown>) => string,
): string[] {
  if (!b) return [];
  const lines: string[] = [];
  for (const row of b.backends) {
    if (!row.estimate || row.backend === null) continue;
    const costs = row.estimate.costs.length === 0
      ? formatCost(0)
      : row.estimate.costs.map((c) => (c.currency === "USD" ? formatCost(c.cost) : `${c.cost.toFixed(2)} ${c.currency}`)).join(" + ");
    lines.push(
      `${tr("cli:report.labelBackend").padEnd(9)}: ${tr("cli:report.backendEstimate", {
        backend: row.backend,
        turns: row.turns,
        cost: costs,
        basis: tr(BACKEND_BASIS_KEY[row.estimate.rateBasis]),
      })}`,
    );
  }
  return lines;
}

/**
 * Status lines for the backend-marks hooks. Nothing when no marks were ever
 * logged and nothing looks like an unmarked backend: most users have one
 * backend and need no line.
 */
export function renderBackendHealthLines(
  b: BackendHealth | undefined,
  tr: (key: string, opts?: Record<string, unknown>) => string,
): string[] {
  if (!b || (b.marksStored === 0 && b.unassessedZeroUsageResponses === 0)) return [];
  const lines = [
    `${tr("cli:status.backends").padEnd(16)}: ${tr("cli:status.backendsDetail", {
      login: b.turns.login,
      other: b.turns.other,
      unmarked: b.turns.unmarked,
    })}`,
  ];
  if (b.turns.beforeMarks > 0) {
    lines.push(`${"".padEnd(16)}  ${tr("cli:status.backendsBeforeMarks", { count: b.turns.beforeMarks })}`);
  }
  if (b.unassessedZeroUsageResponses > 0) {
    lines.push(`${"".padEnd(16)}  ${tr("cli:status.backendsUnassessed", { count: b.unassessedZeroUsageResponses })}`);
  }
  return lines;
}

/** The `diagnose` view of the same health facts, one section each. */
export function printHealthDiagnostics(health: StatusHealth): void {
  console.log(`\n${t("cli:diagnose.costBasisHeader")}`);
  const label = costBasisLabel(health.costBasis, t);
  console.log(`  ${label ?? t("cli:status.costBasisClean")}`);
  console.log(`\n${t("cli:diagnose.pricingHeader")}`);
  const lines = renderPricingDriftLines(health.pricingDrift, t);
  if (lines.length === 0) console.log(`  ${t("cli:pricingDrift.none")}`);
  for (const line of lines) console.log(line);
}

// \u2500\u2500 Daily Recap Reporter \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500

/**
 * The untrusted-content envelope added by wrapUntrusted() in recap/index.ts.
 * The open tag is preceded by an advisory note line; the content sits between
 * <untrusted-stored-content> and </untrusted-stored-content>.
 */
const UNTRUSTED_OPEN = "<untrusted-stored-content>";
const UNTRUSTED_CLOSE = "</untrusted-stored-content>";

/**
 * Strip the wrapUntrusted() envelope from a firstPrompt value, returning
 * only the inner text.  Returns null if input is null.
 *
 * SR-2: The stripped value must still be escaped and re-quoted in backticks
 * before being printed \u2014 see renderFirstPrompt().
 */
function stripUntrustedEnvelope(s: string | null): string | null {
  if (s === null) return null;
  const start = s.indexOf(UNTRUSTED_OPEN);
  const end = s.indexOf(UNTRUSTED_CLOSE);
  if (start === -1 || end === -1 || end <= start) return s;
  return s.slice(start + UNTRUSTED_OPEN.length, end);
}

/**
 * Escape backtick characters inside a string so the value cannot break out
 * of a single-backtick delimiter when rendered in markdown.
 *
 * SR-2: All untrusted prompt content must pass through this before being
 * wrapped in backticks in the output.
 */
function escapeBacktick(s: string): string {
  return s.replace(/`/g, "\\`");
}

/**
 * Render the firstPrompt field for terminal output.
 *
 * 1. Strip the untrusted envelope.
 * 2. Escape any backticks (SR-2).
 * 3. Truncate to 80 chars (terminal display limit; digest itself caps at 280).
 * 4. Wrap in single backticks.
 *
 * Returns `(no prompt)` (without backticks) when prompt is null.
 */
function renderFirstPrompt(firstPrompt: string | null): string {
  const inner = stripUntrustedEnvelope(firstPrompt);
  if (inner === null || inner.trim() === "") return "(no prompt)";
  const escaped = escapeBacktick(inner);
  // Truncate at 80 characters (code-point-safe via spread)
  const codePoints = [...escaped];
  const truncated = codePoints.length > 80
    ? codePoints.slice(0, 80).join("") + "\u2026"
    : escaped;
  return `\`${truncated}\``;
}

/**
 * Compute the header date label (Today / Yesterday / day-of-week) relative to
 * the current wall-clock moment in the digest's timezone.
 */
function recapDateLabel(digestDate: string, tz: string, nowMs: number = Date.now()): string {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const todayStr = fmt.format(nowMs);
  const yesterdayStr = fmt.format(nowMs - 86_400_000);

  if (digestDate === todayStr) return "Today";
  if (digestDate === yesterdayStr) return "Yesterday";

  // Fall back to day-of-week
  const [yearStr, monthStr, dayStr] = digestDate.split("-");
  const year = parseInt(yearStr!, 10);
  const month = parseInt(monthStr!, 10); // 1-based
  const day = parseInt(dayStr!, 10);

  // Use UTC noon on the date to get the right day-of-week label in the tz
  const candidate = Date.UTC(year, month - 1, day, 12, 0, 0);
  const dowFmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "long" });
  return dowFmt.format(candidate);
}

/**
 * Format the digest date into a human-readable short form, e.g. "Sun Apr 26".
 */
function recapHumanDate(digestDate: string, tz: string): string {
  const [yearStr, monthStr, dayStr] = digestDate.split("-");
  const year = parseInt(yearStr!, 10);
  const month = parseInt(monthStr!, 10);
  const day = parseInt(dayStr!, 10);
  // UTC noon on the date \u2014 gives us the right calendar date in any timezone
  const candidate = Date.UTC(year, month - 1, day, 12, 0, 0);
  const humanFmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    weekday: "short",
    month: "short",
    day: "numeric",
  });
  return humanFmt.format(candidate);
}

/**
 * Format a duration in milliseconds as a human-friendly string for the recap,
 * e.g. "1h 12m" or "38m".  Returns "< 1m" for durations under a minute.
 */
function recapDuration(ms: number): string {
  return formatDuration(ms);
}

/**
 * Render the git activity line (line 2 of each recap item).
 *
 * Variants:
 *   commitsToday > 0 && pushed    \u2192 "N commits on <branch>, F files changed, +A \u2212R"
 *   commitsToday > 0 && !pushed   \u2192 "N local commits, F files changed, +A \u2212R (not pushed)"
 *   git null && files touched     \u2192 "No commits \u2014 N files touched"
 *   git null && no files          \u2192 "No commits, no file changes \u2014 looks like investigation work"
 */
function renderGitLine(item: DailyDigest["items"][number]): string {
  const { git, filePathsTouched } = item;
  if (git !== null && git.commitsToday > 0) {
    const n = git.commitsToday;
    const f = git.filesChanged;
    const additions = git.linesAdded;
    const removals = git.linesRemoved;
    const diffPart = `${f} files changed, +${additions} \u2212${removals}`;
    if (git.pushed) {
      return `${n} commit${n !== 1 ? "s" : ""}, ${diffPart}`;
    } else {
      return `${n} local commit${n !== 1 ? "s" : ""}, ${diffPart} (not pushed)`;
    }
  }
  if (git === null && filePathsTouched.length > 0) {
    return `No commits \u2014 ${filePathsTouched.length} file${filePathsTouched.length !== 1 ? "s" : ""} touched`;
  }
  return "No commits, no file changes \u2014 looks like investigation work";
}

/**
 * Render the session count line (line 3 of each recap item).
 * e.g. "~1h 12m across 2 sessions"  or  "~38m, 1 session"
 */
function renderDurationLine(item: DailyDigest["items"][number]): string {
  const durationStr = recapDuration(item.duration.activeMs > 0 ? item.duration.activeMs : item.duration.wallMs);
  const n = item.sessionIds.length;
  const sessionStr = n === 1 ? "1 session" : `${n} sessions`;
  if (n === 1) {
    return `~${durationStr}, ${sessionStr}`;
  }
  return `~${durationStr} across ${sessionStr}`;
}

/**
 * Render the footer totals line.
 * e.g. "3 projects \u00b7 4 sessions \u00b7 2h 12m active \u00b7 ~$1.84"
 */
function renderFooter(digest: DailyDigest): string {
  const { projects, sessions, activeMs, estimatedCost } = digest.totals;
  const durationStr = recapDuration(activeMs);
  const costStr = formatCost(estimatedCost);
  const projectStr = `${projects} project${projects !== 1 ? "s" : ""}`;
  const sessionStr = `${sessions} session${sessions !== 1 ? "s" : ""}`;
  return `${projectStr} \u00b7 ${sessionStr} \u00b7 ${durationStr} active \u00b7 ~${costStr}`;
}

/**
 * Print a daily digest as a human-readable markdown recap to the given stream.
 *
 * SR-2: All untrusted slot rendering (firstPrompt) is delegated to the
 * template bank in recap/templates.ts, which strips the envelope, escapes
 * backticks, truncates to 80 chars, and re-wraps in single backticks.
 *
 * Default rendering rules:
 * - high + medium confidence items are shown in the body.
 * - low confidence items are hidden by default; pass opts.showAll = true
 *   (e.g. from --all CLI flag) to include them.
 * - A summary line counts hidden low items: "+N brief items (use --all to show)".
 *
 * JSON output (--json CLI flag) is handled upstream in the CLI action by
 * emitting the digest verbatim; this function is not called in that path.
 */
export function printDailyRecap(
  digest: DailyDigest,
  out: NodeJS.WritableStream = process.stdout,
  opts?: { showAll?: boolean },
): void {
  const write = (line: string) => out.write(line + "\n");
  const showAll = opts?.showAll ?? false;

  if (digest.items.length === 0) {
    write("No recorded work today.");
    return;
  }

  // Header: "Today (Sun Apr 26)"
  const dateLabel = recapDateLabel(digest.date, digest.tz);
  const humanDate = recapHumanDate(digest.date, digest.tz);
  write(`${dateLabel} (${humanDate})`);
  write("");

  // Partition items by confidence
  const visibleItems: readonly DailyDigestItem[] = digest.items.filter(
    (item) => showAll || item.confidence !== "low",
  );
  const hiddenCount = digest.items.length - visibleItems.length;

  for (const item of visibleItems) {
    const rendered = renderItem(item);

    // Line 1: "  \u25b8 <template output>"
    write(`  \u25b8 ${rendered}`);

    // Line 2: git activity
    write(`      ${renderGitLine(item)}`);

    // Line 3: duration + session count
    write(`      ${renderDurationLine(item)}`);

    write("");
  }

  // Summary line for hidden low-confidence items
  if (hiddenCount > 0) {
    write(`  +${hiddenCount} brief item${hiddenCount !== 1 ? "s" : ""} (use --all to show)`);
    write("");
  }

  // Footer
  write(`  ${renderFooter(digest)}`);
}
