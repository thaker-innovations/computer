// The status matrix, read a directory at a time.
//
// isomorphic-git's `statusMatrix` asks the filesystem about each file
// on its own, and checks before each file that the index did not
// change. Over SQLite that is about 18 statements per file. A listing
// already holds the stats of every file in a directory, so this version
// needs a few statements per directory, and reads a file only when its
// stats say that it may have changed.
//
// The rows are those of `statusMatrix`; see status.ts for their meaning.

import type { IsomorphicGitFSClient, WorkingTreeEntry } from "./adapter";
import type { StatusMatrixRow } from "./status";

export interface StatusMatrixArgs {
  fs: object;
  dir: string;
  ref?: string;
  cache?: object;
  filepaths?: string[];
}

interface WalkerEntry {
  type(): Promise<string>;
  oid(): Promise<string | undefined>;
  stat(): Promise<IndexStats | undefined>;
}

// What the index keeps about a file.
interface IndexStats {
  ctimeSeconds: number;
  ctimeNanoseconds: number;
  mtimeSeconds: number;
  mtimeNanoseconds: number;
  ino: number;
  mode: number;
  uid: number;
  gid: number;
  size: number;
}

/** Subset of `isomorphic-git`'s API used for the matrix. */
export interface IsomorphicGitMatrixClient {
  statusMatrix(args: StatusMatrixArgs): Promise<StatusMatrixRow[]>;
  walk(args: {
    fs: object;
    dir: string;
    cache?: object;
    trees: unknown[];
    map(path: string, entries: (WalkerEntry | null)[]): Promise<unknown>;
  }): Promise<unknown>;
  TREE(args: { ref: string }): unknown;
  STAGE(): unknown;
  add(args: {
    fs: object;
    dir: string;
    filepath: string[];
    cache?: object;
    force?: boolean;
  }): Promise<void>;
  getConfig(args: { fs: object; dir: string; path: string }): Promise<unknown>;
  hashBlob(args: { object: Uint8Array }): Promise<{ oid: string }>;
  isIgnored(args: { fs: object; dir: string; filepath: string }): Promise<boolean>;
}

interface TrackedFile {
  head?: string;
  stage?: string;
  stats?: IndexStats;
}

interface ReadClient {
  lstat(path: string): Promise<{ mtimeMs: number }>;
  readFile(path: string): Promise<Uint8Array>;
  readlink(path: string): Promise<string | Uint8Array>;
}

/**
 * `git` with a `statusMatrix` that reads a directory at a time. The
 * original answers when the filesystem client cannot list directories
 * with stats, or when git has to convert line endings.
 */
export function withListedMatrix<T extends IsomorphicGitMatrixClient>(git: T): T {
  return {
    ...git,
    async statusMatrix(args: StatusMatrixArgs): Promise<StatusMatrixRow[]> {
      const list = (args.fs as IsomorphicGitFSClient).listDirectory;
      if (list === undefined) return git.statusMatrix(args);
      const autocrlf = await git.getConfig({ fs: args.fs, dir: args.dir, path: "core.autocrlf" });
      if (autocrlf === true || autocrlf === "true") return git.statusMatrix(args);
      const rows = await listedMatrix(git, args, list);
      return rows ?? git.statusMatrix(args);
    },
  };
}

async function listedMatrix(
  git: IsomorphicGitMatrixClient,
  args: StatusMatrixArgs,
  list: (path: string) => WorkingTreeEntry[] | undefined,
): Promise<StatusMatrixRow[] | undefined> {
  const { fs, dir, cache, ref = "HEAD", filepaths = ["."] } = args;
  const wanted = (path: string) => filepaths.some((base) => worthWalking(path, base));
  const { promises } = fs as { promises: ReadClient };
  // A file written in the same clock tick as the index, or after it, can
  // have changed behind stats that still match. Read before the index, so
  // an index written meanwhile only means that more files are read.
  const indexed = await promises.lstat(`${dir}/.git/index`).then(
    (stats) => stats.mtimeMs,
    () => 0,
  );
  const { files, directories, submodules } = await trackedFiles(git, args, ref, wanted);
  const trustMode = (await git.getConfig({ fs, dir, path: "core.filemode" })) !== false;

  const rows: StatusMatrixRow[] = [];
  const drifted: string[] = [];
  const found = new Set<string>();
  const ignored = (filepath: string) => git.isIgnored({ fs, dir, filepath });

  const pending = [""];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const entries = list(next === "" ? dir : `${dir}/${next}`);
    if (entries === undefined) return undefined;
    for (const entry of entries) {
      const path = next === "" ? entry.name : `${next}/${entry.name}`;
      if (entry.name === ".git" || submodules.has(path) || !wanted(path)) continue;
      if (entry.type === "dir") {
        if (directories.has(path) || !(await ignored(path))) pending.push(path);
        continue;
      }
      const tracked = files.get(path);
      if (tracked === undefined) {
        if (!(await ignored(path))) rows.push([path, 0, 2, 0]);
        continue;
      }
      found.add(path);
      let workdir = tracked.stage;
      if (
        tracked.stats === undefined ||
        entry.mtime >= indexed ||
        differs(entry, tracked.stats, trustMode)
      ) {
        const full = `${dir}/${path}`;
        const object =
          entry.type === "symlink"
            ? toBytes(await promises.readlink(full))
            : await promises.readFile(full);
        workdir = (await git.hashBlob({ object })).oid;
        if (
          tracked.stats !== undefined &&
          differs(entry, tracked.stats, trustMode) &&
          workdir === tracked.stage &&
          (!trustMode || modeOf(entry) === tracked.stats.mode)
        ) {
          drifted.push(path);
        }
      }
      rows.push(row(path, tracked, workdir));
    }
  }
  for (const [path, tracked] of files) {
    if (!found.has(path)) rows.push(row(path, tracked, undefined));
  }
  // The content is the staged content, only the stats moved on. Record
  // the new stats, so that the next matrix does not read the file again.
  if (drifted.length > 0) await git.add({ fs, dir, filepath: drifted, cache, force: true });
  return rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

// The files in the commit and in the index, and every directory that
// holds one of them.
async function trackedFiles(
  git: IsomorphicGitMatrixClient,
  { fs, dir, cache }: StatusMatrixArgs,
  ref: string,
  wanted: (path: string) => boolean,
) {
  const files = new Map<string, TrackedFile>();
  const directories = new Set<string>();
  const submodules = new Set<string>();
  await git.walk({
    fs,
    dir,
    cache,
    trees: [git.TREE({ ref }), git.STAGE()],
    async map(path, [head, stage]) {
      if (path === ".") return undefined;
      if (!wanted(path)) return null;
      const headType = await head?.type();
      const stageType = await stage?.type();
      if (headType === "commit" || stageType === "commit") {
        submodules.add(path);
        return null;
      }
      if (headType === "tree" || stageType === "tree") directories.add(path);
      const tracked: TrackedFile = {};
      if (headType === "blob") tracked.head = await head?.oid();
      if (stageType === "blob") {
        tracked.stage = await stage?.oid();
        tracked.stats = await stage?.stat();
      }
      if (tracked.head !== undefined || tracked.stage !== undefined) files.set(path, tracked);
      return undefined;
    },
  });
  return { files, directories, submodules };
}

// The columns number the distinct contents: 0 for none, 1 for the
// commit's, then 2 and 3 in the order workdir, stage.
function row(path: string, tracked: TrackedFile, workdir: string | undefined): StatusMatrixRow {
  const contents = [undefined, tracked.head, workdir, tracked.stage];
  return [
    path,
    contents.indexOf(tracked.head),
    contents.indexOf(workdir),
    contents.indexOf(tracked.stage),
  ];
}

const UINT32 = 2 ** 32;

function differs(entry: WorkingTreeEntry, stats: IndexStats, trustMode: boolean): boolean {
  // Whole seconds are too coarse: the index holds nanoseconds as well.
  const whole = Math.floor(entry.mtime / 1000);
  const seconds = whole % UINT32;
  const nanoseconds = Math.floor((entry.mtime - whole * 1000) * 1_000_000);
  return (
    (trustMode && modeOf(entry) !== stats.mode) ||
    seconds !== stats.mtimeSeconds ||
    seconds !== stats.ctimeSeconds ||
    nanoseconds !== stats.mtimeNanoseconds ||
    nanoseconds !== stats.ctimeNanoseconds ||
    stats.uid !== 0 ||
    stats.gid !== 0 ||
    entry.inode % UINT32 !== stats.ino ||
    entry.size % UINT32 !== stats.size
  );
}

// The modes git stores: a symlink, an executable file or another file.
function modeOf(entry: WorkingTreeEntry): number {
  if (entry.type === "symlink") return 0o120000;
  return (entry.mode & 0o111) !== 0 ? 0o100755 : 0o100644;
}

function toBytes(target: string | Uint8Array): Uint8Array {
  return typeof target === "string" ? new TextEncoder().encode(target) : target;
}

// The rule isomorphic-git applies to `filepaths`: the path is one of
// them, lies below one, or leads to one.
function worthWalking(path: string, base: string): boolean {
  if (base === "." || base === "" || path === base) return true;
  return path.startsWith(`${base}/`) || base.startsWith(`${path}/`);
}
