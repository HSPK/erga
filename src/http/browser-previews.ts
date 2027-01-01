import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import WebSocket, { WebSocketServer } from "ws";
import { loopbackHost, previewTarget, type PreviewTarget } from "../protocol/browser-preview.js";
import { HttpError } from "../shared/service.js";
import { authorized, sendWire } from "../shared/transport.js";
import type { WebAuth } from "./web-auth.js";
import { previewFailure, proxyPreview, type PreviewAppAuth } from "./preview-proxy.js";
import { previewSurface } from "./preview-surface.js";
import type { PreviewSettings } from "./preview-settings.js";
import type { PreviewShares } from "./preview-shares.js";

type Grant = {
  target: PreviewTarget; daemon: WebSocket; channels: Map<string, () => void>;
} & ({ session: string; consoleOrigin: string; ticket: string; cookie: string; expires: number }
  | { shareId: string; revision: string });
const secret = () => randomBytes(32).toString("hex");
const idle = 30 * 60_000;
const cookieName = "__Host-erga-preview";

export class BrowserPreviews {
  readonly capable = new WeakSet<WebSocket>();
  readonly lanCapable = new WeakSet<WebSocket>();
  private readonly grants = new Map<string, Grant>();
  private readonly pending = new Map<string, (socket: WebSocket) => void>();
  private readonly wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 1024 * 1024 });
  private readonly sweep: NodeJS.Timeout;
  constructor(readonly config: PreviewSettings, private readonly shares: PreviewShares, private readonly auth: WebAuth,
    private readonly owner: (id: string) => WebSocket | undefined, private readonly token: string) {
    this.sweep = setInterval(() => {
      for (const [host, grant] of this.grants) if (!this.valid(grant)) this.remove(host);
    }, 5000);
    this.sweep.unref();
  }
  consoleRequest(request: IncomingMessage) {
    const host = request.headers.host?.toLowerCase();
    if (!this.config.origin) return !host?.startsWith("erga-preview-");
    return host === new URL(this.config.origin).host || /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host ?? "");
  }
  async configure(request: IncomingMessage, input: unknown) {
    const previous = this.config.resolve(request.headers.host);
    await this.config.save(request.headers.origin, input);
    const current = this.config.resolve(request.headers.host);
    if (previous.domain !== current.domain || previous.automatic !== current.automatic) {
      this.shares.resetVisitors();
      for (const host of this.grants.keys()) this.remove(host);
    }
  }
  async manageShares(request: IncomingMessage, sessionHash: string, input: unknown) {
    const result = await this.shares.manage(request, input, target => {
      const daemon = this.owner(target.machineId);
      return !!daemon && daemon.readyState === WebSocket.OPEN && this.capable.has(daemon);
    }, () => this.auth.active(sessionHash));
    for (const [host, grant] of this.grants) {
      if ("shareId" in grant && !this.valid(grant)) this.remove(host);
    }
    return result;
  }
  issue(request: IncomingMessage, sessionHash: string, input: unknown) {
    const consoleOrigin = request.headers.origin;
    if (!this.config.accepts(consoleOrigin)) throw new HttpError(403, "Open erga at its HTTPS console address.");
    const { domain } = this.config.resolve(request.headers.host);
    if (!domain) throw new HttpError(409, "Set the preview domain in Settings → General.");
    if (typeof input === "object" && input && "close" in input && typeof input.close === "string") {
      const grant = this.grants.get(input.close);
      if (grant && "session" in grant && grant.session === sessionHash) this.remove(input.close);
      return { closed: true };
    }
    const parsed = previewTarget.safeParse(input);
    if (!parsed.success) throw new HttpError(400, "Invalid local address.");
    const daemon = this.owner(parsed.data.machineId);
    if (!daemon || daemon.readyState !== WebSocket.OPEN) throw new HttpError(409, "Machine is offline.");
    if (!this.capable.has(daemon)) throw new HttpError(409, "Update the daemon and enable its workspace over HTTPS or loopback.");
    if (!loopbackHost.safeParse(parsed.data.host).success && !this.lanCapable.has(daemon)) {
      throw new HttpError(409, "Update the daemon to preview private network addresses.");
    }
    if ([...this.grants.values()].filter(grant => "session" in grant).length >= 32) throw new HttpError(429, "Close another preview and try again.");
    const host = `erga-preview-${randomBytes(12).toString("hex")}.${domain}`;
    const ticket = secret();
    this.grants.set(host, { daemon, target: parsed.data, session: sessionHash, consoleOrigin, ticket, cookie: secret(),
      expires: Date.now() + 60000, channels: new Map() });
    return { host, ticket };
  }
  private valid(grant: Grant) {
    try {
      if (grant.daemon !== this.owner(grant.target.machineId) || grant.daemon.readyState !== WebSocket.OPEN) return false;
      return "shareId" in grant ? this.shares.current(grant.shareId, grant.revision)
        : grant.expires > Date.now() && this.auth.active(grant.session);
    } catch { return false; }
  }
  private remove(host: string) {
    const grant = this.grants.get(host);
    this.grants.delete(host);
    if (grant) for (const cancel of grant.channels.values()) cancel();
  }
  invalidate(owner: WebSocket | string) {
    for (const [host, grant] of this.grants) if (grant.daemon === owner || "session" in grant && grant.session === owner) this.remove(host);
  }
  close() {
    clearInterval(this.sweep);
    for (const host of this.grants.keys()) this.remove(host);
    this.wss.close();
  }
  upgrade(request: IncomingMessage, output: Duplex, head: Buffer) {
    if (!this.consoleRequest(request)) {
      void this.handle(request, output, head).catch(() => output.destroy());
      return true;
    }
    if (request.url !== "/bridge/preview") return false;
    const channel = request.headers["erga-channel"];
    const connect = typeof channel === "string" && this.pending.get(channel);
    if (!connect || request.headers.origin || !authorized(request, this.token)) output.destroy();
    else this.wss.handleUpgrade(request, output, head, connect);
    return true;
  }
  async handle(request: IncomingMessage, output: ServerResponse | Duplex, head?: Buffer) {
    const host = request.headers.host?.toLowerCase() ?? "";
    const origin = `https://${host}`;
    let appAuth: PreviewAppAuth | undefined;
    const deny = () => previewFailure(output, 403, "Preview unavailable or expired. Reopen it in erga.");
    if (!request.url?.startsWith("/") || request.url.startsWith("//") ||
      request.url.includes("\\") || request.headers["service-worker"]) return deny();
    if (host.startsWith("erga-preview-share-")) {
      const share = await this.shares.access(request, output, host);
      if (!share) return;
      if (!this.shares.current(share.id, share.revision)) return deny();
      const authorization = request.headers.authorization;
      appAuth = { cookies: share.cookies, authorization: authorization && !this.auth.isConsoleAuthorization(authorization)
        ? authorization : undefined };
      const daemon = this.owner(share.target.machineId);
      if (!daemon || daemon.readyState !== WebSocket.OPEN || !this.capable.has(daemon)) {
        return previewFailure(output, 503, "The shared machine is offline. Try again later.");
      }
      if (!this.grants.has(host)) this.grants.set(host, {
        daemon, target: share.target, shareId: share.id, revision: share.revision, channels: new Map(),
      });
    }
    const grant = this.grants.get(host);
    if (!grant || !this.valid(grant)) return deny();
    if ("session" in grant && "writeHead" in output && grant.ticket) {
      if (request.method === "GET" && request.url === "/.erga/start") return previewSurface(output, grant.consoleOrigin);
      if (request.method !== "POST" || request.url !== "/.erga/authorize" || request.headers.origin !== origin) return deny();
      let ticket = "";
      for await (const chunk of request) {
        if (ticket.length + chunk.length > 64) return deny();
        ticket += chunk;
      }
      if (!grant.ticket || grant.ticket !== ticket || !this.valid(grant) || this.grants.get(host) !== grant) return deny();
      grant.ticket = "";
      grant.expires = Date.now() + idle;
      output.writeHead(204, { "cache-control": "no-store",
        "set-cookie": `${cookieName}=${grant.cookie}; Path=/; Secure; HttpOnly; SameSite=None; Partitioned` });
      output.end();
      return;
    }
    if (("session" in grant && (grant.ticket || !request.headers.cookie?.split(/;\s*/).includes(`${cookieName}=${grant.cookie}`))) ||
      (request.headers.origin !== undefined && request.headers.origin !== origin) ||
      (request.headers["sec-fetch-site"] && !["same-origin", "none"].includes(request.headers["sec-fetch-site"])) ||
      (head && (request.headers.upgrade?.toLowerCase() !== "websocket" || request.headers.origin !== origin)) ||
      !["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(request.method ?? "")) return deny();
    if ("session" in grant) grant.expires = Date.now() + idle;
    if ("writeHead" in output && request.url === "/.erga/check") {
      output.writeHead(204, { "cache-control": "no-store" }); output.end(); return;
    }
    if (grant.channels.size >= 24 || this.pending.size + this.wss.clients.size >= 48) {
      return previewFailure(output, 429, "Too many preview connections.");
    }
    const channel = randomUUID();
    const cancel = () => {
      clearTimeout(timer);
      this.pending.delete(channel);
      grant.channels.delete(channel);
      previewFailure(output, 502, "Machine connection unavailable.");
    };
    const timer = setTimeout(cancel, 10000);
    grant.channels.set(channel, cancel);
    output.on("error", () => output.destroy());
    output.once("close", () => { if (this.pending.has(channel)) cancel(); });
    this.pending.set(channel, wire => {
      clearTimeout(timer);
      this.pending.delete(channel);
      wire.on("error", () => wire.terminate());
      wire.once("close", () => grant.channels.delete(channel));
      if (!this.valid(grant) || output.destroyed || !grant.channels.has(channel)) { wire.terminate(); cancel(); return; }
      grant.channels.set(channel, () => wire.terminate());
      try { proxyPreview(wire, grant.target, origin, request, output, head, appAuth); }
      catch { wire.terminate(); cancel(); }
    });
    if (!sendWire(grant.daemon, { type: "browser-preview", channel, ...grant.target })) cancel();
  }
}
