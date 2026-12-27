/**
 * `human-time` / `human-time-events` through the real CLI, and the recording of
 * checkout folders in `collect`: real files, a real store, invented names.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { paths } from "@claude-stats/core/paths";
import type { HumanEventFile, HumanTimeReport } from "@claude-stats/core/humanTime";
import { buildCli } from "../cli/index.js";
import { collect } from "../aggregator/index.js";
import { createRepoResolver } from "../humanTime/repos.js";
import { repoNameAt, repoNameFromRemote } from "../git.js";
import { Store } from "../store/index.js";

let tmp: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cs-human-time-")));
});
afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  fs.rmSync(tmp, { recursive: true, force: true });
  // HOME is the suite's temp home (vitest.global-home.ts).
  fs.rmSync(paths.projectsDir, { recursive: true, force: true });
  fs.mkdirSync(paths.projectsDir, { recursive: true });
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(paths.statsDb + suffix, { force: true });
});

function repo(name: string, url: string): string {
  const root = path.join(tmp, name);
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  fs.writeFileSync(path.join(root, ".git", "config"), `[remote "origin"]\n\turl = ${url}\n`);
  return root;
}
function worktree(main: string, name: string): string {
  const root = path.join(tmp, name);
  const meta = path.join(main, ".git", "worktrees", name);
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(meta, { recursive: true });
  fs.writeFileSync(path.join(meta, "commondir"), "../..\n");
  fs.writeFileSync(path.join(root, ".git"), `gitdir: ${meta}\n`);
  return root;
}
function transcript(cwd: string, name = "s1"): void {
  const dir = path.join(paths.projectsDir, "-p");
  fs.mkdirSync(dir, { recursive: true });
  const line = { type: "user", uuid: `u-${name}`, sessionId: name, timestamp: "2026-03-10T09:00:00Z", cwd,
    origin: { kind: "human" }, message: { role: "user", content: "PRIVATE-TEXT" } };
  fs.writeFileSync(path.join(dir, `${name}.jsonl`), `not json\n${JSON.stringify(line)}\n`);
}
async function run(...args: string[]): Promise<string> {
  let out = "";
  vi.spyOn(process.stdout, "write").mockImplementation((s) => ((out += String(s)), true));
  const program = await buildCli();
  await program.parseAsync(["node", "claude-stats", ...args]);
  return out;
}
const DAY = ["--since", "2026-03-10", "--until", "2026-03-10", "--tz", "UTC", "--json"];

describe("repo names", () => {
  it.each([
    ["https://github.com/acme/alpha.git", "acme/alpha"],
    ["https://user:token@github.com/acme/alpha", "acme/alpha"],
    ["git@github.com:acme/alpha.git", "acme/alpha"],
    ["git@github.com-work:acme/alpha.git", "acme/alpha"],
    ["ssh://git@ssh.github.com:443/acme/alpha.git", "acme/alpha"],
    ["git@Git.Example.com:group/sub/alpha.git", "git.example.com/group/sub/alpha"],
    ["https://git.example.com:8443/acme/alpha/", "git.example.com/acme/alpha"],
    ["https://github.com.evil.example/acme/alpha", "github.com.evil.example/acme/alpha"],
    ["host:alpha.git", null],
    ["nonsense", null],
  ])("%s -> %s", (url, expected) => expect(repoNameFromRemote(url)).toBe(expected));

  it("resolves worktrees, submodules and clones of a local clone", () => {
    const main = repo("alpha", "git@github.com:acme/alpha.git");
    expect(repoNameAt(worktree(main, "alpha-wt"))).toBe("acme/alpha");
    expect(repoNameAt(repo("copy", main))).toBe("acme/alpha");
    const module = path.join(main, "lib");
    fs.mkdirSync(module);
    fs.mkdirSync(path.join(main, ".git", "modules", "lib"), { recursive: true });
    fs.writeFileSync(path.join(module, ".git"), "gitdir: ../.git/modules/lib\n");
    fs.writeFileSync(path.join(main, ".git", "modules", "lib", "config"), '[remote "origin"]\n\turl = https://github.com/acme/lib\n');
    expect(repoNameAt(module)).toBe("acme/lib");
  });

  it("does not loop on a clone of itself", () => {
    expect(repoNameAt(repo("self", path.join(tmp, "self")))).toBeNull();
  });
});

describe("deleted worktrees", () => {
  it("collect records the repo, and a later run still knows it", async () => {
    const wt = worktree(repo("alpha", "git@github.com:acme/alpha.git"), "alpha-wt");
    fs.mkdirSync(path.join(wt, "src"));
    transcript(path.join(wt, "src"));
    const store = new Store();
    try {
      await collect(store);
      expect([...store.getRepoRoots()]).toEqual([[wt, "acme/alpha"]]);
    } finally {
      store.close();
    }
    fs.rmSync(wt, { recursive: true });
    const report = JSON.parse(await run("human-time", ...DAY)) as HumanTimeReport;
    expect(report.rows.map((r) => r.repo)).toEqual(["acme/alpha"]);
    expect(report.coverage.lostFolderMessages).toBe(0);
  });

  it("says so when the folder was never seen", async () => {
    transcript(path.join(tmp, "never-seen"));
    const report = JSON.parse(await run("human-time", ...DAY)) as HumanTimeReport;
    expect(report.unassigned).toEqual([{ date: "2026-03-10", minutes: 10, messages: 1 }]);
    expect(report.coverage.lostFolderMessages).toBe(1);
  });

  it("believes the disk over the record when a folder is reused", () => {
    const root = repo("alpha", "git@github.com:acme/alpha.git");
    const saved = new Map([[root, "acme/old"]]);
    const store = { getRepoRoots: () => new Map(saved), upsertRepoRoots: (m: ReadonlyMap<string, string>) => m.forEach((v, k) => saved.set(k, v)) };
    const resolver = createRepoResolver(store);
    expect(resolver.lookup(path.join(root, "deleted", "dir"))).toEqual({ repo: "acme/alpha", folder: "deleted/dir", lost: false });
    resolver.save();
    expect(saved.get(root)).toBe("acme/alpha");
  });
});

describe("--labels", () => {
  const labels = (): string => {
    const file = path.join(tmp, "labels.json");
    fs.writeFileSync(file, JSON.stringify({ schema: 1, labels: [{ repo: "acme/alpha", path: "topics/widget", label: "gizmo" }] }));
    return file;
  };
  const labelled = async (): Promise<unknown[]> => {
    const r = JSON.parse(await run("human-time", ...DAY, "--labels", labels())) as HumanTimeReport;
    return r.rows.map((x) => [x.repo, x.label]);
  };

  it("matches in a worktree as in the main checkout, also after it was deleted", async () => {
    const wt = worktree(repo("alpha", "git@github.com:acme/alpha.git"), "alpha-wt");
    fs.mkdirSync(path.join(wt, "topics", "widget"), { recursive: true });
    transcript(path.join(wt, "topics", "widget"));
    expect(await labelled()).toEqual([["acme/alpha", "gizmo"]]);
    fs.rmSync(wt, { recursive: true });
    expect(await labelled()).toEqual([["acme/alpha", "gizmo"]]);
  });

  it("matches in a deleted worktree inside the main checkout that was never recorded", async () => {
    transcript(path.join(repo("alpha", "git@github.com:acme/alpha.git"), ".claude", "worktrees", "w1", "topics", "widget"));
    expect(await labelled()).toEqual([["acme/alpha", "gizmo"]]);
  });

  it("exports the label but not the folder, and warns about an unlabelled computer", async () => {
    transcript(path.join(repo("alpha", "git@github.com:acme/alpha.git"), "topics", "widget"));
    const out = await run("human-time-events", "--owner", "acme", "--labels", labels());
    expect(out).toContain("gizmo");
    expect(out).not.toMatch(/topics|widget/);
    const exported = JSON.parse(out) as HumanEventFile;
    const file = path.join(tmp, "other.json");
    fs.writeFileSync(file, JSON.stringify({ ...exported, computer: "other", events: [{ ...exported.events[0]!, id: "o" }] }));

    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    JSON.parse(await run("human-time", ...DAY, "--import", file, "--labels", labels()));
    expect(errors).not.toHaveBeenCalled();
    JSON.parse(await run("human-time", ...DAY, "--import", file));
    expect(errors.mock.calls.join()).toContain("different label files");
  });

  it.each([["human-time", ...DAY], ["human-time-events", "--owner", "acme"]])("%s prints nothing for an unusable file", async (...args) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const file = path.join(tmp, "bad-labels.json");
    fs.writeFileSync(file, '{"schema":1}');
    expect(await run(...args, "--labels", file)).toBe("");
    expect(process.exitCode).toBe(1);
    expect(errors.mock.calls.join()).toContain("bad-labels.json");
  });
});

describe("the commands", () => {
  it("an export from one computer joins the sequence on another", async () => {
    transcript(repo("alpha", "git@github.com:acme/alpha.git"));
    const exported = JSON.parse(await run("human-time-events", "--owner", "acme")) as HumanEventFile;
    expect(exported.events).toHaveLength(1);
    expect(JSON.stringify(exported)).not.toMatch(/PRIVATE-TEXT|"s1"|cs-human-time/);

    const other = { ...exported, computer: "other", events: [{ ...exported.events[0]!, id: "o", at: "2026-03-10T09:03:00.000Z" }] };
    const file = path.join(tmp, "other.json");
    fs.writeFileSync(file, JSON.stringify(other));
    const report = JSON.parse(await run("human-time", ...DAY, "--import", file)) as HumanTimeReport;
    expect(report.rows).toEqual([
      { date: "2026-03-10", repo: "acme/alpha", minutes: 13, messages: 2, messagesByBasis: { files: 0, session: 0, folder: 2 } },
    ]);
    expect(report.coverage.computers).toHaveLength(2);
  });

  it("prints no report when an import is unusable", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const file = path.join(tmp, "bad.json");
    fs.writeFileSync(file, "{}");
    expect(await run("human-time", ...DAY, "--import", file)).toBe("");
    expect(process.exitCode).toBe(1);
    expect(errors.mock.calls.join()).toContain("bad.json");
  });

  it("names no repo unless an owner is given for export", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(process, "exit").mockImplementation((() => { throw new Error("exit"); }) as never);
    await expect(run("human-time-events")).rejects.toThrow("exit");
  });

  it.each([
    ["--since", "2026-02-30"],
    ["--cap-minutes", "0"],
    ["--tz", "Mars/Base"],
  ])("rejects %s %s", async (flag, value) => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(process, "exit").mockImplementation((() => { throw new Error("exit"); }) as never);
    await expect(run("human-time", ...DAY, flag, value)).rejects.toThrow("exit");
  });

  it("rejects a range that ends before it starts", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await run("human-time", ...DAY, "--until", "2026-03-09")).toBe("");
    expect(process.exitCode).toBe(1);
  });
});
