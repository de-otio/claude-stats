/**
 * Folder labels for `human-time`: which part of a repo a folder belongs to.
 * Labels are applied where the transcripts are, because paths never leave the
 * computer.
 */
import { createHash } from "node:crypto";
import { isRecord } from "./parser/touchedFiles.js";

export interface FolderLabels {
  /**
   * Hash of the entries, independent of their order and of the file's layout.
   * Null without entries, which is the same as using no label file.
   */
  hash: string | null;
  /** Label of a folder, given relative to the repo root with `/`; or null. */
  labelOf(repo: string, folder: string): string | null;
}

export const NO_LABELS: FolderLabels = { hash: null, labelOf: () => null };

/** Control characters would break the keys the rule groups by. */
export const isLabel = (v: unknown): v is string =>
  typeof v === "string" && v.trim() !== "" && !/\p{Cc}/u.test(v);

/** `{ "schema": 1, "labels": [{ "repo", "path", "label" }] }`; throws when invalid. */
export function parseFolderLabels(data: unknown): FolderLabels {
  const fail = (what: string): never => {
    throw new Error(`not a usable label file: ${what}`);
  };
  if (!isRecord(data) || data["schema"] !== 1 || !Array.isArray(data["labels"])) {
    return fail("expected schema 1 and a list of labels");
  }

  /** Repo in lower case (GitHub names ignore case) → folder → label. */
  const byRepo = new Map<string, Map<string, string>>();
  data["labels"].forEach((entry: unknown, i) => {
    const where = `entry ${i + 1}`;
    if (!isRecord(entry)) return fail(where);
    const { repo, path, label } = entry;
    if (typeof repo !== "string" || !/^[^/\s]+(?:\/[^/\s]+)+$/.test(repo)) return fail(`${where}: repo must be owner/name`);
    if (!isLabel(label)) return fail(`${where}: label`);
    if (typeof path !== "string" || /^[a-z]:/i.test(path) || path.includes("\\")) return fail(`${where}: path`);
    const folder = path.replace(/\/$/, "");
    // Also catches an absolute path, whose first segment is empty.
    if (folder.split("/").some((s) => s === "" || s === "." || s === "..")) {
      return fail(`${where}: path must be a folder relative to the repo root, without "." or ".."`);
    }
    const folders = byRepo.get(repo.toLowerCase()) ?? new Map<string, string>();
    if (folders.has(folder)) return fail(`${where}: repeats an earlier repo and path`);
    folders.set(folder, label);
    byRepo.set(repo.toLowerCase(), folders);
  });

  const entries = [...byRepo].flatMap(([repo, folders]) =>
    [...folders].map(([folder, label]) => JSON.stringify([repo, folder, label])),
  );
  return {
    hash: entries.length === 0 ? null : createHash("sha256").update(entries.sort().join("\n")).digest("hex"),
    labelOf(repo, folder) {
      const folders = byRepo.get(repo.toLowerCase());
      if (!folders) return null;
      // From the folder up, whole segments at a time: the longest match is first.
      for (let f = folder; f !== ""; f = f.slice(0, Math.max(0, f.lastIndexOf("/")))) {
        const label = folders.get(f);
        if (label !== undefined) return label;
      }
      return null;
    },
  };
}
