import { randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { z } from "zod";
import { previewPassword, previewShare, previewShareRequest, samePreviewTarget, type PreviewTarget } from "../protocol/browser-preview.js";
import { requirePrivate, writeSettings } from "../shared/config.js";
import { HttpError } from "../shared/service.js";
import { previewFailure } from "./preview-proxy.js";
import type { PreviewSettings } from "./preview-settings.js";
import { shareLogin } from "./preview-share-page.js";
import { PreviewAppCookies } from "./preview-app-auth.js";

const record = previewShare.omit({ url: true }).extend({
  consoleHost: z.string().min(1).max(260), salt: z.string().regex(/^[a-f0-9]{32}$/), digest: z.string().regex(/^[a-f0-9]{64}$/),
});
const fileSchema = z.object({ version: z.literal(1), shares: z.array(record).max(32) }).strict();
type RecordData = z.infer<typeof record>;
const cookie = "__Host-erga-shared";
const prefix = "erga-preview-share-";

function derive(password: string, salt: string) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, Buffer.from(salt, "hex"), 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 },
      (error, result) => error ? reject(error) : resolve(result));
  });
}

export class PreviewShares {
  private records: RecordData[] = [];
  private readonly visitors = new Map<string, Map<string, PreviewAppCookies>>();
  private readonly attempts = new Map<string, { since: number; count: number }>();
  private verifying = 0;
  private saving = false;
  private constructor(private readonly home: string, private readonly config: PreviewSettings) {}

  static async load(home: string, config: PreviewSettings) {
    const shares = new PreviewShares(home, config);
    const path = join(home, "preview-shares.json");
    try {
      await requirePrivate(path, false);
      if ((await stat(path)).size > 64 * 1024) throw new Error("Preview share settings are too large");
      shares.records = fileSchema.parse(JSON.parse(await readFile(path, "utf8"))).shares;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    return shares;
  }

  private host(item: Pick<RecordData, "id" | "consoleHost">) {
    const { domain } = this.config.resolve(item.consoleHost);
    const host = `${prefix}${item.id}.${domain}`;
    return domain && host.length <= 253 ? host : "";
  }
  private list() {
    return { shares: this.records.map(item => {
      const host = this.host(item);
      return { id: item.id, revision: item.revision, target: item.target, url: host ? `https://${host}/` : null };
    }) };
  }
  current(id: string, revision: string) {
    return this.records.some(item => item.id === id && item.revision === revision);
  }
  resetVisitors() { this.visitors.clear(); }

  async manage(request: IncomingMessage, input: unknown, canCreate: (target: PreviewTarget) => boolean, authorized: () => boolean) {
    if (!this.config.accepts(request.headers.origin)) throw new HttpError(403, "Open erga at its HTTPS console address.");
    const parsed = previewShareRequest.safeParse(input);
    if (!parsed.success) throw new HttpError(400, "Invalid preview share or password.");
    const query = parsed.data;
    if (query.operation === "list") return this.list();
    if (this.saving) throw new HttpError(409, "Another share is being updated. Reopen sharing.");
    this.saving = true;
    try {
      const next = [...this.records];
      const index = query.operation === "create" ? -1 :
        next.findIndex(entry => entry.id === query.id && entry.revision === query.revision);
      if (query.operation !== "create" && index < 0) throw new HttpError(409, "Share changed. Reopen sharing.");
      let id: string;
      if (query.operation === "stop") {
        id = query.id;
        next.splice(index, 1);
      } else {
        if (query.operation === "create") {
          if (next.length >= 32) throw new HttpError(429, "Stop another share before creating one.");
          if (next.some(entry => samePreviewTarget(entry.target, query.target))) throw new HttpError(409, "Already shared. Reopen sharing.");
        }
        const previous = next[index];
        const target = query.operation === "create" ? query.target : previous!.target;
        const consoleHost = previous?.consoleHost ?? new URL(request.headers.origin).host;
        id = previous?.id ?? randomBytes(16).toString("hex");
        if (!this.host({ id, consoleHost })) throw new HttpError(409, "Set a valid preview domain in Settings.");
        const salt = randomBytes(16).toString("hex");
        const digest = (await derive(query.password, salt)).toString("hex");
        if (query.operation === "create" && !canCreate(target)) throw new HttpError(409, "Machine unavailable. Reopen the preview.");
        next[index < 0 ? next.length : index] = { id, revision: randomUUID(), target, consoleHost, salt, digest };
      }
      if (!authorized()) throw new HttpError(401, "Sign in again.");
      await writeSettings(this.home, "preview-shares", { version: 1, shares: next });
      this.records = next;
      this.visitors.delete(id);
      this.attempts.delete(id);
      return this.list();
    } finally { this.saving = false; }
  }

  async access(request: IncomingMessage, output: ServerResponse | Duplex, host: string) {
    const origin = `https://${host}`;
    const entry = this.records.find(item => host.startsWith(prefix + item.id + ".") && this.host(item) === host);
    if (!entry) { previewFailure(output, 404, "This share is no longer available."); return; }
    const visitor = request.headers.cookie?.split(/;\s*/).find(field => field.startsWith(`${cookie}=`))?.slice(cookie.length + 1);
    if (request.url !== "/.erga/unlock") {
      const cookies = visitor && this.visitors.get(entry.id)?.get(visitor);
      if (cookies) return { id: entry.id, revision: entry.revision, target: entry.target, cookies };
      if ("writeHead" in output && request.method === "GET") shareLogin(output);
      else previewFailure(output, 401, "Share password required.");
      return;
    }
    if (!("writeHead" in output) || request.method !== "POST" || request.headers.origin !== origin ||
      request.headers["content-type"]?.split(";")[0] !== "application/x-www-form-urlencoded") {
      previewFailure(output, 403, "Invalid share request."); return;
    }
    const now = Date.now();
    let bucket = this.attempts.get(entry.id);
    if (!bucket || now - bucket.since >= 60000) {
      bucket = { since: now, count: 0 };
      this.attempts.set(entry.id, bucket);
    }
    if (bucket.count >= 10 || this.verifying >= 2) { shareLogin(output, 429); return; }
    let body = "";
    for await (const chunk of request) {
      if (body.length + chunk.length > 32768) { previewFailure(output, 413, "Request too large."); return; }
      body += chunk;
    }
    const values = new URLSearchParams(body);
    const next = values.get("next") ?? "/";
    const path = /^\/(?!\/)[!-~]*$/.test(next) && !next.includes("\\") ? next : "/";
    const password = previewPassword.safeParse(values.get("password"));
    if (bucket.count >= 10 || this.verifying >= 2) { shareLogin(output, 429, path); return; }
    bucket.count++;
    this.verifying++;
    try {
      if (!password.success || !timingSafeEqual(await derive(password.data, entry.salt), Buffer.from(entry.digest, "hex"))) {
        shareLogin(output, 401, path); return;
      }
    } finally { this.verifying--; }
    if (!this.current(entry.id, entry.revision) || this.host(entry) !== host) {
      previewFailure(output, 403, "Share changed. Open the link again."); return;
    }
    bucket.count--;
    const key = randomBytes(32).toString("hex");
    const sessions = this.visitors.get(entry.id) ?? new Map<string, PreviewAppCookies>();
    if (sessions.size >= 64) sessions.delete(sessions.keys().next().value!);
    sessions.set(key, new PreviewAppCookies());
    this.visitors.set(entry.id, sessions);
    output.writeHead(303, { "cache-control": "no-store", location: origin + path,
      "set-cookie": `${cookie}=${key}; Path=/; HttpOnly; Secure; SameSite=Strict` });
    output.end();
  }
}
