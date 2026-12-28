import type { ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { audioMimeType, FILE_SERVE_CHUNK_BYTES, videoMimeType } from "../protocol/local-report-protocol.js";
import { workspaceQuerySchema, type WorkspaceCall } from "../protocol/machine-workspace-protocol.js";
import { HttpError } from "../shared/service.js";
import { openFileDownload } from "../workspace/file-download.js";
import { openFolderDownload } from "../workspace/folder-download.js";

function attachment(filename: string) {
  const name = filename.replace(/[/\\\u0000-\u001f\u007f]/g, "_");
  const encoded = encodeURIComponent(name).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16)}`);
  return {
    "content-disposition": `attachment; filename="${name.replace(/[^A-Za-z0-9._ -]/g, "_")}"; filename*=UTF-8''${encoded}`,
    "cache-control": "private, no-store", "content-security-policy": "sandbox; default-src 'none'",
    "x-content-type-options": "nosniff", "cross-origin-resource-policy": "same-origin",
  };
}

function byteRange(value: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (!match || (!match[1] && !match[2])) return;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size, Number(match[2]) + 1) : size;
  if (start < end) return { start, end };
}

export async function sendFileDownload(response: ServerResponse, params: URLSearchParams, machineId: string, call: WorkspaceCall,
  media?: { range: string | undefined; audio?: boolean }) {
  const root = params.get("root"), revision = params.get("revision");
  const parsed = workspaceQuerySchema.safeParse({ operation: "file-serve", path: params.get("path"), cwd: root, root,
    revision, offset: 0, length: media?.range !== undefined ? 0 : FILE_SERVE_CHUNK_BYTES });
  if (!root || !revision || !parsed.success || parsed.data.operation !== "file-serve") throw new HttpError(400, "Invalid download target");
  if (!media && params.get("folder") === "true") {
    if (root !== parsed.data.path) throw new HttpError(400, "Invalid folder download target");
    const folder = await openFolderDownload(query => call(machineId, query), root, revision);
    if (response.destroyed) return;
    const controller = new AbortController();
    response.once("close", () => controller.abort());
    const headers = { ...attachment(folder.name), "content-type": "application/zip" };
    await folder.writeTo(bytes => new Promise<void>((resolve, reject) => {
      if (!response.headersSent) response.writeHead(200, headers);
      response.write(bytes, error => error ? reject(error) : resolve());
    }), controller.signal);
    response.end();
    return;
  }
  const mime = media && (media.audio ? audioMimeType : videoMimeType)(parsed.data.path);
  if (media && !mime) throw new HttpError(415, `This file is not a supported ${media.audio ? "audio" : "video"} type`);
  const download = await openFileDownload(query => call(machineId, query), parsed.data);
  if (response.destroyed) return;
  const range = media?.range === undefined ? undefined : byteRange(media.range, download.size);
  if (media?.range !== undefined && !range) {
    response.writeHead(416, { "content-range": `bytes */${download.size}`, "accept-ranges": "bytes", "cache-control": "private, no-store" });
    response.end(); return;
  }
  response.writeHead(range ? 206 : 200, {
    ...attachment(download.name),
    "content-type": mime || "application/octet-stream", "content-length": range ? range.end - range.start : download.size,
    ...(media ? { "accept-ranges": "bytes" } : {}),
    ...(range ? { "content-range": `bytes ${range.start}-${range.end - 1}/${download.size}` } : {}),
  });
  await pipeline(download.chunks(range?.start, range?.end), response);
}
