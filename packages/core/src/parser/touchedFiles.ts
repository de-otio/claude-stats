/** Which files and folders a transcript entry shows being written. Pure. */
import path from "node:path";
import type { RawSessionEntry } from "../types.js";

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const FILE_TOOLS: Record<string, string> = {
  Edit: "file_path",
  Write: "file_path",
  MultiEdit: "file_path",
  NotebookEdit: "notebook_path",
};

function absolute(p: unknown, cwd: string | undefined): string | null {
  if (typeof p !== "string" || p === "") return null;
  if (path.isAbsolute(p)) return p;
  return cwd ? path.resolve(cwd, p) : null;
}

/** Files a shell command changed, as Claude Code recorded them on its result. */
export function shellChanges(entry: RawSessionEntry): string[] {
  const result = (entry as { toolUseResult?: unknown }).toolUseResult;
  if (!isRecord(result) || !isRecord(result["bashEditDiff"])) return [];
  const diff = result["bashEditDiff"];
  const changed = Array.isArray(diff["changedFiles"]) ? diff["changedFiles"] : [];
  const files = Array.isArray(diff["files"]) ? diff["files"] : [];
  return [...changed, ...files.map((f) => (isRecord(f) ? f["filePath"] : null))]
    .map((p) => absolute(p, entry.cwd))
    .filter((p) => p !== null);
}

/** `[tool call id, path]` of each file-writing tool call in an assistant entry. */
export function fileToolCalls(entry: RawSessionEntry): Array<[string | undefined, string]> {
  const content = entry.message?.content;
  if (!Array.isArray(content)) return [];
  const calls: Array<[string | undefined, string]> = [];
  for (const block of content) {
    if (block?.type !== "tool_use" || !block.name || !isRecord(block.input)) continue;
    const key = Object.hasOwn(FILE_TOOLS, block.name) ? FILE_TOOLS[block.name]! : null;
    const p = key ? absolute(block.input[key], entry.cwd) : null;
    if (p) calls.push([block.id, p]);
  }
  return calls;
}

/**
 * Directories an entry shows work in: its cwd and the folders of files it
 * writes. `collect` resolves these to repos while they still exist.
 */
export function touchedDirs(entry: RawSessionEntry): string[] {
  const dirs = typeof entry.cwd === "string" && path.isAbsolute(entry.cwd) ? [entry.cwd] : [];
  const files =
    entry.type === "assistant"
      ? fileToolCalls(entry).map(([, p]) => p)
      : entry.type === "user"
        ? shellChanges(entry)
        : [];
  return [...dirs, ...files.map((p) => path.dirname(p))];
}
