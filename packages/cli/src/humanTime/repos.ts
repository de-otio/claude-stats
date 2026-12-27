/** Folder → repo and place in it, from disk or from what an earlier run recorded. */
import fs from "node:fs";
import path from "node:path";
import type { RepoLookup } from "@claude-stats/core/humanTime";
import type { Store } from "../store/index.js";
import { repoNameAt } from "../git.js";

export interface RepoResolver {
  lookup(dir: string): RepoLookup;
  /** Write newly seen checkout folders to the store. */
  save(): void;
}

interface Checkout {
  root: string;
  repo: string;
}

/**
 * Where Claude Code puts its own worktrees, inside the main checkout. A deleted
 * one that was never recorded resolves to the main checkout: the right repo,
 * but the folder has to be taken from the worktree's top.
 */
const INNER_WORKTREE_RE = /^\.claude\/worktrees\/[^/]+(?:\/|$)/;

/** Results are cached for the life of the resolver: use one per run. */
export function createRepoResolver(store: Pick<Store, "getRepoRoots" | "upsertRepoRoots">): RepoResolver {
  const recorded = store.getRepoRoots();
  const unsaved = new Map<string, string>();
  const cache = new Map<string, Checkout | null>();

  /** Innermost checkout containing `dir`; null when there is none with a repo. */
  const checkoutOf = (dir: string): Checkout | null => {
    const cached = cache.get(dir);
    if (cached !== undefined) return cached;
    let checkout: Checkout | null;
    if (fs.existsSync(path.join(dir, ".git"))) {
      const repo = repoNameAt(dir);
      checkout = repo ? { root: dir, repo } : null;
      if (repo && recorded.get(dir) !== repo) {
        recorded.set(dir, repo);
        unsaved.set(dir, repo);
      }
    } else if (recorded.has(dir) && !fs.existsSync(dir)) {
      checkout = { root: dir, repo: recorded.get(dir)! };
    } else {
      const parent = path.dirname(dir);
      checkout = parent === dir ? null : checkoutOf(parent);
    }
    cache.set(dir, checkout);
    return checkout;
  };

  return {
    lookup(dir) {
      const full = path.resolve(dir);
      const checkout = checkoutOf(full);
      if (!checkout) return { repo: null, folder: "", lost: !fs.existsSync(full) };
      const folder = path
        .relative(checkout.root, full)
        .split(path.sep)
        .join("/")
        .replace(INNER_WORKTREE_RE, "");
      return { repo: checkout.repo, folder, lost: false };
    },
    save() {
      if (unsaved.size === 0) return;
      store.upsertRepoRoots(unsaved);
      unsaved.clear();
    },
  };
}
