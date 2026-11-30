// Checkout that reads the working tree a directory at a time.
//
// isomorphic-git's checkout asks the filesystem about each file on its
// own, and a forced checkout writes every file again, also one that
// already matches. This version decides from the same listing the
// status matrix uses, and writes only the files that differ.

import type { IsomorphicGitFSClient } from "./adapter";
import { type IsomorphicGitMatrixClient, treeState, type TreeFile } from "./matrix";

export interface CheckoutArgs {
  fs: object;
  dir: string;
  ref: string;
  filepaths?: string[];
  force?: boolean;
  noUpdateHead?: boolean;
  noCheckout?: boolean;
  cache?: object;
}

/** Subset of `isomorphic-git`'s API used for a checkout. */
export interface IsomorphicGitCheckoutClient extends IsomorphicGitMatrixClient {
  checkout(args: CheckoutArgs): Promise<void>;
  resolveRef(args: { fs: object; dir: string; ref: string }): Promise<string>;
  readBlob(args: {
    fs: object;
    dir: string;
    oid: string;
    cache?: object;
  }): Promise<{ blob: Uint8Array }>;
  remove(args: { fs: object; dir: string; filepath: string; cache?: object }): Promise<void>;
  Errors: { CheckoutConflictError: new (filepaths: string[]) => Error };
}

interface WriteClient {
  lstat(path: string): Promise<{ isSymbolicLink(): boolean }>;
  mkdir(path: string, options: { recursive: boolean }): Promise<unknown>;
  rmdir(path: string): Promise<void>;
  unlink(path: string): Promise<void>;
  writeFile(path: string, data: Uint8Array, options: { mode: number }): Promise<void>;
  symlink(target: string, path: string): Promise<void>;
}

const DEFAULT_STAGE_BATCH = 200;
const SYMLINK = 0o120000;
const EXECUTABLE = 0o100755;

/**
 * `git` with a `checkout` that reads a directory at a time. The
 * original runs when the filesystem client cannot list directories with
 * stats, for submodules, for line-ending conversion, and for the options
 * this version does not know.
 */
export function withListedCheckout<T extends IsomorphicGitCheckoutClient>(git: T): T {
  return {
    ...git,
    async checkout(args: CheckoutArgs & Record<string, unknown>): Promise<void> {
      const { fs, dir, cache, filepaths } = args;
      const list = (fs as IsomorphicGitFSClient).listDirectory;
      const known = new Set(Object.keys(args).filter((key) => args[key] !== undefined));
      for (const key of ["fs", "dir", "ref", "filepaths", "force", "noUpdateHead", "cache"]) {
        known.delete(key);
      }
      if (list === undefined || known.size > 0) return git.checkout(args);
      const autocrlf = await git.getConfig({ fs, dir, path: "core.autocrlf" });
      if (autocrlf === true || autocrlf === "true") return git.checkout(args);
      let oid: string;
      try {
        oid = await git.resolveRef({ fs, dir, ref: args.ref });
      } catch {
        // A branch that only the remote has: the original sets it up.
        return git.checkout(args);
      }
      const state = await treeState(git, { fs, dir, cache, ref: oid, filepaths }, list);
      if (state === undefined || state.submodules) return git.checkout(args);

      const plan = planCheckout(state.files, args.force === true, new Set(filepaths ?? []));
      if (plan.conflicts.length > 0) throw new git.Errors.CheckoutConflictError(plan.conflicts);
      await applyCheckout(git, args, plan);
      if (args.noUpdateHead !== true) await git.checkout({ ...args, noCheckout: true });
    },
  };
}

interface Plan {
  conflicts: string[];
  /** Files to delete from the working tree. */
  remove: string[];
  /** Paths to take out of the index. */
  unstage: string[];
  /** Files to write from the commit. */
  write: TreeFile[];
  /** Files that already match the commit, but not in the index. */
  stage: string[];
}

// What a checkout does with each file. Without `force`, a local change
// stays when the file is the same in the index and the commit, and stops
// the checkout when it is not.
function planCheckout(files: TreeFile[], force: boolean, named: Set<string>): Plan {
  const plan: Plan = { conflicts: [], remove: [], unstage: [], write: [], stage: [] };
  for (const entry of files) {
    const { path, head, stage, workdir } = entry;
    if (entry.untracked) {
      if (force && named.has(path)) plan.remove.push(path);
      continue;
    }
    if (head === undefined) {
      if (workdir !== undefined) {
        if (workdir !== stage && !force) plan.conflicts.push(path);
        else plan.remove.push(path);
      }
      plan.unstage.push(path);
      continue;
    }
    const matchesWorkdir = workdir === head && entry.workdirMode === entry.headMode;
    if (stage === undefined) {
      if (workdir === undefined) plan.write.push(entry);
      else if (matchesWorkdir) plan.stage.push(path);
      else if (force) plan.write.push(entry);
      else plan.conflicts.push(path);
      continue;
    }
    const matchesIndex = stage === head && entry.stageMode === entry.headMode;
    if (matchesIndex && !force) continue;
    if (workdir !== undefined && workdir !== stage && workdir !== head) {
      if (force) plan.write.push(entry);
      else plan.conflicts.push(path);
    } else if (matchesWorkdir) {
      if (!matchesIndex) plan.stage.push(path);
    } else {
      plan.write.push(entry);
    }
  }
  return plan;
}

async function applyCheckout(
  git: IsomorphicGitCheckoutClient,
  { fs, dir, cache }: CheckoutArgs,
  plan: Plan,
): Promise<void> {
  const { promises } = fs as { promises: WriteClient };
  const emptied = new Set<string>();
  for (const path of plan.remove) {
    await promises.unlink(`${dir}/${path}`);
    emptied.add(parentOf(path));
  }
  // Directories that held only removed files go too, deepest first.
  for (const start of [...emptied].sort((a, b) => b.length - a.length)) {
    for (let path = start; path !== ""; path = parentOf(path)) {
      try {
        await promises.rmdir(`${dir}/${path}`);
      } catch {
        break;
      }
    }
  }
  for (const filepath of plan.unstage) await git.remove({ fs, dir, filepath, cache });

  const checked = new Set<string>([""]);
  for (const entry of plan.write) {
    const full = `${dir}/${entry.path}`;
    const parent = parentOf(entry.path);
    if (!checked.has(parent)) {
      await promises.mkdir(`${dir}/${parent}`, { recursive: true });
      // A symlink above the file would send the write out of the tree.
      for (let path = parent; path !== "" && !checked.has(path); path = parentOf(path)) {
        if ((await promises.lstat(`${dir}/${path}`)).isSymbolicLink()) {
          throw new Error(`refusing to write through the symlink ${path}`);
        }
        checked.add(path);
      }
    }
    const { blob } = await git.readBlob({ fs, dir, oid: entry.head as string, cache });
    // The mode of an existing file does not change with a write.
    if (entry.workdir !== undefined && entry.workdirMode !== entry.headMode) {
      await promises.unlink(full);
    }
    if (entry.headMode === SYMLINK) {
      if (entry.workdir !== undefined && entry.workdirMode === SYMLINK) await promises.unlink(full);
      await promises.symlink(new TextDecoder().decode(blob), full);
    } else {
      await promises.writeFile(full, blob, {
        mode: entry.headMode === EXECUTABLE ? 0o755 : 0o644,
      });
    }
  }
  // In groups: isomorphic-git reads every file of one add at the same time,
  // and a checkout of a large tree would hold all of it in memory.
  const staged = [...plan.write.map((entry) => entry.path), ...plan.stage];
  const size = Math.max(1, (fs as IsomorphicGitFSClient).stageBatch ?? DEFAULT_STAGE_BATCH);
  for (let from = 0; from < staged.length; from += size) {
    await git.add({ fs, dir, filepath: staged.slice(from, from + size), cache, force: true });
  }
}

function parentOf(path: string): string {
  const cut = path.lastIndexOf("/");
  return cut === -1 ? "" : path.slice(0, cut);
}
