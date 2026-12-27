/**
 * `human-gap-v1`: a person's own minutes per day and repo, from the messages
 * that person sent to Claude Code.
 *
 * Pure, in three steps: transcript entries become evidence
 * (`createHumanTimeExtractor`), evidence becomes one small event per message
 * (`buildHumanEvents`), and the rule runs over the events of every computer
 * together (`computeHumanTime`). Running it per computer and adding the results
 * would count parallel time twice. The rule and its known errors are documented in
 * doc/user-doc/human-time.md. A change to the rule needs a new method name:
 * stored results refer to it.
 *
 * Nothing here may put message text, a path or a session title in the result.
 */
import path from "node:path";
import type { RawSessionEntry } from "./types.js";
import { isLabel, NO_LABELS, type FolderLabels } from "./humanTimeLabels.js";
import { toEpochMs } from "./parser/session.js";
import { fileToolCalls, isRecord, shellChanges } from "./parser/touchedFiles.js";

export const HUMAN_TIME_METHOD = "human-gap-v1";
export const HUMAN_TIME_SENSITIVITY_CAPS = [5, 15] as const;
export const HUMAN_TIME_DEFAULT_CAP_MINUTES = 10;

// ─── Reading transcript entries ───────────────────────────────────────────────

/** One sighting of a message. A replayed message has several. */
export interface MessageSighting {
  /** Every uuid the entry is known by (a queued message has two). */
  uuids: string[];
  /** Text, compared in memory to recognise a replay that got a new uuid. */
  text: string;
  at: number;
  sessionId: string;
  cwd: string | null;
}

export interface FileChange {
  /** For a subagent, the session that started it. */
  sessionId: string;
  at: number;
  path: string;
}

export interface HumanTimeEvidence {
  human: MessageSighting[];
  /** Typed-looking messages whose origin the transcript does not state. */
  unclassified: MessageSighting[];
  changes: FileChange[];
}

/** Fields only this module reads; everything is untrusted and optional. */
interface HumanTimeEntry extends RawSessionEntry {
  origin?: unknown;
  isCompactSummary?: unknown;
  attachment?: unknown;
}

/** What a command or `!` shell line printed, echoed back as a user entry. */
const OUTPUT_ECHO_RE = /^\s*<(?:local-command|bash)-(?:stdout|stderr)>/;

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (isRecord(b) && b["type"] === "text" && typeof b["text"] === "string" ? b["text"] : ""))
    .join("\n");
}

/** "human", "none" (origin absent or explicitly unknown) or "other". */
function originOf(origin: unknown): "human" | "none" | "other" {
  if (origin == null) return "none";
  const kind = isRecord(origin) ? origin["kind"] : undefined;
  if (kind === "human") return "human";
  return kind === undefined || kind === "unclassified" ? "none" : "other";
}

/** Collects evidence from transcript files; call `file` once per file. */
export function createHumanTimeExtractor(): {
  evidence: HumanTimeEvidence;
  file(source: { sessionId: string; isSubagent: boolean }): (entry: RawSessionEntry) => void;
} {
  const evidence: HumanTimeEvidence = { human: [], unclassified: [], changes: [] };

  return {
    evidence,
    file({ sessionId: fileSessionId, isSubagent }) {
      const pendingCalls = new Map<string, string>();

      return (raw) => {
        const entry = raw as HumanTimeEntry;
        const at = toEpochMs(entry.timestamp);
        const sessionId = isSubagent ? fileSessionId : (entry.sessionId ?? fileSessionId);

        if (entry.type === "assistant") {
          for (const [id, p] of fileToolCalls(entry)) if (id) pendingCalls.set(id, p);
          return;
        }
        if (at === null) return;

        const sight = (into: MessageSighting[], text: string, extraUuid?: unknown): void => {
          into.push({
            uuids: [entry.uuid, extraUuid].filter((u): u is string => typeof u === "string"),
            text,
            at,
            sessionId,
            cwd: typeof entry.cwd === "string" && path.isAbsolute(entry.cwd) ? entry.cwd : null,
          });
        };
        const notTyped = isSubagent || entry.isMeta === true || entry.isSidechain === true;

        if (entry.type === "attachment") {
          // A message sent while Claude is working is not a user entry: it is
          // attached to the running turn.
          const a = entry.attachment;
          if (notTyped || !isRecord(a) || a["type"] !== "queued_command" || a["isMeta"] === true) return;
          const origin = originOf(a["origin"]);
          const text = textOf(a["prompt"]);
          if (origin === "human") sight(evidence.human, text, a["source_uuid"]);
          else if (origin === "none" && a["commandMode"] === "prompt") {
            sight(evidence.unclassified, text, a["source_uuid"]);
          }
          return;
        }
        if (entry.type !== "user") return;

        const content = entry.message?.content;
        const results = Array.isArray(content) ? content.filter((b) => b?.type === "tool_result") : [];
        for (const r of results) {
          const p = r.tool_use_id ? pendingCalls.get(r.tool_use_id) : undefined;
          // A refused or failed call changed nothing.
          if (p && r.is_error !== true) evidence.changes.push({ sessionId, at, path: p });
        }
        for (const p of shellChanges(entry)) evidence.changes.push({ sessionId, at, path: p });

        if (notTyped || results.length > 0 || entry.isCompactSummary === true) return;
        const origin = originOf(entry.origin);
        const text = textOf(content);
        if (origin === "human") sight(evidence.human, text);
        else if (origin === "none" && text.trim() !== "" && !OUTPUT_ECHO_RE.test(text)) {
          sight(evidence.unclassified, text);
        }
      };
    },
  };
}

// ─── Events ───────────────────────────────────────────────────────────────────

export interface RepoLookup {
  /** `owner/name` on GitHub, `host/path` elsewhere, null when there is none. */
  repo: string | null;
  /** The folder relative to the top of its checkout, with `/`; "" at the top. */
  folder: string;
  /** The folder is deleted and its repo was never recorded. */
  lost: boolean;
}

/** What a message is about: a repo, or the part of it that has a label. */
export interface HumanTarget {
  repo: string;
  label?: string;
}

/** One message a person sent: all the rule needs, and no content. */
export interface HumanEvent {
  id: string;
  /** Epoch milliseconds. */
  at: number;
  /** Named targets of the message. Each has the same share. */
  targets: HumanTarget[];
  /** Further targets, each with the same share, whose names were withheld. */
  otherTargets: number;
  /**
   * Why these targets: files changed in the turn, the session's nearest turn
   * that changed files, or the working folder.
   */
  basis: "files" | "session" | "folder" | "none";
  /** A changed file or the folder is gone, so its repo is unknown. */
  lost: boolean;
}

/** The events of one computer, as read or as exported at some moment. */
export interface HumanEventSource {
  computer: string;
  /** Epoch milliseconds. */
  exportedAt: number;
  /** `FolderLabels.hash` of the labels these events carry. */
  labelsHash: string | null;
  events: HumanEvent[];
  /** Instants of the messages with unknown origin. */
  unclassifiedAt: number[];
}

interface Message {
  id: string;
  at: number;
  cwd: string | null;
  /** Each session the message appears in: a fork repeats it in a second one. */
  sessionIds: Set<string>;
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Collapse replays, by uuid or by same instant and text; oldest first. */
function distinctMessages(sightings: readonly MessageSighting[]): Message[] {
  const known = new Map<string, Message>();
  const messages: Message[] = [];
  const ordered = [...sightings].sort(
    (a, b) => a.at - b.at || compare(a.uuids[0] ?? "", b.uuids[0] ?? "") || compare(a.sessionId, b.sessionId),
  );
  for (const s of ordered) {
    const keys = [...s.uuids.map((u) => `uuid ${u}`), `text ${s.at} ${s.text}`];
    let message = keys.map((k) => known.get(k)).find((m) => m !== undefined);
    if (!message) {
      message = { id: s.uuids[0] ?? `${s.sessionId}@${s.at}`, at: s.at, cwd: s.cwd, sessionIds: new Set() };
      messages.push(message);
    }
    message.sessionIds.add(s.sessionId);
    for (const k of keys) known.set(k, message);
  }
  return messages;
}

/** Paths changed in each message's turn: up to the session's next message. */
function changesByMessage(
  messages: readonly Message[],
  changes: readonly FileChange[],
): Map<Message, Set<string>> {
  const bySession = new Map<string, Message[]>();
  for (const m of messages) {
    for (const id of m.sessionIds) {
      const list = bySession.get(id);
      if (list) list.push(m);
      else bySession.set(id, [m]);
    }
  }
  const result = new Map<Message, Set<string>>();
  for (const c of changes) {
    const turns = bySession.get(c.sessionId) ?? [];
    // Last turn that started at or before the change (`turns` is in time order).
    let lo = 0;
    let hi = turns.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (turns[mid]!.at <= c.at) lo = mid + 1;
      else hi = mid;
    }
    const m = turns[lo - 1];
    if (!m) continue; // work no person asked for in this session
    const set = result.get(m);
    if (set) set.add(c.path);
    else result.set(m, new Set([c.path]));
  }
  return result;
}

/**
 * For each message, the index of the nearest earlier message in one of its
 * sessions that has changed files, else of the nearest later one, else null.
 * `messages` is in time order.
 */
function nearestFilesTurns(messages: readonly Message[], hasFiles: (index: number) => boolean): Array<number | null> {
  const scan = (indexes: readonly number[], nearer: (a: number, b: number) => number): Array<number | null> => {
    const lastInSession = new Map<string, number>();
    const found: Array<number | null> = messages.map(() => null);
    for (const i of indexes) {
      const ids = [...messages[i]!.sessionIds];
      const seen = ids.flatMap((id) => lastInSession.get(id) ?? []);
      if (seen.length > 0) found[i] = seen.reduce(nearer);
      if (hasFiles(i)) for (const id of ids) lastInSession.set(id, i);
    }
    return found;
  };
  const order = messages.map((_, i) => i);
  const earlier = scan(order, (a, b) => Math.max(a, b));
  const later = scan([...order].reverse(), (a, b) => Math.min(a, b));
  return order.map((i) => earlier[i] ?? later[i] ?? null);
}

/**
 * Identifies a target. GitHub names ignore case, and two clones can spell one
 * repo differently. The line break sorts before every character of a name.
 */
const targetKey = (t: HumanTarget): string => `${t.repo.toLowerCase()}\n${t.label ?? ""}`;

/** Sorted by repo and then label (none first), without repeats. */
function distinctTargets(targets: readonly HumanTarget[]): HumanTarget[] {
  const byKey = new Map<string, HumanTarget>();
  for (const t of [...targets].sort((a, b) => compare(a.repo, b.repo))) {
    if (!byKey.has(targetKey(t))) byKey.set(targetKey(t), t);
  }
  return [...byKey.entries()].sort(([a], [b]) => compare(a, b)).map(([, t]) => t);
}

export function buildHumanEvents(
  evidence: HumanTimeEvidence,
  lookup: (dir: string) => RepoLookup,
  labels: FolderLabels = NO_LABELS,
): Pick<HumanEventSource, "events" | "unclassifiedAt" | "labelsHash"> {
  const targetsOf = ({ repo, folder }: RepoLookup): HumanTarget[] => {
    if (!repo) return [];
    const label = labels.labelOf(repo, folder);
    return [label === null ? { repo } : { repo, label }];
  };
  const messages = distinctMessages(evidence.human);
  const changes = changesByMessage(messages, evidence.changes);
  const turns = messages.map((m) => {
    const files = [...(changes.get(m) ?? [])].map((p) => lookup(path.dirname(p)));
    return { files, targets: distinctTargets(files.flatMap(targetsOf)) };
  });
  const nearest = nearestFilesTurns(messages, (i) => turns[i]!.targets.length > 0);
  return {
    labelsHash: labels.hash,
    events: messages.map((m, i) => {
      const { files, targets: fileTargets } = turns[i]!;
      const folder = fileTargets.length === 0 && m.cwd ? lookup(m.cwd) : null;
      const event = (basis: HumanEvent["basis"], targets: HumanTarget[]): HumanEvent => ({
        id: m.id,
        at: m.at,
        targets,
        otherTargets: 0,
        basis,
        lost: folder?.lost === true || files.some((r) => r.lost),
      });
      if (fileTargets.length > 0) return event("files", fileTargets);
      const [folderTarget] = folder ? targetsOf(folder) : [];
      if (!folderTarget) return event("none", []);

      // A question belongs to what its session works on. This only picks the
      // part of the folder's repo: it never moves time to another repo.
      const like = nearest[i] === null ? [] : turns[nearest[i]!]!.targets;
      const inRepo = like.filter((t) => t.repo.toLowerCase() === folderTarget.repo.toLowerCase());
      const sameAsFolder = inRepo.length === 1 && targetKey(inRepo[0]!) === targetKey(folderTarget);
      return inRepo.length === 0 || sameAsFolder ? event("folder", [folderTarget]) : event("session", inRepo);
    }),
    unclassifiedAt: distinctMessages(evidence.unclassified).map((m) => m.at),
  };
}

/** True for a GitHub repo of one of `owners`; with no owners, for every repo. */
function ownerFilter(owners: readonly string[]): (repo: string) => boolean {
  const wanted = new Set(owners.map((o) => o.toLowerCase()));
  return (repo) => {
    const parts = repo.split("/");
    // Three or more parts name another host, which has its own owners.
    return wanted.size === 0 || (parts.length === 2 && wanted.has(parts[0]!.toLowerCase()));
  };
}

/** Replace the targets in other owners' repos by their number. */
export function withholdOtherOwners(event: HumanEvent, owners: readonly string[]): HumanEvent {
  const all = distinctTargets(event.targets);
  const isShown = ownerFilter(owners);
  const targets = all.filter((t) => isShown(t.repo));
  return { ...event, targets, otherTargets: event.otherTargets + all.length - targets.length };
}

// ─── The export file ──────────────────────────────────────────────────────────

/** What `human-time-events` writes and `human-time --import` reads. */
export interface HumanEventFile {
  schema: 1;
  kind: "human-time-events";
  method: typeof HUMAN_TIME_METHOD;
  computer: string;
  exportedAt: string;
  labelsHash: string | null;
  events: Array<Omit<HumanEvent, "at"> & { at: string }>;
  unclassifiedAt: string[];
}

const iso = (at: number): string => new Date(at).toISOString();

export function toHumanEventFile(source: HumanEventSource, owners: readonly string[]): HumanEventFile {
  return {
    schema: 1,
    kind: "human-time-events",
    method: HUMAN_TIME_METHOD,
    computer: source.computer,
    exportedAt: iso(source.exportedAt),
    labelsHash: source.labelsHash,
    events: source.events.map((e) => ({ ...withholdOtherOwners(e, owners), at: iso(e.at) })),
    unclassifiedAt: source.unclassifiedAt.map(iso),
  };
}

/**
 * Check and read an export file. Throws on anything unexpected: skipping a bad
 * event would silently move its minutes to other messages.
 */
export function parseHumanEventFile(data: unknown): HumanEventSource {
  const fail = (what: string): never => {
    throw new Error(`not a usable human-time event file: ${what}`);
  };
  const instant = (v: unknown, what: string): number => {
    const ms = typeof v === "string" ? Date.parse(v) : NaN;
    return Number.isNaN(ms) ? fail(what) : ms;
  };
  if (!isRecord(data) || data["kind"] !== "human-time-events" || data["schema"] !== 1) return fail("kind or schema");
  if (data["method"] !== HUMAN_TIME_METHOD) return fail("made for another method");
  const { computer, events, unclassifiedAt, labelsHash } = data;
  if (typeof computer !== "string" || computer === "") return fail("computer");
  if (!Array.isArray(events) || !Array.isArray(unclassifiedAt)) return fail("events or unclassifiedAt");
  if (labelsHash !== null && !(typeof labelsHash === "string" && /^[0-9a-f]{64}$/.test(labelsHash))) return fail("labelsHash");
  const target = (v: unknown, where: string): HumanTarget => {
    if (!isRecord(v)) return fail(where);
    const { repo, label } = v;
    if (typeof repo !== "string" || repo === "") return fail(where);
    if (label === undefined) return { repo };
    return isLabel(label) ? { repo, label } : fail(where);
  };
  return {
    computer,
    labelsHash,
    exportedAt: instant(data["exportedAt"], "exportedAt"),
    unclassifiedAt: unclassifiedAt.map((v) => instant(v, "unclassifiedAt")),
    events: events.map((e: unknown, i) => {
      const where = `event ${i}`;
      if (!isRecord(e)) return fail(where);
      const { id, targets, otherTargets, basis, lost } = e;
      if (typeof id !== "string" || id === "" || typeof lost !== "boolean") return fail(where);
      if (!Array.isArray(targets)) return fail(where);
      if (typeof otherTargets !== "number" || !Number.isSafeInteger(otherTargets) || otherTargets < 0) return fail(where);
      if (basis !== "files" && basis !== "session" && basis !== "folder" && basis !== "none") return fail(where);
      if ((basis === "none") !== (targets.length + otherTargets === 0)) return fail(where);
      return {
        id,
        at: instant(e["at"], where),
        targets: distinctTargets(targets.map((v) => target(v, where))),
        otherTargets,
        basis,
        lost,
      };
    }),
  };
}

// ─── The rule ─────────────────────────────────────────────────────────────────

export interface HumanTimeOptions {
  /** First and last day, `YYYY-MM-DD` in `tz`, both inclusive. */
  since: string;
  until: string;
  capMinutes: number;
  tz: string;
  /** GitHub owners to report by name; empty reports every repo. */
  owners: readonly string[];
}

export interface HumanTimeRow {
  date: string;
  repo: string;
  /** Absent for the part of the repo that no label covers. */
  label?: string;
  minutes: number;
  messages: number;
  messagesByBasis: { files: number; session: number; folder: number };
}

export interface HumanTimeReport {
  schema: 1;
  method: typeof HUMAN_TIME_METHOD;
  since: string;
  until: string;
  capMinutes: number;
  tz: string;
  rows: HumanTimeRow[];
  unassigned: Array<{ date: string; minutes: number; messages: number }>;
  excluded: { minutes: number; messages: number };
  /** `rows` plus `unassigned`, under other caps. */
  sensitivity: Array<{ capMinutes: number; minutes: number }>;
  coverage: {
    unclassifiedMessages: number;
    /** Messages with a changed file or folder whose repo can no longer be told. */
    lostFolderMessages: number;
    /** First and last message known at all, not in the range. */
    firstMessageAt: string | null;
    lastMessageAt: string | null;
    /** Per computer, so a missing or old export shows. */
    computers: Array<{
      computer: string;
      exportedAt: string;
      firstMessageAt: string | null;
      lastMessageAt: string | null;
      /** Label files behind this computer's messages in the range; null: none. */
      labelsHashes: Array<string | null>;
    }>;
  };
}

interface MergedEvent {
  event: HumanEvent;
  source: HumanEventSource;
}

/**
 * How much a sighting knows about the repo. "session" and "folder" know the
 * same repo and differ only by label, so there the newer sighting decides.
 */
const BASIS_RANK = { files: 0, session: 1, folder: 1, none: 2 } as const;

/**
 * One time-ordered sequence without repeats. The same message can come from two
 * exports of one computer, or from a session continued on another. Keep the
 * sighting that knows most about the repo, then the newest: an early export can
 * predate the end of the turn.
 */
function mergeEvents(sources: readonly HumanEventSource[]): MergedEvent[] {
  const best = new Map<string, MergedEvent>();
  for (const source of sources) {
    for (const event of source.events) {
      const old = best.get(event.id);
      const order = old
        ? Number(event.lost) - Number(old.event.lost) ||
          BASIS_RANK[event.basis] - BASIS_RANK[old.event.basis] ||
          old.source.exportedAt - source.exportedAt ||
          compare(source.computer, old.source.computer)
        : -1;
      if (order < 0) best.set(event.id, { event, source });
    }
  }
  return [...best.values()].sort((a, b) => a.event.at - b.event.at || compare(a.event.id, b.event.id));
}

function computerCoverage(
  sources: readonly HumanEventSource[],
  usedInRange: ReadonlySet<HumanEventSource>,
): HumanTimeReport["coverage"]["computers"] {
  const byComputer = new Map<string, HumanEventSource[]>();
  for (const s of sources) byComputer.set(s.computer, [...(byComputer.get(s.computer) ?? []), s]);
  return [...byComputer.entries()]
    .sort(([a], [b]) => compare(a, b))
    .map(([computer, own]) => {
      const events = mergeEvents(own).map((m) => m.event);
      return {
        computer,
        exportedAt: iso(own.reduce((max, s) => Math.max(max, s.exportedAt), -Infinity)),
        firstMessageAt: events[0] ? iso(events[0].at) : null,
        lastMessageAt: events.length > 0 ? iso(events.at(-1)!.at) : null,
        labelsHashes: [...new Set(own.filter((s) => usedInRange.has(s)).map((s) => s.labelsHash))].sort((a, b) =>
          compare(a ?? "", b ?? ""),
        ),
      };
    });
}

/** True when the messages in the range were labelled with different files. */
export function hasMixedLabels(report: HumanTimeReport): boolean {
  return new Set(report.coverage.computers.flatMap((c) => c.labelsHashes)).size > 1;
}

/** Whole milliseconds inside, three decimals (0.06 s) in the output. */
const toMinutes = (ms: number): number => Math.round(ms / 60) / 1000;

export function computeHumanTime(sources: readonly HumanEventSource[], opts: HumanTimeOptions): HumanTimeReport {
  const dayFormat = new Intl.DateTimeFormat("en-CA", {
    timeZone: opts.tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const dayOf = (at: number): string => dayFormat.format(at);
  const inRange = (day: string): boolean => day >= opts.since && day <= opts.until;

  const merged = mergeEvents(sources);
  const events = merged.map((m) => m.event);
  const usedInRange = new Set<HumanEventSource>();
  const rows = new Map<string, { date: string; target: HumanTarget; ms: number; files: number; session: number; folder: number }>();
  const unassigned = new Map<string, { ms: number; messages: number }>();
  const excluded = { ms: 0, messages: 0 };
  const sensitivityMs = HUMAN_TIME_SENSITIVITY_CAPS.map(() => 0);
  const spelling = new Map<string, string>();
  let lostFolderMessages = 0;

  events.forEach((full, i) => {
    const date = dayOf(full.at);
    if (!inRange(date)) return;
    usedInRange.add(merged[i]!.source);
    // The gap comes from all known messages, so a range does not depend on its start.
    const gap = i === 0 ? Infinity : full.at - events[i - 1]!.at;
    const creditMs = (capMinutes: number): number => Math.min(gap, Math.round(capMinutes * 60_000));

    const event = withholdOtherOwners(full, opts.owners);
    if (event.lost) lostFolderMessages++;
    if (event.basis === "none") {
      const day = unassigned.get(date) ?? { ms: 0, messages: 0 };
      day.ms += creditMs(opts.capMinutes);
      day.messages++;
      unassigned.set(date, day);
      HUMAN_TIME_SENSITIVITY_CAPS.forEach((cap, c) => (sensitivityMs[c]! += creditMs(cap)));
      return;
    }

    // Equal parts in whole milliseconds; the first repos take the remainder.
    // Named targets come first, so the result is the same whether the other names
    // were withheld at export or only here.
    const parts = event.targets.length + event.otherTargets;
    const part = (ms: number, index: number): number =>
      Math.floor(ms / parts) + (index < ms % parts ? 1 : 0);

    event.targets.forEach((target, index) => {
      const ms = part(creditMs(opts.capMinutes), index);
      const repoKey = target.repo.toLowerCase();
      const seen = spelling.get(repoKey);
      if (seen === undefined || target.repo < seen) spelling.set(repoKey, target.repo);
      const key = `${date} ${targetKey(target)}`;
      const row = rows.get(key) ?? { date, target, ms: 0, files: 0, session: 0, folder: 0 };
      row.ms += ms;
      // Equal parts always tie, so the message counts for the first target by name.
      if (index === 0 && event.basis !== "none") row[event.basis]++;
      rows.set(key, row);
      HUMAN_TIME_SENSITIVITY_CAPS.forEach((cap, c) => (sensitivityMs[c]! += part(creditMs(cap), index)));
    });
    for (let index = event.targets.length; index < parts; index++) {
      excluded.ms += part(creditMs(opts.capMinutes), index);
    }
    if (event.targets.length === 0) excluded.messages++;
  });

  const unclassified = new Set(sources.flatMap((s) => s.unclassifiedAt));
  return {
    schema: 1,
    method: HUMAN_TIME_METHOD,
    since: opts.since,
    until: opts.until,
    capMinutes: opts.capMinutes,
    tz: opts.tz,
    rows: [...rows.values()]
      .sort((a, b) => compare(a.date, b.date) || compare(targetKey(a.target), targetKey(b.target)))
      .map((r) => ({
        date: r.date,
        repo: spelling.get(r.target.repo.toLowerCase())!,
        ...(r.target.label === undefined ? {} : { label: r.target.label }),
        minutes: toMinutes(r.ms),
        messages: r.files + r.session + r.folder,
        messagesByBasis: { files: r.files, session: r.session, folder: r.folder },
      })),
    unassigned: [...unassigned.entries()]
      .sort(([a], [b]) => compare(a, b))
      .map(([date, d]) => ({ date, minutes: toMinutes(d.ms), messages: d.messages })),
    excluded: { minutes: toMinutes(excluded.ms), messages: excluded.messages },
    sensitivity: HUMAN_TIME_SENSITIVITY_CAPS.map((capMinutes, c) => ({
      capMinutes,
      minutes: toMinutes(sensitivityMs[c]!),
    })),
    coverage: {
      unclassifiedMessages: [...unclassified].filter((at) => inRange(dayOf(at))).length,
      lostFolderMessages,
      firstMessageAt: events[0] ? iso(events[0].at) : null,
      lastMessageAt: events.length > 0 ? iso(events.at(-1)!.at) : null,
      computers: computerCoverage(sources, usedInRange),
    },
  };
}
