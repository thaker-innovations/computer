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

  it("goes back to a commit, and switches branches, by directory", async () => {
    const limit = FILES / 10;
    await repo.write("data/6.json", '{"id":6,"changed":true}');
    await repo.rm("data/7.json");
    await repo.write("data/8.json", '{"id":8,"changed":true}');
    const before = await repo.revision("data/9.json");

    const one = await repo.git("checkout", "-f", "HEAD", "--", "data/8.json");
    expect(one.exitCode).toBe(0);
    expect(one.statements).toBeLessThan(limit);
    expect(await repo.read("data/8.json")).toBe('{"id":8}');

    const reset = await repo.git("reset", "--hard");
    expect(reset.exitCode).toBe(0);
    expect(reset.statements).toBeLessThan(limit);
    expect(await repo.read("data/6.json")).toBe('{"id":6}');
    expect(await repo.read("data/7.json")).toBe('{"id":7}');

    const branch = await repo.git("checkout", "-b", "topic");
    expect(branch.exitCode).toBe(0);
    expect(branch.statements).toBeLessThan(limit);
    await repo.write("data/6.json", '{"id":6,"topic":true}');
    await repo.ok("add", "data/6.json");
    await repo.ok("commit", "-m", "topic");

    const back = await repo.git("checkout", "main");
    expect(back.exitCode).toBe(0);
    expect(back.statements).toBeLessThan(limit);
    expect(await repo.read("data/6.json")).toBe('{"id":6}');
    // A file that did not change is not written again.
    expect(await repo.revision("data/9.json")).toBe(before);
    expect(await repo.ok("status", "--porcelain=v1")).toBe("");
  });

  // An index of every file needs their contents. One read per file costs
  // three statements each; a directory can come in a few.
  it("reads the contents of a directory in a few statements", async () => {
    const read = await repo.contents("data");
    expect(read.files).toBeGreaterThan(FILES - 10);
    expect(read.chars).toBeGreaterThan(FILES * 8);
    expect(read.statements).toBeLessThan(50);
  });

  // A copy of the repository needs the newest state, not every state
  // there ever was. The count must not grow with the commits.
  it("lists the objects of the newest commit only, for a copy", async () => {
    const before = await repo.objectsFor("HEAD");
    for (let save = 0; save < 5; save++) {
      await repo.write("data/10.json", `{"id":10,"save":${save}}`);
      await repo.ok("add", "data/10.json");
      await repo.ok("commit", "-m", `save ${save}`);
    }
    const after = await repo.objectsFor("HEAD");
    expect(after.shallow).toBe(true);
    // Identical files share one object; a commit, two directories and a file change.
    expect(Math.abs(after.oids - before.oids)).toBeLessThan(5);
    expect(after.statements).toBeLessThan(200);

    // For a copy that has an earlier commit: the commits since, and what
    // changed between the two states.
    const update = await repo.objectsFor("HEAD", (await repo.ok("rev-parse", "HEAD~3")).trim());
    expect(update.shallow).toBe(false);
    // Three commits, the directories of the newest one and one file.
    expect(update.oids).toBe(6);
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

  it("keeps local changes on a branch switch, and refuses to lose them", async () => {
    const repo = await emptyRepository("switch");
    for (const name of ["kept", "moved", "gone", "dir/inner"]) {
      await repo.write(`${name}.txt`, "main\n");
    }
    await repo.ok("add", "-A");
    await repo.ok("commit", "-m", "main");
    await repo.ok("checkout", "-b", "topic");
    await repo.write("moved.txt", "topic, and longer\n");
    await repo.write("added/deep/new.txt", "topic\n");
    await repo.rm("gone.txt");
    await repo.rm("dir/inner.txt");
    await repo.ok("add", "-A");
    await repo.ok("commit", "-m", "topic");

    await repo.ok("checkout", "main");
    expect(await repo.read("moved.txt")).toBe("main\n");
    expect(await repo.read("gone.txt")).toBe("main\n");
    expect(await repo.read("dir/inner.txt")).toBe("main\n");
    expect(await repo.exists("added/deep/new.txt")).toBe(false);

    // A change to a file that is the same on both branches goes along.
    await repo.write("kept.txt", "local, and longer\n");
    await repo.write("untracked.txt", "local\n");
    await repo.ok("checkout", "topic");
    expect(await repo.read("kept.txt")).toBe("local, and longer\n");
    expect(await repo.read("untracked.txt")).toBe("local\n");
    expect(await repo.read("moved.txt")).toBe("topic, and longer\n");
    expect(await repo.exists("gone.txt")).toBe(false);
    expect(await repo.ok("status", "--porcelain=v1")).toBe(" M kept.txt\n?? untracked.txt\n");

    // A change to a file that differs between the branches stops the switch.
    await repo.write("moved.txt", "local, and longer still\n");
    const refused = await repo.git("checkout", "main");
    expect(refused.exitCode).not.toBe(0);
    expect(await repo.read("moved.txt")).toBe("local, and longer still\n");
    expect((await repo.ok("branch", "--show-current")).trim()).toBe("topic");

    await repo.ok("reset", "--hard");
    expect(await repo.read("moved.txt")).toBe("topic, and longer\n");
    expect(await repo.read("kept.txt")).toBe("main\n");
    expect(await repo.read("untracked.txt")).toBe("local\n");
    expect(await repo.ok("status", "--porcelain=v1")).toBe("?? untracked.txt\n");
  });
});
