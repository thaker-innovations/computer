import { createWorkspaceError } from "../errors";
import { canonicalizePath } from "../path";
import type { Database } from "../storage";
import { readFile } from "./readFile";
import { resolveInode } from "./resolve";
import { getWriteBuffer, listPendingByParent } from "./writeBuffer";

export interface ReadFilesOptions {
  /** Return the files whose names sort after this one. */
  after?: string;
  /** Maximum files to return. Defaults to 1,000. */
  limit?: number;
  /** A larger file comes back without `content`. Defaults to 1 MiB. */
  maxFileBytes?: number;
}

/** One regular file of a directory, with its text. */
export interface WorkspaceFileContent {
  name: string;
  /** Bytes. */
  size: number;
  /** The file decoded as UTF-8. Absent when it is larger than `maxFileBytes`. */
  content?: string;
}

interface Row {
  name: string;
  inode: number;
  size: number;
  bytes: ArrayBuffer | null;
}

const DEFAULT_LIMIT = 1000;
const DEFAULT_MAX_FILE_BYTES = 1024 * 1024;

/**
 * The regular files directly in a directory, in name order, with their
 * contents. One statement reads a whole page; `readdir` followed by a
 * `readFile` per entry costs three statements for each file.
 *
 * Page with `after`: pass the last name of one page to get the next. A
 * page shorter than `limit` is the last one.
 */
export async function readFiles(
  db: Database,
  path: string,
  options: ReadFilesOptions = {},
): Promise<WorkspaceFileContent[]> {
  const limit = options.limit ?? DEFAULT_LIMIT;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  for (const [name, value] of Object.entries({ limit, maxFileBytes })) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new TypeError(`readFiles ${name} must be a non-negative safe integer`);
    }
  }
  const { path: canonical } = canonicalizePath(path);
  const node = resolveInode(db, canonical);
  if (node === null) {
    throw createWorkspaceError("ENOENT", `no such path: ${canonical}`, canonical);
  }
  if (node.type !== "dir") {
    throw createWorkspaceError("ENOTDIR", `not a directory: ${canonical}`, canonical);
  }
  if (limit === 0) return [];

  // The pieces of a file come as consecutive rows, in order.
  const rows = db.all<Row>(
    `SELECT f.name AS name, f.inode AS inode, f.size AS size, b.bytes AS bytes
       FROM (SELECT d.name AS name, n.inode AS inode, n.size AS size
               FROM vfs_dirents d
               CROSS JOIN vfs_nodes n ON n.inode = d.child_inode
              WHERE d.parent_inode = ? AND d.name > ? AND n.type = 'file'
              ORDER BY d.name
              LIMIT ?) f
       LEFT JOIN vfs_chunks c ON c.inode = f.inode AND f.size <= ?
       LEFT JOIN vfs_blob_bytes b ON b.hash = c.hash
      ORDER BY f.name, c.idx`,
    node.inode,
    options.after ?? "",
    limit,
    maxFileBytes,
  );

  const decoder = new TextDecoder();
  const files: WorkspaceFileContent[] = [];
  const prefix = canonical === "/" ? "/" : `${canonical}/`;
  for (let at = 0; at < rows.length;) {
    const first = rows[at];
    let end = at + 1;
    while (end < rows.length && rows[end].inode === first.inode) end++;
    const pieces = rows.slice(at, end);
    at = end;

    // An open write buffer holds the newest bytes of its file.
    const buffered = getWriteBuffer(db, first.inode);
    if (buffered?.dirty) {
      files.push(
        buffered.size > maxFileBytes
          ? { name: first.name, size: buffered.size }
          : {
              name: first.name,
              size: buffered.size,
              content: decoder.decode(buffered.buf.subarray(0, buffered.size)),
            },
      );
      continue;
    }
    if (first.size > maxFileBytes) {
      files.push({ name: first.name, size: first.size });
      continue;
    }
    let length = 0;
    for (const piece of pieces) length += piece.bytes?.byteLength ?? 0;
    if (length !== first.size) {
      // Bytes that are not in the store, or a file that changed its
      // shape: the single read knows every case.
      files.push({
        name: first.name,
        size: first.size,
        content: await readFile(db, `${prefix}${first.name}`, "utf8"),
      });
      continue;
    }
    let content: string;
    if (pieces.length === 1) {
      content = first.bytes === null ? "" : decoder.decode(first.bytes);
    } else {
      const joined = new Uint8Array(length);
      let offset = 0;
      for (const piece of pieces) {
        if (piece.bytes === null) continue;
        joined.set(new Uint8Array(piece.bytes), offset);
        offset += piece.bytes.byteLength;
      }
      content = decoder.decode(joined);
    }
    files.push({ name: first.name, size: first.size, content });
  }

  // A file that is being created exists only as a buffer until it is
  // released. There are few of them; add those that fall into this page.
  const last = files.length === limit ? files[files.length - 1].name : undefined;
  const seen = new Set(files.map((file) => file.name));
  let added = false;
  for (const entry of listPendingByParent(db, node.inode)) {
    const name = entry.pending?.leafName;
    if (name === undefined || seen.has(name)) continue;
    if (compareNames(name, options.after ?? "") <= 0) continue;
    if (last !== undefined && compareNames(name, last) > 0) continue;
    files.push(
      entry.size > maxFileBytes
        ? { name, size: entry.size }
        : { name, size: entry.size, content: decoder.decode(entry.buf.subarray(0, entry.size)) },
    );
    added = true;
  }
  if (added) files.sort((a, b) => compareNames(a.name, b.name));
  return files.slice(0, limit);
}

const encoder = new TextEncoder();

// The order SQLite gives names: by their UTF-8 bytes.
function compareNames(a: string, b: string): number {
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  const length = Math.min(left.byteLength, right.byteLength);
  for (let index = 0; index < length; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return left.byteLength - right.byteLength;
}
