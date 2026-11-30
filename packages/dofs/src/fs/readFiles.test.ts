import { describe, expect, it } from "vitest";

import { mkdir } from "./mkdir";
import { readFiles } from "./readFiles";
import { symlink } from "./symlink";
import { withDB } from "./with-db";
import { openWriteBufferForCreateSync, writeFile, writeRangeSync } from "./writeFile";

const now = () => 0;

describe("readFiles", () => {
  it("returns the regular files of a directory with their text, in name order", async () => {
    await withDB(async (db) => {
      mkdir(db, "/dir/sub", { recursive: true }, now);
      await writeFile(db, "/dir/b.json", '{"b":1}', {}, now);
      await writeFile(db, "/dir/a.json", "caf\u00e9", {}, now);
      await writeFile(db, "/dir/empty", "", {}, now);
      await writeFile(db, "/dir/sub/inner", "not listed", {}, now);
      symlink(db, "/dir/a.json", "/dir/link", now);

      expect(await readFiles(db, "/dir")).toEqual([
        { name: "a.json", size: 5, content: "caf\u00e9" },
        { name: "b.json", size: 7, content: '{"b":1}' },
        { name: "empty", size: 0, content: "" },
      ]);
    });
  });

  it("pages by name", async () => {
    await withDB(async (db) => {
      for (const name of ["a", "b", "c", "d", "e"]) await writeFile(db, `/${name}`, name, {}, now);
      const first = await readFiles(db, "/", { limit: 2 });
      expect(first.map((file) => file.name)).toEqual(["a", "b"]);
      const second = await readFiles(db, "/", { limit: 2, after: "b" });
      expect(second.map((file) => file.content)).toEqual(["c", "d"]);
      expect(await readFiles(db, "/", { limit: 2, after: "d" })).toHaveLength(1);
      expect(await readFiles(db, "/", { limit: 0 })).toEqual([]);
    });
  });

  it("joins a file of several pieces, and leaves out the text of a file over the limit", async () => {
    await withDB(async (db) => {
      const large = "0123456789".repeat(120_000);
      await writeFile(db, "/large", large, {}, now);
      await writeFile(db, "/small", "small", {}, now);
      const files = await readFiles(db, "/", { maxFileBytes: 2_000_000 });
      expect(files[0].content === large).toBe(true);
      expect(await readFiles(db, "/", { maxFileBytes: 1000 })).toEqual([
        { name: "large", size: 1_200_000 },
        { name: "small", size: 5, content: "small" },
      ]);
    });
  });

  it("reads a file that is still being created from its buffer", async () => {
    await withDB(async (db) => {
      await writeFile(db, "/a", "a", {}, now);
      openWriteBufferForCreateSync(db, "/b", {}, now);
      writeRangeSync(db, "/b", new TextEncoder().encode("buffered"), 0, {}, now);
      expect(await readFiles(db, "/")).toEqual([
        { name: "a", size: 1, content: "a" },
        { name: "b", size: 8, content: "buffered" },
      ]);
    });
  });

  it("fails for a missing path and for a file", async () => {
    await withDB(async (db) => {
      await writeFile(db, "/file", "x", {}, now);
      await expect(readFiles(db, "/missing")).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFiles(db, "/file")).rejects.toMatchObject({ code: "ENOTDIR" });
    });
  });
});
