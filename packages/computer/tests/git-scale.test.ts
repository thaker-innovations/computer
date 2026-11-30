// Git on a repository of 20,000 files, end to end: a real Workspace in a
// SQLite-backed Durable Object, driven through its git command line.
//
// The limits are on storage statements and rows, which do not depend on
// the machine. Each test leaves the working tree clean for the next one.

import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

import type { Env, ScaleRepo } from "./git-scale-worker";

declare module "cloudflare:test" {
  interface ProvidedEnv extends Env {}
}

const FILES = 20_000;

function repository(name: string): DurableObjectStub<ScaleRepo> {
  return env.REPO.get(env.REPO.idFromName(name));
}

async function emptyRepository(label: string): Promise<DurableObjectStub<ScaleRepo>> {
  const repo = repository(`${label}-${crypto.randomUUID()}`);
  await repo.write(".gitignore", "ignored/\n");
  await repo.ok("init", "-b", "main");
  await repo.ok("add", ".gitignore");
  await repo.ok("commit", "-m", "start");
  return repo;
}

describe(`git with ${FILES} files in one directory`, () => {
  const repo = repository("large");

  beforeAll(async () => {
    await repo.ok("init", "-b", "main");
    await repo.fill("data", FILES);
    await repo.ok("add", "-A");
    await repo.ok("commit", "-m", "start");
  });

  it("reports a clean tree after the first commit", async () => {
    const status = await repo.git("status", "--porcelain=v1");
    expect(status.exitCode).toBe(0);
    expect(status.stdout).toBe("");
  });

  it("saves one file with an explicit path at a fixed cost", async () => {
    await repo.write("data/1.json", '{"id":1,"saved":true}');
    const add = await repo.git("add", "--", "data/1.json");
    expect(add.exitCode).toBe(0);
    expect(add.statements).toBeLessThan(200);
    const commit = await repo.git("commit", "-m", "save");
    expect(commit.exitCode).toBe(0);
    expect(commit.statements).toBeLessThan(500);
  });

  // A path lookup has to use the name. Going through every entry of the
  // directory makes each first read of a path cost as much as a listing.
  it("finds a path without reading the rest of its directory", async () => {
    const cost = await repo.stat("data/17.json");
    expect(cost.rowsRead).toBeLessThan(200);
  });

  it("stages one named file with add -A at a fixed cost", async () => {
    await repo.write("data/2.json", '{"id":2,"saved":true}');
    const add = await repo.git("add", "-A", "--", "data/2.json");
    expect(add.exitCode).toBe(0);
    expect(add.statements).toBeLessThan(200);
    await repo.ok("commit", "-m", "save");

    await repo.rm("data/3.json");
    const removed = await repo.git("add", "-A", "--", "data/3.json");
    expect(removed.exitCode).toBe(0);
    expect(removed.statements).toBeLessThan(200);
    await repo.ok("commit", "-m", "remove");
  });

  // A handful of statements per directory, none per file.
  it("compares the whole tree at a cost that does not grow per file", async () => {
    const limit = FILES / 10;
    const clean = await repo.git("status", "--porcelain=v1");
    expect(clean.stdout).toBe("");
    expect(clean.statements).toBeLessThan(limit);

    await repo.write("data/4.json", '{"id":4,"changed":true}');
    await repo.write("data/new.json", "{}");
    const dirty = await repo.git("status", "--porcelain=v1");
    expect(dirty.stdout).toBe(" M data/4.json\n?? data/new.json\n");
    expect(dirty.statements).toBeLessThan(limit);

    const names = await repo.git("diff", "--name-status");
    expect(names.stdout).toContain("M\tdata/4.json");
    expect(names.statements).toBeLessThan(limit);

    const path = await repo.git("diff", "--name-status", "--", "data/4.json");
    expect(path.stdout).toBe("M\tdata/4.json\n");
    expect(path.statements).toBeLessThan(limit);

    const clean2 = await repo.git("clean", "-f");
    expect(clean2.exitCode).toBe(0);
    expect(clean2.statements).toBeLessThan(limit);
    await repo.rm("data/new.json");

    const add = await repo.git("add", "-A");
    expect(add.exitCode).toBe(0);
    expect(add.statements).toBeLessThan(limit);
    await repo.ok("commit", "-m", "change");
  });

  // Only what differs has to be read: one file, and the directories
  // above it.
  it("compares two commits at the cost of their difference", async () => {
    await repo.write("data/5.json", '{"id":5,"changed":true}');
    await repo.ok("add", "data/5.json");
    await repo.ok("commit", "-m", "change");
    const diff = await repo.git("diff", "--name-status", "HEAD~1", "HEAD");
    expect(diff.stdout).toBe("M\tdata/5.json\n");
    expect(diff.statements).toBeLessThan(500);
  });
});

describe("git in a small repository", () => {
  it("commits, changes and restores a file", async () => {
    const repo = await emptyRepository("basics");
    await repo.write("a.txt", "one\n");
    await repo.ok("add", "a.txt");
    await repo.ok("commit", "-m", "a");
    await repo.write("a.txt", "another\n");
    expect(await repo.ok("status", "--porcelain=v1")).toBe(" M a.txt\n");
    await repo.ok("checkout", "-f", "HEAD", "--", "a.txt");
    expect(await repo.read("a.txt")).toBe("one\n");
    expect(await repo.ok("status", "--porcelain=v1")).toBe("");
  });

  // Like git, -A with paths stages only those paths: changed, new and
  // removed files.
  it("stages only the named paths with add -A", async () => {
    const repo = await emptyRepository("pathspec");
    for (const name of ["changed", "removed", "other", "dir/one", "dir/two"]) {
      await repo.write(`${name}.txt`, "before\n");
    }
    await repo.ok("add", "-A");
    await repo.ok("commit", "-m", "files");

    await repo.write("changed.txt", "after, and longer\n");
    await repo.rm("removed.txt");
    await repo.write("new.txt", "new\n");
    await repo.write("other.txt", "not named, and longer\n");
    await repo.write("untracked.txt", "not named\n");
    await repo.ok("add", "-A", "--", "changed.txt", "removed.txt", "new.txt");
    await repo.ok("commit", "-m", "named");
    expect(await repo.ok("diff", "--name-status", "HEAD~1", "HEAD")).toBe(
      "M\tchanged.txt\nA\tnew.txt\nD\tremoved.txt\n",
    );
    expect(await repo.ok("status", "--porcelain=v1")).toBe(" M other.txt\n?? untracked.txt\n");

    await repo.rm("dir/one.txt");
    await repo.write("dir/three.txt", "new\n");
    await repo.ok("add", "-A", "--", "dir");
    await repo.ok("commit", "-m", "directory");
    expect(await repo.ok("diff", "--name-status", "HEAD~1", "HEAD")).toBe(
      "D\tdir/one.txt\nA\tdir/three.txt\n",
    );
    const missing = await repo.git("add", "-A", "--", "no-such-file.txt");
    expect(missing.exitCode).not.toBe(0);
  });

  // The states status, diff, add and clean tell apart, in one tree.
  it("tells every state of a file apart", async () => {
    const repo = await emptyRepository("states");
    for (const name of ["same", "changed", "staged", "removed", "unstaged", "both"]) {
      await repo.write(`${name}.txt`, "before\n");
    }
    await repo.write("deep/er/same.txt", "before\n");
    await repo.write("ignored/kept.txt", "before\n");
    await repo.ok("add", "-A");
    await repo.ok("add", "-f", "ignored/kept.txt");
    await repo.ok("commit", "-m", "files");

    await repo.write("changed.txt", "after, and longer\n");
    await repo.write("staged.txt", "after, and longer\n");
    await repo.ok("add", "staged.txt");
    await repo.rm("removed.txt");
    await repo.ok("rm", "--cached", "unstaged.txt");
    await repo.write("both.txt", "staged, and longer\n");
    await repo.ok("add", "both.txt");
    await repo.write("both.txt", "and then longer still\n");
    await repo.write("new.txt", "new\n");
    await repo.write("added.txt", "new\n");
    await repo.ok("add", "added.txt");
    await repo.write("untracked/a/b.txt", "new\n");
    await repo.write("ignored/new.txt", "new\n");
    await repo.write("ignored/kept.txt", "after, and longer\n");
    // The same content, written again.
    await repo.write("same.txt", "before\n");

    expect((await repo.ok("status", "--porcelain=v1")).split("\n")).toEqual([
      "AM added.txt",
      "M  both.txt",
      " M changed.txt",
      " M ignored/kept.txt",
      "?? new.txt",
      " D removed.txt",
      "MM staged.txt",
      "D  unstaged.txt",
      "?? untracked/a/b.txt",
      "",
    ]);
    expect(await repo.ok("diff", "--name-status", "HEAD", "--", "changed.txt")).toBe(
      "M\tchanged.txt\n",
    );
  });

  // Two writes of the same length in one second leave the same size and
  // the same modification second. Git has to look at the content then.
  it("sees a change of the same length in the same second", async () => {
    for (const add of [
      ["add", "-A"],
      ["add", "-A", "--", "a.txt"],
      ["commit", "-a", "-m", "b"],
    ]) {
      const repo = await emptyRepository("same-second");
      await repo.writeTwiceInOneSecond(
        "a.txt",
        "open\n",
        [
          ["add", "a.txt"],
          ["commit", "-m", "a"],
        ],
        "done\n",
      );
      expect(await repo.ok("status", "--porcelain=v1")).toBe(" M a.txt\n");
      await repo.ok(...add);
      if (add[0] === "add") await repo.ok("commit", "-m", "b");
      expect(await repo.ok("diff", "--name-status", "HEAD~1", "HEAD")).toBe("M\ta.txt\n");
      expect(await repo.ok("status", "--porcelain=v1")).toBe("");
    }
  });
});
