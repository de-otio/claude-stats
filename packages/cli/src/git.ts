/**
 * Git utilities — reads metadata from .git/ directly without spawning a process.
 */
import fs from "fs";
import path from "path";

/**
 * Return the URL of the "origin" remote for the git repo at projectPath,
 * or null if the directory is not a git repo or has no origin remote.
 *
 * Reads .git/config directly; no shell execution.
 */
export function getGitRemoteUrl(projectPath: string): string | null {
  return readOriginUrl(path.join(projectPath, ".git"));
}

/** The "origin" URL in `<gitDir>/config`, or null. */
function readOriginUrl(gitDir: string): string | null {
  try {
    const config = fs.readFileSync(path.join(gitDir, "config"), "utf8");
    // Match the [remote "origin"] section, then capture the url line.
    // The section ends at the next [ or end-of-file.
    const sectionMatch = config.match(/\[remote\s+"origin"\]([\s\S]*?)(?=\[|$)/);
    if (!sectionMatch) return null;
    const urlMatch = sectionMatch[1]!.match(/^\s*url\s*=\s*(.+)$/m);
    return urlMatch ? urlMatch[1]!.trim() : null;
  } catch {
    return null;
  }
}

/**
 * The repo a remote URL names: `owner/name` on GitHub, `host/path` on any other
 * host (so a GitLab group never passes for a GitHub owner of the same name).
 * Credentials and ports are dropped. Null when the URL has no owner part.
 */
export function repoNameFromRemote(url: string): string | null {
  const m =
    /^[a-z][a-z0-9+.-]*:\/\/(?:[^/]*@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(url) ??
    /^(?:[^/@]*@)?([^/:@]+):(.+)$/.exec(url);
  if (!m) return null;
  const host = m[1]!.toLowerCase();
  const segments = m[2]!.replace(/[?#].*$/, "").split("/").filter((s) => s !== "");
  const last = segments.pop()?.replace(/\.git$/i, "");
  if (!last || segments.length === 0) return null;
  const name = [...segments, last].join("/");
  // `github.com-<label>` is the usual ssh-config alias for a second account.
  const isGitHub = host === "github.com" || host === "ssh.github.com" || host.startsWith("github.com-");
  return isGitHub && segments.length === 1 ? name : `${host}/${name}`;
}

/** Directory holding `config` for the checkout at `root`, or null. */
function gitConfigDir(root: string): string | null {
  const dotGit = path.join(root, ".git");
  try {
    if (fs.statSync(dotGit).isDirectory()) return dotGit;
    // Linked worktree or submodule: `.git` is a file naming the real directory,
    // and a worktree's directory points on to the one it shares.
    const gitDir = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, "utf8"))?.[1]?.trim();
    if (!gitDir) return null;
    const resolved = path.resolve(root, gitDir);
    const common = path.join(resolved, "commondir");
    return fs.existsSync(common) ? path.resolve(resolved, fs.readFileSync(common, "utf8").trim()) : resolved;
  } catch {
    return null;
  }
}

/**
 * Repo name of the checkout whose top folder is `root` (worktrees count as
 * their repo), or null without a usable "origin". A clone of a local clone is
 * followed to the repo behind it.
 */
export function repoNameAt(root: string, maxHops = 3): string | null {
  // A bare repo has its config at the top.
  const url = readOriginUrl(gitConfigDir(root) ?? root);
  if (!url) return null;
  const local = url.startsWith("file://") ? url.slice("file://".length) : url;
  if (path.isAbsolute(local) || local.startsWith(".")) {
    return maxHops > 0 ? repoNameAt(path.resolve(root, local), maxHops - 1) : null;
  }
  return repoNameFromRemote(url);
}
