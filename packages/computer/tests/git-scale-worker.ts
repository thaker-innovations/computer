// Workerd harness for git on a large repository.
//
// ScaleRepo owns a real Workspace with a git client and counts what each
// command asks of Durable Object storage. Statements and rows are the same on
// every machine, so the tests set their limits on those and not on
// wall-clock time.

import { DurableObject } from "cloudflare:workers";
import type { SQLiteWorkspaceProvider } from "@cloudflare/dofs";

import { createGitClient, type IsomorphicGitFSClient, listDirectoryFrom } from "../src/git";
import { Workspace } from "../src/workspace";

export interface Env {
  REPO: DurableObjectNamespace<ScaleRepo>;
}

export interface Cost {
  statements: number;
  rowsRead: number;
}

export interface GitResult extends Cost {
  stdout: string;
  stderr: string;
  exitCode: number;
}

const AUTHOR = { name: "Ada", email: "ada@example.test" };
const ROOT = "/workspace";

// The provider already has the promise methods isomorphic-git calls.
// Binding them directly keeps @platformatic/vfs, and the node:sqlite
// module it loads, out of the Worker.
function directClient(provider: SQLiteWorkspaceProvider): IsomorphicGitFSClient {
  const target = provider as unknown as Record<string, (...args: unknown[]) => unknown>;
  const bind = (name: string) => {
    return async (...args: unknown[]) => target[name].apply(provider, args);
  };
  const names = [
    "readFile",
    "writeFile",
    "unlink",
    "readdir",
    "mkdir",
    "rmdir",
    "stat",
    "lstat",
    "readlink",
    "symlink",
  ];
  return {
    promises: Object.fromEntries(names.map((name) => [name, bind(name)])),
    listDirectory: listDirectoryFrom(provider),
  };
}

export class ScaleRepo extends DurableObject<Env> {
  readonly #ws: Workspace;
  #cost: Cost = { statements: 0, rowsRead: 0 };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#ws = new Workspace({
      storage: this.#counted(ctx.storage),
      git: createGitClient({ adapter: async (provider) => directClient(provider) }),
    });
  }

  // Durable Object storage that adds each statement and the rows it read
  // to the running cost.
  #counted(storage: DurableObjectStorage): DurableObjectStorage {
    const sql = storage.sql;
    const exec = (query: string, ...bindings: unknown[]) => {
      this.#cost.statements++;
      const cursor = sql.exec(query, ...bindings);
      const toArray = cursor.toArray.bind(cursor);
      return {
        toArray: () => {
          const rows = toArray();
          this.#cost.rowsRead += cursor.rowsRead;
          return rows;
        },
      };
    };
    return new Proxy(storage, {
      get(target, key) {
        if (key === "sql") return { exec };
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  #reset(): void {
    this.#cost = { statements: 0, rowsRead: 0 };
  }

  // Write `count` files into one directory.
  async fill(directory: string, count: number): Promise<void> {
    await this.#ws.fs.mkdir(`${ROOT}/${directory}`, { recursive: true });
    for (let i = 0; i < count; i++) {
      await this.#ws.fs.writeFile(`${ROOT}/${directory}/${i}.json`, `{"id":${i}}`);
    }
  }

  async write(path: string, text: string): Promise<void> {
    const full = `${ROOT}/${path}`;
    await this.#ws.fs.mkdir(full.slice(0, full.lastIndexOf("/")), { recursive: true });
    await this.#ws.fs.writeFile(full, text);
  }

  async read(path: string): Promise<string> {
    return this.#ws.fs.readFile(`${ROOT}/${path}`, "utf8");
  }

  async exists(path: string): Promise<boolean> {
    return this.#ws.fs.stat(`${ROOT}/${path}`).then(
      () => true,
      () => false,
    );
  }

  async rm(path: string): Promise<void> {
    await this.#ws.fs.rm(`${ROOT}/${path}`, { force: true, recursive: true });
  }

  async stat(path: string): Promise<Cost> {
    this.#reset();
    await this.#ws.fs.stat(`${ROOT}/${path}`);
    return this.#cost;
  }

  // The text of every file in a directory, read a page at a time.
  async contents(directory: string): Promise<Cost & { files: number; chars: number }> {
    this.#reset();
    let files = 0;
    let chars = 0;
    let after: string | undefined;
    for (;;) {
      const page = await this.#ws.fs.readFiles(`${ROOT}/${directory}`, { after, limit: 5000 });
      for (const file of page) chars += file.content?.length ?? 0;
      files += page.length;
      if (page.length < 5000) return { ...this.#cost, files, chars };
      after = page[page.length - 1].name;
    }
  }

  // The objects another repository needs for the commit at `ref`.
  async objectsFor(
    ref: string,
    since?: string,
  ): Promise<Cost & { oids: number; shallow: boolean }> {
    this.#reset();
    const found = await this.#ws.git.objectsFor({ dir: ROOT, ref, since });
    return { ...this.#cost, oids: found.oids.length, shallow: found.shallow };
  }

  async git(...argv: string[]): Promise<GitResult> {
    this.#reset();
    const result = await this.#ws.git.cli({
      argv,
      cwd: ROOT,
      env: {
        GIT_AUTHOR_NAME: AUTHOR.name,
        GIT_AUTHOR_EMAIL: AUTHOR.email,
        GIT_COMMITTER_NAME: AUTHOR.name,
        GIT_COMMITTER_EMAIL: AUTHOR.email,
      },
    });
    return { ...result, ...this.#cost };
  }

  // A git command that has to work, in a setup step.
  async ok(...argv: string[]): Promise<string> {
    const result = await this.git(...argv);
    if (result.exitCode !== 0) {
      throw new Error(`git ${argv.join(" ")}: ${result.stderr || result.stdout}`);
    }
    return result.stdout;
  }

  // Wait for the next second to begin, write the pairs one after the
  // other, and run `between` after the first write. Both writes then have
  // the same modification time in whole seconds.
  async writeTwiceInOneSecond(
    path: string,
    first: string,
    between: string[][],
    second: string,
  ): Promise<void> {
    await scheduler.wait(1000 - (Date.now() % 1000) + 5);
    const second0 = Math.floor(Date.now() / 1000);
    await this.write(path, first);
    for (const argv of between) await this.ok(...argv);
    await this.write(path, second);
    if (Math.floor(Date.now() / 1000) !== second0) {
      throw new Error("the writes fell into different seconds");
    }
  }

  // The storage revision of a file. It changes with each write.
  async revision(path: string): Promise<number> {
    const parts = `${ROOT}/${path}`.split("/").filter((part) => part !== "");
    let inode = 1;
    for (const part of parts) {
      inode = Number(
        this.ctx.storage.sql
          .exec(
            "SELECT child_inode AS n FROM vfs_dirents WHERE parent_inode = ? AND name = ?",
            inode,
            part,
          )
          .one().n,
      );
    }
    return Number(
      this.ctx.storage.sql.exec("SELECT rev AS n FROM vfs_nodes WHERE inode = ?", inode).one().n,
    );
  }
}

export default {
  async fetch(): Promise<Response> {
    return new Response("ok");
  },
};
