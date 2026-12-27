/**
 * Input of `claude-stats human-time`: this computer's events, from the
 * transcripts on disk, and other computers' events, from files they exported.
 * How a file gets from one computer to another is not decided here. The transcripts are read directly because
 * the database holds no user entries; it supplies only the repos of folders
 * that are gone.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import type { RawSessionEntry } from "@claude-stats/core/types";
import {
  buildHumanEvents,
  createHumanTimeExtractor,
  parseHumanEventFile,
  type HumanEventSource,
  type HumanTimeEvidence,
} from "@claude-stats/core/humanTime";
import { NO_LABELS, parseFolderLabels, type FolderLabels } from "@claude-stats/core/humanTimeLabels";
import { discoverSessionFiles } from "../scanner/index.js";
import type { Store } from "../store/index.js";
import { createRepoResolver } from "./repos.js";

const COMPUTER_ID_KEY = "human_time_computer_id";

/**
 * Cheap test that saves parsing most of a transcript. It may let a useless line
 * through, but must never drop one the extractor reads.
 */
const RELEVANT_LINE_RE = /"type"\s*:\s*"(?:user|queued_command)"|"(?:Edit|Write|MultiEdit|NotebookEdit)"/;

export async function readHumanTimeEvidence(): Promise<HumanTimeEvidence> {
  const extractor = createHumanTimeExtractor();
  for (const file of discoverSessionFiles()) {
    const add = extractor.file({
      sessionId: file.parentSessionId ?? path.basename(file.filePath, ".jsonl"),
      isSubagent: file.isSubagent,
    });
    const lines = readline.createInterface({
      input: fs.createReadStream(file.filePath, { encoding: "utf8" }),
      crlfDelay: Infinity,
    });
    for await (const line of lines) {
      if (!RELEVANT_LINE_RE.test(line)) continue;
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        continue; // a partial last line, or damage `collect` already reports
      }
      if (typeof entry === "object" && entry !== null) add(entry as RawSessionEntry);
    }
  }
  return extractor.evidence;
}

/** This computer's events. Also records the checkouts seen, for later runs. */
export async function readLocalEvents(
  store: Store,
  labels: FolderLabels = NO_LABELS,
  now: () => number = Date.now,
): Promise<HumanEventSource> {
  const evidence = await readHumanTimeEvidence();
  const repos = createRepoResolver(store);
  const events = buildHumanEvents(evidence, repos.lookup, labels);
  store.transaction(() => repos.save());
  return { computer: computerId(store), exportedAt: now(), ...events };
}

/** A random id kept in the database: a host name could identify a person. */
function computerId(store: Store): string {
  const existing = store.getMeta(COMPUTER_ID_KEY);
  if (existing) return existing;
  const id = randomUUID();
  store.setMeta(COMPUTER_ID_KEY, id);
  return id;
}

/** Parse a JSON input file; an error names the file. */
function readInput<T>(filePath: string, parse: (data: unknown) => T): T {
  try {
    return parse(JSON.parse(fs.readFileSync(filePath, "utf8")));
  } catch (err) {
    throw new Error(`${filePath}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Another computer's export. */
export const readEventFile = (filePath: string): HumanEventSource => readInput(filePath, parseHumanEventFile);

export const readLabelFile = (filePath: string): FolderLabels => readInput(filePath, parseFolderLabels);
