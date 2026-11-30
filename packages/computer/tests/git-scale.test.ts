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
});
