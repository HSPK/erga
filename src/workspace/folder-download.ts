import { posix, win32 } from "node:path";
import { FILE_SERVE_CHUNK_BYTES } from "../protocol/local-report-protocol.js";
import type { WorkspaceQuery, WorkspaceReply } from "../protocol/machine-workspace-protocol.js";
import { HttpError } from "../shared/service.js";
import { openFileDownload } from "./file-download.js";

type Read = (query: WorkspaceQuery) => Promise<WorkspaceReply>;
type Entry = Extract<WorkspaceReply, { operation: "directory" }>["entries"][number];

function segment(name: string) {
  if (!name || name === "." || name === ".." || /[\\/:\u0000-\u001f]/.test(name)) {
    throw new HttpError(400, "Folder contains a name that cannot be archived safely.");
  }
  return name;
}

export async function openFolderDownload(read: Read, path: string, revision?: string) {
  const initial = await read({ operation: "file-stat", path, directory: true });
  const changed = () => new HttpError(409, "Folder changed during download. Refresh and try again.");
  if (initial.operation !== "file-stat" || revision !== undefined &&
    (initial.path !== path || initial.revision !== revision)) throw changed();
  const { path: root, revision: expected } = initial;
  const paths = root.startsWith("/") ? posix : win32;
  const name = segment(paths.basename(root) || "folder");

  async function writeTo(write: (bytes: Uint8Array) => Promise<void>, signal = new AbortController().signal) {
    const { ZipWriter } = await import("@zip.js/zip.js");
    let size = 0, entries = 0, pathBytes = 0;
    const output = new WritableStream<Uint8Array>({ async write(chunk) {
      signal.throwIfAborted();
      await write(chunk);
      size += chunk.byteLength;
    } });
    const archive = new ZipWriter(output, { useWebWorkers: false, bufferedWrite: false, signal });
    async function visit(directory: string, prefix: string) {
      // Finish the listing before descending: the daemon keeps only four directory indexes.
      const children: Entry[] = [];
      let pageRevision: string | undefined, signature: string | undefined;
      do {
        signal.throwIfAborted();
        const page = await read({ operation: "directory", path: directory, hidden: true, trackRevision: true,
          offset: children.length, ...(pageRevision ? { revision: pageRevision } : {}) });
        if (page.operation !== "directory" || page.path !== directory || !page.signature || !page.revision ||
          page.offset !== children.length || pageRevision && page.revision !== pageRevision ||
          signature && signature !== page.signature || directory === root && page.signature !== expected) throw changed();
        signature = page.signature;
        pageRevision = page.revision;
        for (const child of page.entries) {
          if (paths.join(directory, segment(child.name)) !== child.path) throw changed();
          pathBytes += Buffer.byteLength(child.path);
          if (++entries > 20000 || pathBytes > 8 * 1024 * 1024) {
            throw new HttpError(413, "Folder is too large to archive. Download a smaller subfolder.");
          }
          children.push(child);
        }
        if (page.nextOffset === null) {
          if (page.total !== children.length) throw changed();
          break;
        }
        if (!page.entries.length || page.nextOffset !== children.length) throw changed();
      } while (true);
      await archive.add(`${prefix}/`, undefined, { directory: true });
      for (const child of children) {
        signal.throwIfAborted();
        const entry = `${prefix}/${child.name}`;
        if (child.kind === "directory") await visit(child.path, entry);
        if (child.kind !== "file") continue;
        const file = await openFileDownload(query => {
          signal.throwIfAborted();
          return read(query);
        }, { operation: "file-serve", path: child.path, cwd: root, root, offset: 0, length: FILE_SERVE_CHUNK_BYTES });
        if (file.size !== child.size || file.name !== child.name) throw changed();
        const chunks = file.chunks();
        const stream = new ReadableStream<Uint8Array>({ async pull(controller) {
          const next = await chunks.next();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        } });
        await archive.add(entry, stream, { uncompressedSize: file.size,
          ...(child.modified ? { lastModDate: new Date(child.modified) } : {}) });
      }
      signal.throwIfAborted();
      const after = await read({ operation: "file-stat", path: directory, directory: true });
      if (after.operation !== "file-stat" || after.path !== directory || after.revision !== signature) throw changed();
    }
    await visit(root, name);
    await archive.close();
    return size;
  }
  return { name: `${name}.zip`, path: root, revision: expected, writeTo };
}
