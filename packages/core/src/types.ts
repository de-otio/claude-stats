/**
 * Core domain types for claude-stats.
 *
 * All fields from Claude Code session files are treated as optional — the
 * schema has no stability contract and fields have been observed missing.
 * See doc/analysis/07-schema-reference.md and doc/analysis/08-resilience.md.
 */

// ─── Raw session JSONL types ──────────────────────────────────────────────────

export type MessageType =
  | "user"
  | "assistant"
  | "system"
  | "progress"
  | "queue-operation"
  | "file-history-snapshot"
  | "last-prompt"
  | string; // unknown future types

export interface UsageData {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation?: {
    ephemeral_5m_input_tokens?: number;
    ephemeral_1h_input_tokens?: number;
  };
  server_tool_use?: {
    web_search_requests?: number;
    web_fetch_requests?: number;
  };
  service_tier?: string;
  inference_geo?: string;
  /**
   * Inference speed mode (`"standard"` | `"fast"`). Every observed value has
   * been `"standard"`; see doc/analysis/cost-correctness-2026-09/README.md §3.
   * Nullable: absence is not `"standard"`. Pricing applies the fast-mode
   * multiplier where a model has one (`resolveRequestPricing` in pricing.ts).
   */
  speed?: string;
  /**
   * Breakdown of `output_tokens`. Exactly one key has ever been observed —
   * `thinking_tokens`, a SUBSET of `output_tokens` — and the whole object is
   * ABSENT on ~32% of the corpus (everything before mid-August). That absence
   * is why `messages.thinking_tokens` is nullable: a `0` default fabricates a
   * 0% thinking share for a third of history.
   */
  output_tokens_details?: {
    thinking_tokens?: number;
  };
}

export interface ContentBlock {
  type: "text" | "tool_use" | "tool_result" | "thinking" | string;
  // tool_use
  id?: string;
  name?: string;
  input?: unknown;
  // text
  text?: string;
  // tool_result
  tool_use_id?: string;
  content?: string | ContentBlock[];
  /** Set on a tool_result when the tool call failed (non-zero exit / error). */
  is_error?: boolean;
  // thinking
  thinking?: string;
}

export interface MessagePayload {
  role?: "user" | "assistant";
  model?: string;
  id?: string;
  type?: string;
  content?: string | ContentBlock[];
  stop_reason?: string;
  stop_sequence?: string | null;
  usage?: UsageData;
}

/** A single line from a session JSONL file. All fields are optional. */
export interface RawSessionEntry {
  type?: MessageType;
  /** ISO-8601 string (e.g. "2026-03-10T09:46:58.588Z") in modern Claude Code;
   *  older versions may emit a numeric epoch-ms value. */
  timestamp?: string | number;
  uuid?: string;
  sessionId?: string;
  parentUuid?: string | null;
  isSidechain?: boolean;
  userType?: string;
  cwd?: string;
  version?: string;
  gitBranch?: string;
  slug?: string;
  entrypoint?: string;
  permissionMode?: string;
  isMeta?: boolean;
  message?: MessagePayload;
  requestId?: string;
  /**
   * Reasoning-effort tier for this request. Sits at the ENTRY ROOT, not under
   * `message` — verified against real transcripts
   * (doc/analysis/cost-correctness-2026-09/README.md §3).
   * NOT typed as a closed union: only `high` and `xhigh` have ever been
   * observed, `xhigh` itself arrived as a surprise, and a union here would make
   * the next unannounced tier a compile error rather than data. Shape-validated
   * at the parser boundary instead.
   */
  effort?: string;
  /**
   * Per-turn reasoning-effort tier, also at the ENTRY ROOT. Read first by the
   * parser, with `effort` as the fallback (#125 D2, provisional: identical on
   * all 2.1.300-310 data, and the billed value if 2.1.311 `ultrathink` makes
   * them differ).
   */
  perTurnEffort?: string;
  /**
   * Subagent type that produced this entry, at the ENTRY ROOT (schema V25).
   * User- or plugin-authored for anything but the built-in types; validated
   * with `validIdentifier` at the parser boundary. Fallback for the subagent
   * `.meta.json` file, which wins when present.
   */
  attributionAgent?: unknown;
  /** Skill running when this entry was written, at the ENTRY ROOT (schema V25). */
  attributionSkill?: unknown;
  /**
   * The `api-request` line this assistant entry answers (schema V28, E1): a
   * random request id written at the ENTRY ROOT by Claude Code 2.1.300+.
   * Several assistant entries (one per content block) share one `requestRef`.
   * Validated with `validOpaqueId` at the parser boundary.
   */
  requestRef?: unknown;
  // queue-operation
  operation?: "enqueue" | "dequeue";
  // system
  subtype?: string;
  content?: string;
  level?: string;
  // system, subtype "api_error" — the client's own retry-ladder log for a
  // transient API error (429/5xx). One line per attempt; see
  // constraintImpact/apiThrottleWait.ts for how this is used and why it must
  // not be confused with the terminal rejection below.
  source?: string;
  retryInMs?: number;
  retryAttempt?: number;
  maxRetries?: number;
  // assistant — a terminal, user-visible API rejection (retries exhausted, or
  // never retried at all, e.g. 429). `error` is a short string here
  // ("rate_limit" | "server_error" | ...); on a "system"/"api_error" line
  // above it is instead an object — same field name, different shape by
  // entry type, exactly as Claude Code itself emits it.
  isApiErrorMessage?: boolean;
  apiErrorStatus?: number;
  error?:
    | string
    | {
        message?: string;
        status?: number;
        requestId?: string;
        formatted?: string;
        isNetworkDown?: boolean;
        rateLimits?: unknown;
      };
  // progress
  data?: unknown;
  parentToolUseID?: string;
  toolUseID?: string;
  // last-prompt
  lastPrompt?: string;
}

// ─── Aggregated / processed types ────────────────────────────────────────────

export interface ToolUseCount {
  name: string;
  count: number;
}

export interface SessionRecord {
  sessionId: string;
  projectPath: string;
  sourceFile: string;
  firstTimestamp: number | null;
  lastTimestamp: number | null;
  claudeVersion: string | null;
  entrypoint: string | null;
  gitBranch: string | null;
  permissionMode: string | null;
  isInteractive: boolean;
  promptCount: number;
  assistantMessageCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  webSearchRequests: number;
  webFetchRequests: number;
  toolUseCounts: ToolUseCount[];
  models: string[];
  repoUrl: string | null;
  accountUuid: string | null;
  organizationUuid: string | null;
  subscriptionType: string | null;
  thinkingBlocks: number;
  parentSessionId: string | null;
  isSubagent: boolean;
  sourceDeleted: boolean;
  throttleEvents: number;
  activeDurationMs: number | null;
  medianResponseTimeMs: number | null;
  /**
   * Subagent type (schema V25): from the sibling `.meta.json`, else the first
   * valid `attributionAgent`. Null on main sessions and when not recorded.
   * Optional for back-compat with records built before V25.
   */
  agentType?: string | null;
  /** Nesting depth of a subagent (1 = spawned by a main session), from `.meta.json`. */
  spawnDepth?: number | null;
  /** The parent's `tool_use` id that spawned this subagent, from `.meta.json`. */
  spawnToolUseId?: string | null;
}

export interface MessageRecord {
  uuid: string;
  sessionId: string;
  timestamp: number | null;
  claudeVersion: string | null;
  model: string | null;
  stopReason: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  tools: string[];
  filePaths?: string[];   // file paths extracted from tool_use block.input; optional for backward compat
  thinkingBlocks: number;
  serviceTier: string | null;
  inferenceGeo: string | null;
  ephemeral5mCacheTokens: number;
  ephemeral1hCacheTokens: number;
  promptText: string | null;
  /**
   * Count of tool_result blocks in this message flagged `is_error` (a tool call
   * that failed — e.g. a non-zero Bash exit, a failed Edit). Optional for
   * back-compat: records/rows written before this field default to 0/undefined.
   */
  toolErrorCount?: number;
  /**
   * 1 when this assistant message answers a genuine USER PROMPT rather than a
   * tool result. Tool results come back as `type: "user"` entries, so counting
   * every user entry (which `sessions.prompt_count` did) counts each tool call
   * as a "prompt" — one real session reported 227 prompts for ~4 actual ones.
   *
   * This is the per-message signal that makes a PERIOD prompt count possible at
   * all: `messages` holds only assistant rows, so without it "prompts in this
   * window" cannot be computed and the dashboard had to sum session-lifetime
   * totals instead. Optional for back-compat; rows written before this field
   * default to 0.
   */
  isTurnStart?: boolean;
  /** Server-side web_search calls billed to this message. */
  webSearchRequests?: number;
  /** Server-side web_fetch calls billed to this message. */
  webFetchRequests?: number;
  /**
   * 1 when this message was truncated at the output limit with suspiciously
   * little output (`stop_reason=max_tokens` under 200 output tokens) — the
   * throttle heuristic, per-message so it can be recomputed rather than
   * accumulated.
   */
  isThrottled?: boolean;
  /**
   * `message.id` — the API RESPONSE id (schema V23).
   *
   * One API response is written to the transcript as N entries, one per content
   * block, and every one of them repeats the WHOLE response's usage. `uuid` is
   * per ENTRY, so deduping on it counts the response N times (measured: 2.03
   * entries per response, 1.94x on cache-read tokens). This is the key that
   * identifies the group. Null when the transcript did not carry one — such a
   * row is its own group of one and stays a carrier.
   */
  messageId?: string | null;
  /**
   * False for a non-carrier: an entry of a multi-entry `message.id` group that
   * is NOT the one whose usage is counted. Its token fields are zeroed while
   * its tool / thinking-block / file-path data is kept intact — those are
   * accumulated PER ENTRY and 92% of tool-use records live on non-first
   * entries, so dropping the row (rather than its usage) is a data-loss event.
   * Defaults to true, which is also the column default, so every row written
   * before V23 reads back as a carrier.
   */
  usageCounted?: boolean;
  /** Reasoning-effort tier (`RawSessionEntry.effort`), shape-validated. */
  effort?: string | null;
  /** Inference speed mode (`usage.speed`), shape-validated. */
  speed?: string | null;
  /**
   * `usage.output_tokens_details.thinking_tokens` — a SUBSET of `outputTokens`.
   * `null` (never 0) when the response did not report it: absent on ~32% of
   * history, and a 0 there fabricates a 0% thinking share.
   */
  thinkingTokens?: number | null;
  /** How this row's usage was counted — see {@link CostBasis}. */
  costBasis?: CostBasis;
  /**
   * Skill running when this entry was written (`attributionSkill`, schema V25),
   * validated with `validIdentifier`. Null when none ran or not recorded.
   */
  skill?: string | null;
  /**
   * `requestRef` on the assistant entry (schema V28): the id of the
   * `api-request` line this response answers, linking the message to its row
   * in `api_requests`. Validated with `validOpaqueId` where it enters; null
   * when the entry carried none. Opaque — a random id with no content, which
   * is why it may ride the personal-plane export.
   */
  requestRef?: string | null;
  /**
   * Character-based token ESTIMATE (schema V30), for backends that report no
   * usage. Input: characters of the prompt and tool results written since the
   * previous assistant entry, counted on the first assistant entry after them.
   * Output: characters of this entry's text, tool-call inputs and thinking.
   * ceil(chars / 4). A lower bound by construction: the system prompt, tool
   * definitions and the re-read conversation context are not counted.
   */
  estInputTokens?: number;
  estOutputTokens?: number;
}

// ─── Per-request records (schema V28, E1) ─────────────────────────────────────

/**
 * The fixed set of fields read from an `api-request` line's HEAD — everything
 * before `params` — without a full parse. `params` can hold the system prompt
 * and up to 272 KB of classifier context, so it is never sliced, parsed or
 * stored; neither are the tail fields (`cacheControl`, `requestDigest`,
 * `keep`, `base`) nor anything in `api-request-shape` / `api-request-blob`.
 *
 * Every field is validated where it enters (`validOpaqueId`, ISO→epoch-ms,
 * 64-hex shape hash); an invalid value is null ("not recorded"), and an
 * invalid `requestId` drops the row entirely (it is the primary key).
 *
 * `sessionId` is NOT part of this shape: the store stamps the session id of
 * the file being parsed (`Store#upsertApiRequests(sessionId, rows)`), never a
 * value read from the line.
 */
export interface ApiRequestFields {
  /** The line's `id` — the `api_requests` primary key. */
  requestId: string;
  /** The line's `agentId`, or null when absent/invalid. */
  agentId: string | null;
  /** The line's `timestamp` as epoch-ms, or null when absent/unparseable. */
  timestamp: number | null;
  /** The line's `shapeHash` (64 lowercase hex), or null when absent/invalid. */
  shapeHash: string | null;
}

/**
 * How a `messages` row's usage figures were arrived at (schema V23).
 *
 * A CLOSED MACHINE TOKEN, deliberately not localised and deliberately NOT
 * NULLABLE in the column: the default is the WORST value, so a row nobody has
 * vouched for reads as "don't trust me" rather than as good data.
 *
 *  - `pre-dedupe` — written by a parser that deduped on `entry.uuid`, so this
 *    row's usage may be one of N copies of the same API response's usage. Every
 *    row that existed before V23 carries this.
 *  - `per-response` — written by the carrier-aware parser: usage is counted
 *    exactly once per `message.id`.
 *
 * Merge rule is WORST-WINS: a sync may add doubt, never remove it.
 */
export type CostBasis = "pre-dedupe" | "per-response";

// ─── Collection state ─────────────────────────────────────────────────────────

export interface FileCheckpoint {
  filePath: string;
  fileSize: number;
  lastByteOffset: number;
  lastMtime: number;
  firstKbHash: string;
  sourceDeleted: boolean;
}

// ─── Schema fingerprint ───────────────────────────────────────────────────────

export interface SchemaFingerprint {
  claudeVersion: string;
  capturedAt: number;
  messageTypes: string[];
  /** top-level field names per message type */
  fieldsByType: Record<string, string[]>;
  usageFields: string[];
}

// ─── Usage windows ────────────────────────────────────────────────────────────

export interface UsageWindow {
  windowStart: number;    // epoch-ms, when the first prompt in this window occurred
  windowEnd: number;      // epoch-ms, windowStart + 5 hours
  accountUuid: string | null;
  totalCostEquivalent: number;
  promptCount: number;
  tokensByModel: Record<string, number>;
  throttled: boolean;
}

// ─── API error / throttle events (schema V22) ─────────────────────────────────

/**
 * One structured API-error signal extracted from a session transcript.
 * Claude Code writes TWO distinct, non-interchangeable mechanisms under this
 * one concept — see `constraintImpact/apiThrottleWait.ts`'s module doc for the
 * full reasoning; in short:
 *
 *  - `terminal: false` — a `type:"system", subtype:"api_error"` line: one
 *    in-progress retry attempt the client absorbed silently. `retryInMs` is
 *    the client's own scheduled backoff before its next attempt — verified
 *    against real transcripts to predict the observed gap to the next retry
 *    within normal request latency, so summing it is a MEASURED wait, not an
 *    inference.
 *  - `terminal: true` — a `type:"assistant", isApiErrorMessage:true` line:
 *    the client gave up (retries exhausted, or the error was never retried at
 *    all — observed for every 429 in real data) and surfaced the rejection to
 *    the user. No retry was scheduled, so `retryInMs` is null here; the
 *    element carries a COUNT, not a duration.
 */
export interface ApiErrorEvent {
  uuid: string;
  sessionId: string;
  timestamp: number | null;
  terminal: boolean;
  /** "rate_limit" (HTTP 429 — the quota/throttle-shaped condition) vs
   *  "server_error" (5xx/other — Anthropic-side availability, unrelated to
   *  any account's own rate limit). Never merge these two in one figure. */
  kind: "rate_limit" | "server_error" | "unknown";
  status: number | null;
  retryInMs: number | null;
  retryAttempt: number | null;
  isNetworkDown: boolean;
}

// ─── Plan configuration ───────────────────────────────────────────────────────

export type PlanType = "pro" | "max_5x" | "max_20x" | "team_standard" | "team_premium" | "custom";

export interface PlanConfig {
  type: PlanType;
  monthlyFee: number;
}

// ─── Account attribution ──────────────────────────────────────────────────────

/**
 * Precedence (strongest → weakest):
 *   override > otel > telemetry > anchor > observation > backfill > unknown
 * The attribution engine never overwrites a stronger source with a weaker one.
 */
export type AttributionSource =
  | "override"
  | "otel"
  | "telemetry"
  | "anchor"
  | "observation"
  | "backfill"
  | "unknown";

export type AttributionConfidence =
  | "authoritative"
  | "high"
  | "medium"
  | "low"
  | "none";

/** A session entrypoint value (`cli`, `claude`, `claude-vscode`, …). */
export type Surface = string;

/**
 * Surfaces eligible for the observation-interval assignment path. ALLOWLIST,
 * not denylist: any entrypoint not in this set falls through to `unknown`
 * unless otel/telemetry/anchor supplies an account.
 */
export const CLI_SURFACES = ["cli", "claude"] as const;

/** One append-only observation of an account being active on a surface. */
export interface AccountObservation {
  accountUuid: string;
  observedAt: number;
  source: string;
  surface: string | null;
  rateLimitTier: string | null;
  billingType: string | null;
}

/** A row in the `accounts` table — the latest known metadata for an account. */
export interface AccountRecord {
  accountUuid: string;
  organizationUuid: string | null;
  emailHash: string | null;
  emailLabel: string | null;
  organizationType: string | null;
  rateLimitTier: string | null;
  userRateLimitTier: string | null;
  seatTier: string | null;
  billingType: string | null;
  subscriptionType: string | null;
  firstObservedAt: number | null;
  lastObservedAt: number | null;
}

// ─── Cost-ownership rules (doc 10) ───────────────────────────────────────────
// A per-project COST policy: which subscription owns a project's spend,
// regardless of which account was logged in. `split` = no owner; defer to the
// measured account so cost divides by actual usage. See
// doc/analysis/account-attribution/10-cost-ownership-guided-classification.md.

/** Target of an owner rule: a specific account, or "split by actual usage". */
export type OwnerTarget =
  | { kind: "account"; accountUuid: string }
  | { kind: "split" };

/**
 * A durable owner rule. Matches a session when `pathGlob` matches its
 * project_path OR `remoteGlob` matches the parsed owner of its repo_url. At
 * least one matcher is non-null (enforced at write time). Stored in the local
 * `account_owner_rules` table (never in the repo).
 */
export interface OwnerRule {
  id: number;
  pathGlob: string | null;
  remoteGlob: string | null;
  target: OwnerTarget;
  createdAt: number;
}

/** A cost-ranked cluster of projects for the guided classifier. */
export interface ProjectCluster {
  /** Stable identity of the cluster (the shared path root or remote owner). */
  key: string;
  kind: "path" | "remote";
  /** Human label (the path root or `host/org`). */
  label: string;
  projectPaths: string[];
  sessionCount: number;
  estimatedCost: number;
  /** A matcher that would classify the whole cluster in one rule. */
  suggestedMatcher: { pathGlob?: string; remoteGlob?: string };
}

// ─── Parse errors / quarantine ───────────────────────────────────────────────

export interface ParseError {
  filePath: string;
  lineNumber: number;
  rawLine: string;
  error: string;
  timestamp: number;
  claudeVersion?: string;
}
